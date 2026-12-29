/**
 * dsh-agent-md —— QQ 网关联动（宿主侧，纯 node: 内置模块）。
 *
 * 要解决的问题：
 *   DSH 的同一个会话同一时刻只允许**一个进程**持有写租约（session.lock），
 *   所以「把网页里的某个对话接到 QQ」只有在 QQ 网关与本进程**同进程**时才成立：
 *     QQ 消息 → `agents.get(sessionId)` 命中同一个 live agent → 对话里出现用户消息；
 *     网页里跑出来的回复 → `session/event` → 网关按 sessionId 找到记录 → 发回 QQ。
 *
 * 网关（@tencent-connect/dsh-qqbot）把「QQ peer → sessionId」的映射存在
 * `~/.dsh-qqbot/model-prefs.json` 的 `sessionIds` 里，并且**只在构造时读一次**。
 * 所以本模块的做法是：
 *   1. 停掉 im-qqbot 这一行（释放它的会话记录、断掉 websocket）；
 *   2. 写 prefs（`qqbot:<appId>:<scope>:<peer>` → 目标 sessionId）；
 *   3. 重新起这一行，新的 SessionManager 从磁盘读回映射；
 *   4. 下一条 QQ 消息就会直接落进目标对话。
 *
 * 绑定前的原始值记在 `<DSH_HOME>/agents/qq-bindings.json`，解绑时原样还回去。
 *
 * 本文件只 import node: 内置模块与同目录 ./persona.js（本地 link: 安装时 Node
 * 以真实路径解析，裸包名会解析失败）。
 */

import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { agentsRoot } from './persona.js'
import { chatPresetOf, readCompanionPreset, resolveEffectivePeerPreset, sessionPresetOf } from './chat-presets.js'

/** QQ 网关插件在 profile 里的条目 id（bundle 补丁里写死的）。 */
export const QQ_ENTRY_ID = 'im-qqbot'
/** QQ 网关插件包名。 */
export const QQ_PLUGIN = '@tencent-connect/dsh-qqbot'
/** prefs 里 sessionKey 的前缀。 */
const KEY_PREFIX = 'qqbot:'

/**
 * QQ 网关自己的数据目录。
 *
 * 网关插件用 `homedir()/.dsh-qqbot`（与 DSH_HOME 无关），这里必须一致；
 * `DSH_QQBOT_HOME` 是给测试用的覆盖点（生产环境不会设置它）。
 */
export function qqBotHome() {
  const fromEnv = typeof process.env.DSH_QQBOT_HOME === 'string' ? process.env.DSH_QQBOT_HOME.trim() : ''
  return fromEnv !== '' ? fromEnv : join(homedir(), '.dsh-qqbot')
}

/** 网关的 per-peer 偏好文件。 */
export function qqPrefsPath() {
  return join(qqBotHome(), 'model-prefs.json')
}

/** 本插件自己的绑定记录（用来解绑时还原）。 */
export function bindingsPath() {
  return join(agentsRoot(), 'qq-bindings.json')
}

/**
 * QQ 专属记忆的「会话清单」：dsh-world 的 QQ 作用域只认这里列出的会话。
 *
 * v2（2026-11-08）：**按 QQ 聊天分组**——私聊、每个群各一组：
 *   { version: 2, peers: { <peerKey>: { current, sessions, updatedAt } } }
 * 每组的 current 只读到本组 sessions 的记忆（以前是一张总表，私聊会读到群里的话）。
 * 绑定时把「这一次的目标会话」和「绑定前的旧会话」记进**那个 peer 自己的组**。
 */
export function qqMemoryPath() {
  return join(agentsRoot(), 'qq-memory.json')
}

/** 网关补丁 v4 记的「QQ 聊天 → 会话」表（每次网关确定会话都会写）。 */
export function qqPeersPath() {
  return join(agentsRoot(), 'qq-peers.json')
}

/** 读 qq-peers.json：{ peerKey: { current, sessions[] } }。 */
export function readQqPeers() {
  const raw = readJson(qqPeersPath())
  const peers = raw && typeof raw.peers === 'object' && raw.peers !== null ? raw.peers : {}
  const out = {}
  for (const [key, row] of Object.entries(peers)) {
    if (!row || typeof row !== 'object') continue
    const sessions = Array.isArray(row.sessions) ? row.sessions.filter((id) => typeof id === 'string' && id !== '') : []
    const current = typeof row.current === 'string' ? row.current : ''
    if (current !== '' && !sessions.includes(current)) sessions.unshift(current)
    out[key] = { current, sessions }
  }
  return out
}

/**
 * 更新 qq-peers.json 中某个 peer 的 current（解绑清成 ''，绑定切到新 sessionId）。
 * 不清 qq-peers.json 时，5 秒周期的 syncQqMemoryWithPeers() 会从 row.current 把刚解绑的会话还原回来。
 */
export function setQqPeerCurrent(peerKey, current, options = {}) {
  const key = String(peerKey || '')
  if (parsePeerKey(key) === null) return false
  const raw = readJson(qqPeersPath())
  const peers = raw && typeof raw.peers === 'object' && raw.peers !== null ? { ...raw.peers } : {}
  const existing = peers[key] && typeof peers[key] === 'object' ? peers[key] : null
  const active = typeof current === 'string' ? current.trim() : ''
  const dropSessionId = typeof options.dropSessionId === 'string' ? options.dropSessionId.trim() : ''
  if (existing === null && active === '') return false
  let sessions = Array.isArray(existing?.sessions)
    ? existing.sessions.filter((id) => typeof id === 'string' && id !== '')
    : []
  if (dropSessionId !== '' && dropSessionId !== active) {
    sessions = sessions.filter((id) => id !== dropSessionId)
  }
  if (active !== '' && !sessions.includes(active)) sessions.unshift(active)
  peers[key] = {
    current: active,
    sessions: sessions.slice(0, 30),
    updatedAt: new Date().toISOString(),
  }
  writeJson(qqPeersPath(), { version: 1, peers })
  return true
}

const uniq = (list) => {
  const out = []
  for (const id of list) {
    const t = typeof id === 'string' ? id.trim() : ''
    if (t !== '' && !out.includes(t)) out.push(t)
  }
  return out
}

/**
 * 读成 v2 分组（v1 文件会按「哪个会话属于哪个 QQ 聊天」迁移；分不出来的留在 legacy 组，不再注入任何人）。
 * @returns {{ version: 2, peers: Record<string, { current: string, sessions: string[], updatedAt?: string }> }}
 */
export function readQqMemory() {
  const raw = readJson(qqMemoryPath())
  if (raw && typeof raw.peers === 'object' && raw.peers !== null) {
    const peers = {}
    for (const [key, row] of Object.entries(raw.peers)) {
      if (!row || typeof row !== 'object') continue
      peers[key] = { current: typeof row.current === 'string' ? row.current : '', sessions: uniq(Array.isArray(row.sessions) ? row.sessions : []), ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}) }
    }
    return { version: 2, peers }
  }
  if (raw && typeof raw === 'object' && (Array.isArray(raw.sessions) || typeof raw.current === 'string')) {
    return migrateQqMemoryV1(raw)
  }
  return { version: 2, peers: {} }
}

/** 某个会话属于哪个 QQ 聊天：先看 qq-peers.json，再看网关的 sessionIds 和绑定记录。 */
export function peerKeyOfSession(sessionId, hints = {}) {
  const id = String(sessionId || '')
  if (id === '') return ''
  const peers = hints.peers || readQqPeers()
  for (const [key, row] of Object.entries(peers)) if (row.current === id || row.sessions.includes(id)) return key
  const ids = readQqPrefs().sessionIds
  for (const [key, value] of Object.entries(ids)) if (String(value) === id) return key
  for (const b of readBindings()) if (b.sessionId === id || b.originalSessionId === id) return b.peerKey
  return ''
}

/** v1 → v2：每个会话按 peerKeyOfSession 归组；current 归到它自己的组。 */
export function migrateQqMemoryV1(raw) {
  const peers = {}
  const legacy = []
  const sessions = uniq([typeof raw.current === 'string' ? raw.current : '', ...(Array.isArray(raw.sessions) ? raw.sessions : [])])
  const hints = { peers: readQqPeers() }
  for (const id of sessions) {
    const key = peerKeyOfSession(id, hints)
    if (key === '') { legacy.push(id); continue }
    peers[key] = peers[key] || { current: '', sessions: [] }
    if (!peers[key].sessions.includes(id)) peers[key].sessions.push(id)
  }
  const current = typeof raw.current === 'string' ? raw.current.trim() : ''
  if (current !== '') {
    const key = peerKeyOfSession(current, hints)
    if (key !== '') peers[key].current = current
  }
  // 分不出来的旧会话：只有唯一的私聊 / 唯一的群时，按消息格式（群消息带「[昵称 (openid)]」）归过去；
  // 不唯一就留在 legacy（不注入任何人，宁可少记也不串）
  const known = Object.keys(readQqPrefs().sessionIds).concat(Object.keys(hints.peers))
  const only = (scope) => { const ks = [...new Set(known.filter((k) => k.split(':')[2] === scope))]; return ks.length === 1 ? ks[0] : '' }
  const rest = []
  // 只有「确实只有一个私聊 / 一个群」时，猜出来的归属才有意义；而且最多读 8 个会话文件，
  // 免得迁移时对着一堆旧文件挨个解压，把宿主启动拖住。
  const canGuess = Boolean(only('c2c') || only('group'))
  let probes = 0
  for (const id of legacy) {
    const kind = canGuess && probes < 8 ? (probes += 1, sessionLooksLike(id)) : ''
    const key = kind ? only(kind) : ''
    if (key === '') { rest.push(id); continue }
    peers[key] = peers[key] || { current: '', sessions: [] }
    if (!peers[key].sessions.includes(id)) peers[key].sessions.push(id)
  }
  if (rest.length) peers.legacy = { current: '', sessions: rest }
  return { version: 2, peers, migratedFrom: 1 }
}

/**
 * 看一个旧会话像私聊还是群：群里的每条用户消息都带「[昵称 (openid)]」。
 * 读不到（zstd 没装 / 会话被删）就返回 ''。只在迁移时用一次。
 */
let zstdReady
let zstdProbes = 0
function hasZstd() {
  if (zstdReady !== undefined) return zstdReady
  try {
    const out = spawnSync('zstd', ['--version'], { encoding: 'utf8', timeout: 3000, windowsHide: true })
    zstdReady = out.status === 0
  } catch {
    zstdReady = false
  }
  return zstdReady
}

function sessionLooksLike(sessionId) {
  // 整个进程最多解压 8 个旧会话来判断归属：迁移失败也不能每 5 秒重试一次把宿主拖住
  if (zstdProbes >= 8 || !hasZstd()) return ''
  zstdProbes += 1
  try {
    const root = join(dirname(agentsRoot()), 'sessions')
    const id = String(sessionId).replace(/^session-/, '')
    let file = ''
    for (const dir of readdirSync(root)) {
      for (const name of [sessionId, 'session-' + id, id]) {
        const candidate = join(root, dir, name, 'session.v4.jsonl.zstd')
        if (existsSync(candidate)) { file = candidate; break }
      }
      if (file) break
    }
    if (!file) return ''
    // 迁移只在启动时跑一次：单个会话最多读 4 秒，别让一个坏文件把宿主启动卡住
    const out = spawnSync('zstd', ['-dcq', file], { encoding: 'utf8', timeout: 4000, maxBuffer: 32 * 1024 * 1024, windowsHide: true })
    if (out.status !== 0 || !out.stdout) return ''
    let group = 0
    let plain = 0
    for (const line of out.stdout.split('\n')) {
      if (!line.includes('"kind":"user"') && !line.includes('"kind": "user"')) continue
      const m = line.match(/"text":\s*"(.{0,200})/)
      if (!m) continue
      if (/\[[^\]]{1,40} \([0-9A-F]{16,}\)\]/.test(m[1])) group++
      else plain++
    }
    if (group + plain < 3) return ''
    return group >= plain * 2 ? 'group' : (plain >= group * 2 ? 'c2c' : '')
  } catch {
    return ''
  }
}

function writeQqMemory(memory) {
  try {
    writeJson(qqMemoryPath(), { version: 2, peers: memory.peers, updatedAt: new Date().toISOString() })
  } catch {
    // 记忆清单写不进去不能拦住绑定本身
  }
}

/** 兼容旧调用：所有 QQ 聊天的会话合起来（只读用途）。 */
export function readQqMemorySessions() {
  const out = []
  for (const row of Object.values(readQqMemory().peers)) for (const id of row.sessions) if (!out.includes(id)) out.push(id)
  return out
}

/** 兼容旧调用：私聊那一组的 current（没有就取第一个有 current 的组）。 */
export function readQqMemoryCurrent() {
  const peers = Object.entries(readQqMemory().peers)
  const c2c = peers.find(([key, row]) => key.split(':')[2] === 'c2c' && row.current)
  if (c2c) return c2c[1].current
  const any = peers.find(([, row]) => row.current)
  return any ? any[1].current : ''
}

/**
 * 把若干会话记进**某个 QQ 聊天自己那一组**（去重、只留最近 30 个）。
 * @param {string} peerKey  `qqbot:<appId>:<c2c|group>:<id>`
 * @returns {string[]} 写入后这一组的清单
 */
export function recordQqMemorySessions(ids, current, peerKey) {
  const memory = readQqMemory()
  const key = typeof peerKey === 'string' && peerKey !== '' ? peerKey : (peerKeyOfSession(current) || 'legacy')
  const row = memory.peers[key] || { current: '', sessions: [] }
  const kept = uniq([...(Array.isArray(ids) ? ids : []), ...row.sessions]).slice(0, 30)
  const active = typeof current === 'string' ? current.trim() : row.current
  memory.peers[key] = { current: active, sessions: kept, updatedAt: new Date().toISOString() }
  writeQqMemory(memory)
  return kept
}

/** 解绑时把这个 QQ 聊天的「当前对话」清掉：它的历史会话仍留着，别的聊天不受影响。 */
export function setQqMemoryCurrent(current, peerKey) {
  const memory = readQqMemory()
  const active = typeof current === 'string' ? current.trim() : ''
  const keys = typeof peerKey === 'string' && peerKey !== '' ? [peerKey] : Object.keys(memory.peers)
  for (const key of keys) {
    if (!memory.peers[key]) continue
    memory.peers[key].current = active
    memory.peers[key].updatedAt = new Date().toISOString()
  }
  writeQqMemory(memory)
  return active
}

/**
 * 网关每确定一个会话就会更新 qq-peers.json；这里把它同步进记忆分组：
 * 每个 QQ 聊天的 current = 它现在用的会话，sessions 并上它用过的会话。
 * 已有的组不删；`legacy` 组（旧版分不出来的）不再注入。
 * @returns {boolean} 有没有改动
 */
export function syncQqMemoryWithPeers() {
  const peers = readQqPeers()
  if (Object.keys(peers).length === 0) {
    // 没有 peers 表时，至少把 v1 文件迁成 v2（不然旧的总表还会继续串）
    const raw = readJson(qqMemoryPath())
    if (raw && !raw.peers && (Array.isArray(raw.sessions) || typeof raw.current === 'string')) { writeQqMemory(readQqMemory()); return true }
    return false
  }
  const memory = readQqMemory()
  let changed = Boolean(memory.migratedFrom)
  for (const [key, row] of Object.entries(peers)) {
    const prev = memory.peers[key] || { current: '', sessions: [] }
    const sessions = uniq([...row.sessions, ...prev.sessions]).slice(0, 30)
    // 网关记的 current 才是这个聊天现在真正在用的会话（压缩后会换成子会话）；
    // 绑定记录只在网关还没说话（没有 current）时兜底，不然会话一压缩记忆就断了。
    const bound = readBindings().find((b) => b.peerKey === key)
    const current = row.current || (bound ? bound.sessionId : '')
    if (prev.current !== current || sessions.join('|') !== prev.sessions.join('|')) {
      memory.peers[key] = { current, sessions, updatedAt: new Date().toISOString() }
      changed = true
    }
  }
  if (changed) writeQqMemory(memory)
  return changed
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** 原子写：先写 .tmp 再 rename，避免网关读到半截 JSON。 */
function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 10)}`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(tmp, file)
}

/**
 * 读网关的 prefs（坏文件/缺文件都回退空表：网关的偏好坏了不能拖垮设置页）。
 * @returns {{overrides: object, sessionIds: object, presets: object}}
 */
export function readQqPrefs() {
  const raw = readJson(qqPrefsPath())
  const out = { overrides: {}, sessionIds: {}, presets: {} }
  if (raw === null || typeof raw !== 'object') return out
  for (const key of ['overrides', 'sessionIds', 'presets']) {
    const table = raw[key]
    if (table !== null && typeof table === 'object' && !Array.isArray(table)) out[key] = table
  }
  return out
}

/** 写回 prefs（只保留网关认识的三个表）。 */
export function writeQqPrefs(prefs) {
  writeJson(qqPrefsPath(), {
    overrides: prefs.overrides || {},
    sessionIds: prefs.sessionIds || {},
    presets: prefs.presets || {},
  })
}

/**
 * 解析 sessionKey：`qqbot:<appId>:<scope>:<peerId>`。
 * @returns {{key: string, appId: string, scope: string, peerId: string} | null}
 */
export function parsePeerKey(key) {
  if (typeof key !== 'string' || !key.startsWith(KEY_PREFIX)) return null
  const parts = key.split(':')
  if (parts.length < 4) return null
  const appId = parts[1]
  const scope = parts[2]
  const peerId = parts.slice(3).join(':')
  if (appId === '' || peerId === '') return null
  if (scope !== 'c2c' && scope !== 'group') return null
  return { key, appId, scope, peerId }
}

/** 拼 sessionKey（与网关 SessionManager.sessionKey 完全一致）。 */
export function peerKeyFor(appId, scope, peerId) {
  return `${KEY_PREFIX}${appId}:${scope}:${peerId}`
}

/**
 * 把「这个 QQ 聊天用哪个模型」写进网关自己的 per-peer 覆盖表。
 * 网关建会话/恢复会话时会读它，所以新建的群也能一开口就用对模型。
 * @param {string} peerKey `qqbot:<appId>:<scope>:<peerId>`
 * @param {{provider:string,model:string,reasoningEffort?:string}|null} route null 表示删掉覆盖
 */
export function setQqModelOverride(peerKey, route) {
  const key = String(peerKey || '')
  if (parsePeerKey(key) === null) return false
  const prefs = readQqPrefs()
  if (route && String(route.provider || '') !== '' && String(route.model || '') !== '') {
    prefs.overrides[key] = {
      provider: String(route.provider),
      model: String(route.model),
      ...(String(route.reasoningEffort || '') !== '' ? { reasoningEffort: String(route.reasoningEffort) } : {}),
    }
  } else {
    delete prefs.overrides[key]
  }
  writeQqPrefs(prefs)
  return true
}

/**
 * 与运行中的 QQ 网关 ModelResolver 同步 per-peer 模型覆盖（防直写 model-prefs.json 被内存 PrefsStore 覆写或复活）：
 *   1. 优先调 companionQq.setModelOverride(peerKey, route) —— 零断连更新 ModelResolver 内存 + 落盘并切换活跃会话；
 *   2. 老版补丁没有该方法时：网关运行中则先停、写盘、重启让 PrefsStore 重新加载；否则直接写盘。
 * @returns {Promise<{ok: boolean, via: string, switched: boolean, effectiveRoute: object|null}>}
 */
export async function syncQqModelOverride(ctx, peerKey, route) {
  const key = String(peerKey || '')
  if (parsePeerKey(key) === null) return { ok: false, via: 'invalid', switched: false, effectiveRoute: null }
  const cleanRoute = route && String(route.provider || '').trim() !== '' && String(route.model || '').trim() !== ''
    ? {
        provider: String(route.provider).trim(),
        model: String(route.model).trim(),
        ...(String(route.reasoningEffort || '').trim() !== '' ? { reasoningEffort: String(route.reasoningEffort).trim() } : {}),
      }
    : null
  try {
    const qq = serviceOf(ctx, 'companionQq')
    if (qq && typeof qq.setModelOverride === 'function') {
      const res = await qq.setModelOverride(key, cleanRoute)
      if (res && res.ok) {
        return {
          ok: true,
          via: 'companionQq',
          switched: res.switched === true,
          effectiveRoute: res.effectiveRoute && typeof res.effectiveRoute === 'object' ? res.effectiveRoute : null,
        }
      }
    }
  } catch { /* 老版补丁或服务暂不可用，降级到停/写/启或写盘 */ }
  try {
    const { entry } = findQqEntry(ctx)
    const phase = gatewayPhase(entry)
    const active = phase === 'active' || phase === 'loading'
    if (active) await stopGatewayEntry(entry)
    const wrote = setQqModelOverride(key, cleanRoute)
    if (active) await startGatewayEntry(ctx, entry)
    return { ok: wrote, via: active ? 'reload' : 'disk', switched: false, effectiveRoute: null }
  } catch {
    return { ok: false, via: 'error', switched: false, effectiveRoute: null }
  }
}

/**
 * 把「这个 QQ 聊天用哪个 DSH 模式」写进网关自己的 per-peer 覆盖表（prefs.presets）。
 * @param {string} peerKey `qqbot:<appId>:<scope>:<peerId>`
 * @param {string} presetId 空串表示清除覆盖（回到 QQ 默认模式）
 */
export function setQqPresetOverride(peerKey, presetId) {
  const key = String(peerKey || '')
  if (parsePeerKey(key) === null) return false
  const prefs = readQqPrefs()
  const clean = String(presetId || '').trim()
  if (clean !== '') prefs.presets[key] = clean
  else delete prefs.presets[key]
  writeQqPrefs(prefs)
  return true
}

/**
 * 与运行中的 QQ 网关同步 per-peer 模式覆盖（防直写 model-prefs.json 被内存 PrefsStore 覆写）：
 *   1. 优先调 companionQq.setPresetOverride(peerKey, presetId)（补丁 v9，零断连）；
 *   2. 老版补丁没有该方法时：网关运行中则先停、写盘、重启让 PrefsStore 重新加载；否则直接写盘。
 * @returns {Promise<{ok: boolean, via: string, presetId: string, effectivePreset: string}>}
 */
export async function syncQqPresetOverride(ctx, peerKey, presetId) {
  const key = String(peerKey || '')
  if (parsePeerKey(key) === null) return { ok: false, via: 'invalid', presetId: '', effectivePreset: '' }
  const clean = String(presetId || '').trim()
  try {
    const qq = serviceOf(ctx, 'companionQq')
    if (qq && typeof qq.setPresetOverride === 'function') {
      const res = await qq.setPresetOverride(key, clean)
      if (res && res.ok) {
        return {
          ok: true,
          via: 'companionQq',
          presetId: typeof res.presetId === 'string' ? res.presetId : clean,
          effectivePreset: typeof res.effectivePreset === 'string' ? res.effectivePreset : '',
        }
      }
    }
  } catch { /* 老版补丁或服务暂不可用，降级到停/写/启或写盘 */ }
  try {
    const { entry } = findQqEntry(ctx)
    const phase = gatewayPhase(entry)
    const active = phase === 'active' || phase === 'loading'
    if (active) await stopGatewayEntry(entry)
    const wrote = setQqPresetOverride(key, clean)
    if (active) await startGatewayEntry(ctx, entry)
    return { ok: wrote, via: active ? 'reload' : 'disk', presetId: clean, effectivePreset: '' }
  } catch {
    return { ok: false, via: 'error', presetId: clean, effectivePreset: '' }
  }
}

/**
 * 让人格 / 工作区改动立刻作用到这个 QQ 聊天：
 *   1. 网关补丁 v6 有 companionQq.resetSession 时，让它 fork 到新目录（保留历史）；
 *   2. 没有的话退回「换一个新的 sessionId + 重启网关」，下一条消息会按新工作区新建会话
 *      （更早的对话仍然在 QQ 记忆里，不会被忘掉）。
 * @returns {Promise<{ok:boolean, rebuilt?:boolean, error?:string}>}
 */
export async function resetQqPeerSession(ctx, peerKey) {
  const key = String(peerKey || '')
  if (parsePeerKey(key) === null) return { ok: false, error: '不是合法的 QQ 会话 key' }
  try {
    const qq = ctx && typeof ctx.get === 'function' ? ctx.get('companionQq') : null
    if (qq && typeof qq.resetSession === 'function') {
      const r = await qq.resetSession(key)
      if (r && r.ok) return r
    }
  } catch { /* 老补丁没有这个方法 */ }
  try {
    const prefs = readQqPrefs()
    prefs.sessionIds[key] = `session-${randomUUID()}`
    writeQqPrefs(prefs)
    const { entry } = findQqEntry(ctx)
    await stopGatewayEntry(entry)
    const reload = await startGatewayEntry(ctx, entry)
    return { ok: true, rebuilt: false, reload }
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) }
  }
}

/**
 * 列出网关已经记下的 QQ 账号（= prefs.sessionIds 的 key）。
 *
 * ⚠️ 网关只在「显式换过会话」时才把 key 落盘（`/new`、切模型、fork）；
 * 只是聊过天不会写。所以空列表是正常状态，界面要给一句「先在 QQ 里发 /new」的提示。
 */
export function listQqPeers(prefs) {
  const table = (prefs || readQqPrefs()).sessionIds
  const peers = []
  const seen = new Set()
  for (const [key, sessionId] of Object.entries(table)) {
    const info = parsePeerKey(key)
    if (info === null) continue
    seen.add(info.key)
    peers.push({ ...info, sessionId: typeof sessionId === 'string' ? sessionId : '' })
  }
  // 网关卡（补丁 v5 写）里有、但 prefs 还没登记的聊天（比如第一次说话的群）也要列出来，
  // 否则页面里根本看不到这个群，人格/工作区/模型都没地方设。
  for (const [key, row] of Object.entries(readQqPeers())) {
    const info = parsePeerKey(key)
    if (info === null || seen.has(info.key)) continue
    seen.add(info.key)
    peers.push({ ...info, sessionId: row && typeof row.current === 'string' ? row.current : '' })
  }
  peers.sort((a, b) => (a.scope === b.scope ? a.peerId.localeCompare(b.peerId) : a.scope === 'c2c' ? -1 : 1))
  return peers
}

/** 读绑定记录（坏文件回退空表）。 */
export function readBindings() {
  const raw = readJson(bindingsPath())
  if (raw !== null && typeof raw === 'object' && Array.isArray(raw.bindings)) {
    return raw.bindings.filter((b) => b !== null && typeof b === 'object' && typeof b.peerKey === 'string' && b.peerKey !== '')
  }
  return []
}

/** 写绑定记录。 */
export function writeBindings(bindings) {
  writeJson(bindingsPath(), { version: 1, bindings: Array.isArray(bindings) ? bindings : [] })
}

/** 找某个 peer 的绑定记录。 */
export function findBinding(peerKey) {
  return readBindings().find((b) => b.peerKey === peerKey) || null
}

/**
 * 写入一条绑定：prefs 里的 sessionId 指向目标对话，同时在本地记下原值。
 *
 * 幂等：同一个 peer 再绑一个对话只更新目标，`originalSessionId` 保留第一次绑定前的值。
 * @returns {{record: object, previousSessionId: string|null, sessionIds: object}}
 */
export function applyBinding(options) {
  const peerKey = String(options.peerKey || '')
  const sessionId = String(options.sessionId || '')
  const info = parsePeerKey(peerKey)
  if (info === null) throw new Error(`非法的 QQ peer key：${peerKey}`)
  if (sessionId === '') throw new Error('缺少 sessionId')

  const prefs = readQqPrefs()
  const bindings = readBindings()
  const hasKey = Object.prototype.hasOwnProperty.call(prefs.sessionIds, peerKey)
  const previousSessionId = hasKey && typeof prefs.sessionIds[peerKey] === 'string' ? prefs.sessionIds[peerKey] : null

  let record = bindings.find((b) => b.peerKey === peerKey)
  if (record === undefined) {
    record = {
      peerKey,
      appId: info.appId,
      scope: info.scope,
      peerId: info.peerId,
      originalSessionId: previousSessionId,
      sessionId,
      cwd: typeof options.cwd === 'string' ? options.cwd : '',
      boundAt: new Date().toISOString(),
    }
    bindings.push(record)
  } else {
    record.sessionId = sessionId
    record.appId = info.appId
    record.scope = info.scope
    record.peerId = info.peerId
    if (typeof options.cwd === 'string' && options.cwd !== '') record.cwd = options.cwd
    record.boundAt = new Date().toISOString()
  }

  prefs.sessionIds[peerKey] = sessionId
  writeQqPrefs(prefs)
  writeBindings(bindings)
  return { record, previousSessionId, sessionIds: prefs.sessionIds }
}

/**
 * 解除绑定：把 prefs 里的 sessionId 还原成绑定前的值（原本没有就删掉）。
 * @returns {{record: object|null, restoredSessionId: string|null}}
 */
export function removeBinding(peerKey) {
  const prefs = readQqPrefs()
  const bindings = readBindings()
  const index = bindings.findIndex((b) => b.peerKey === peerKey)
  const record = index >= 0 ? bindings[index] : null
  if (index >= 0) bindings.splice(index, 1)

  const restored = record !== null && typeof record.originalSessionId === 'string' ? record.originalSessionId : null
  if (restored === null || restored === '') delete prefs.sessionIds[peerKey]
  else prefs.sessionIds[peerKey] = restored

  writeQqPrefs(prefs)
  writeBindings(bindings)
  return { record, restoredSessionId: restored }
}

// ---- 宿主插件（loader / 网关条目）------------------------------------------

/** 取一个可选服务：写进 inject 会让 headless 宿主整个插件挂在等待状态。 */
function serviceOf(ctx, name) {
  if (ctx === null || ctx === undefined) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const service = ctx.get(name)
      if (service !== undefined && service !== null) return service
    }
    const direct = ctx[name]
    return direct === undefined ? undefined : direct
  } catch {
    return undefined
  }
}

/**
 * 在 loader 条目树里找 QQ 网关。
 *
 * 条目 id 可能是 `im-qqbot`，也可能被 include 包成 `include:im-qqbot`，
 * 所以按**包名**扫，比猜 id 稳。
 * @returns {{entry: object|null, loader: object|undefined}}
 */
export function findQqEntry(ctx) {
  const loader = serviceOf(ctx, 'loader')
  if (loader === undefined || loader === null || typeof loader.entries !== 'function') {
    return { entry: null, loader }
  }
  try {
    for (const entry of loader.entries()) {
      const name = entry !== null && entry !== undefined && entry.options !== undefined && entry.options !== null
        ? entry.options.name
        : undefined
      if (name === QQ_PLUGIN || (typeof name === 'string' && name.startsWith(`${QQ_PLUGIN}/`))) {
        return { entry, loader }
      }
    }
  } catch {
    return { entry: null, loader }
  }
  return { entry: null, loader }
}

/**
 * 网关条目的生命周期阶段（Cordis FiberState：0 PENDING / 1 LOADING / 2 ACTIVE /
 * 3 FAILED / 4 DISPOSED / 5 UNLOADING）。
 *
 * 单行重载是异步的：`entry.init()` 返回时 apply 可能还在跑，所以界面需要区分
 * 「启动中」和「没在跑」——否则刚绑完会短暂显示成红的。
 */
export function gatewayPhase(entry) {
  if (entry === null || entry === undefined) return 'missing'
  if (entry.disabled === true) return 'disabled'
  const fiber = entry.fiber
  if (fiber === null || fiber === undefined) return 'stopped'
  if (fiber.state === 2) return 'active'
  if (fiber.state === 0 || fiber.state === 1) return 'loading'
  if (fiber.state === 3) return 'failed'
  return 'stopped'
}

/** 网关条目是否真的在运行。 */
function entryRunning(entry) {
  return gatewayPhase(entry) === 'active'
}

/** 网关条目当前配置（只取界面要用的几项）。 */
function entryConfig(entry) {
  if (entry === null || entry === undefined) return {}
  const options = entry.options
  const config = options !== null && options !== undefined ? options.config : undefined
  return config !== null && typeof config === 'object' ? config : {}
}

/**
 * 读取 QQ 网关的非敏感配置摘要（给 v0.5.6+ 设置提醒与体检使用）。
 * 优先走补丁 v9 的 companionQq.getConfigSummary()；老补丁回落读 loader entry config。
 */
export function qqBotConfigSummary(ctx) {
  try {
    const qq = serviceOf(ctx, 'companionQq')
    if (qq && typeof qq.getConfigSummary === 'function') {
      const s = qq.getConfigSummary()
      if (s && typeof s === 'object') {
        return {
          requireMention: typeof s.requireMention === 'boolean' ? s.requireMention : true,
          visionEnabled: Boolean(s.visionEnabled === true),
          visionProvider: typeof s.visionProvider === 'string' ? s.visionProvider : '',
          visionModel: typeof s.visionModel === 'string' ? s.visionModel : '',
          preset: typeof s.preset === 'string' ? s.preset : '',
          groupMode: typeof s.groupMode === 'string' ? s.groupMode : '',
          c2cMode: typeof s.c2cMode === 'string' ? s.c2cMode : '',
        }
      }
    }
  } catch { /* 降级读 loader config */ }
  const { entry } = findQqEntry(ctx)
  if (entry === null || entry === undefined) return null
  const cfg = entryConfig(entry)
  const vision = cfg.vision && typeof cfg.vision === 'object' ? cfg.vision : {}
  const access = cfg.access && typeof cfg.access === 'object' ? cfg.access : {}
  return {
    requireMention: typeof cfg.requireMention === 'boolean' ? cfg.requireMention : true,
    visionEnabled: vision.enabled === true,
    visionProvider: typeof vision.provider === 'string' ? vision.provider : '',
    visionModel: typeof vision.model === 'string' ? vision.model : '',
    preset: typeof cfg.preset === 'string' ? cfg.preset : '',
    groupMode: typeof access.groupMode === 'string' ? access.groupMode : '',
    c2cMode: typeof access.c2cMode === 'string' ? access.c2cMode : '',
  }
}

/**
 * 设置页 / 接口用的 QQ 状态。
 *
 * `installed` = 本进程的 Loader 里有 QQ 网关这一行；`running` = 该行已激活。
 * 两者都为 false 时界面直接说「这台 DSH 没加载 QQ 网关」，而不是让用户猜。
 */
export function qqStatus(ctx, roster = null) {
  const { entry, loader } = findQqEntry(ctx)
  const prefs = readQqPrefs()
  const bindings = readBindings()
  const config = entryConfig(entry)
  const peers = listQqPeers(prefs)
  const savedDefaultPreset = readCompanionPreset().agentPreset
  // 绑定过但 prefs 里没有 key 的（手写记录/被网关覆盖）：也列出来，别让绑定凭空消失
  for (const binding of bindings) {
    if (peers.some((p) => p.key === binding.peerKey)) continue
    const info = parsePeerKey(binding.peerKey)
    if (info === null) continue
    peers.push({ ...info, sessionId: typeof binding.sessionId === 'string' ? binding.sessionId : '' })
  }
  for (const peer of peers) {
    const binding = bindings.find((b) => b.peerKey === peer.key)
    peer.binding = binding !== undefined ? binding : null
    peer.boundSessionId = binding !== undefined && typeof binding.sessionId === 'string' ? binding.sessionId : null
    const override = chatPresetOf(peer.key) || (typeof prefs.presets[peer.key] === 'string' ? prefs.presets[peer.key].trim() : '')
    peer.agentPreset = override
    const overrideUsable = override !== '' && (!roster || roster.supported !== true || (Array.isArray(roster.presets) && roster.presets.some((p) => p.id === override && !p.broken)))
    peer.effectiveAgentPreset = overrideUsable
      ? override
      : resolveEffectivePeerPreset(peer.key, roster, savedDefaultPreset)
    const activeSid = peer.boundSessionId || peer.sessionId || ''
    peer.sessionAgentPreset = sessionPresetOf(ctx, activeSid)
  }
  return {
    installed: entry !== null && entry !== undefined,
    running: entryRunning(entry),
    phase: gatewayPhase(entry),
    canReload: loader !== undefined && loader !== null && typeof loader.entries === 'function',
    entryId: entry !== null && entry !== undefined && entry.options !== undefined && entry.options !== null ? String(entry.options.id ?? '') : '',
    appId: typeof config.appId === 'string' && config.appId !== '' ? config.appId : (peers.length > 0 ? peers[0].appId : ''),
    gatewayCwd: typeof config.cwd === 'string' ? config.cwd : '',
    prefsPath: qqPrefsPath(),
    configSummary: qqBotConfigSummary(ctx),
    memory: {
      sessionsPath: qqMemoryPath(),
      current: readQqMemoryCurrent(),
      sessions: readQqMemorySessions(),
      mirrorPath: join(agentsRoot(), 'qq-memory.md'),
      peers: readQqMemory().peers,
    },
    bindings,
    peers,
  }
}

/**
 * 停掉网关的那一个 fiber。
 *
 * ⚠️ 这里**不能**直接 `fiber.dispose()`：Loader 的 `internal/plugin` 监听器会把
 * 「不是经由 registry 删除的卸载」当成意外掉线，顺手把 `options.disabled` 写成
 * true 并持久化——下一次就再也起不来了（2026-10-26 实测踩过）。必须像 HMR 那样
 * 先 `registry.delete(plugin)`：Loader 看到注册表里已经没有了，才会跳过那条路径。
 */
async function stopGatewayEntry(entry) {
  if (entry === null || entry === undefined) return { stopped: false, ticket: null }
  const fiber = entry.fiber
  if (fiber === null || fiber === undefined) return { stopped: false, ticket: null }
  const runtime = fiber.runtime
  const plugin = runtime !== null && runtime !== undefined ? runtime.callback : undefined
  const parent = fiber.parent
  const registry = parent !== null && parent !== undefined ? parent.registry : undefined
  if (plugin === undefined || registry === undefined || typeof registry.delete !== 'function') {
    // 老版本 Cordis：没有注册表可删。退回直接 dispose（可能留下 disabled，由用户重启恢复）
    try {
      if (typeof fiber.dispose === 'function') await fiber.dispose()
      return { stopped: true, ticket: null }
    } catch {
      return { stopped: false, ticket: null }
    }
  }
  const ticket = { plugin, config: fiber.config, parent, entry }
  try {
    registry.delete(plugin)
    if (typeof fiber.await === 'function') await fiber.await().catch(() => {})
    return { stopped: true, ticket }
  } catch {
    // 停不下来也继续：绑定写进去，重启后生效
    return { stopped: false, ticket }
  }
}

/**
 * 把网关重新起起来。
 *
 * 正常路径：`entry.init()` 会重新 import（走模块缓存）并用 loader 的 ctx 重新
 * `registry.plugin(...)`；新 fiber 的 `entry` 由 Loader 的 `internal/plugin` 监听器
 * 自己补上，所以不需要手工接线（HMR 里那几行是给「换模块」场景用的）。
 */
async function startGatewayEntry(ctx, entry) {
  if (entry === null || entry === undefined) {
    return { ok: false, code: 'not-installed', message: '这个 DSH 进程没有加载 QQ 网关插件（@tencent-connect/dsh-qqbot）。' }
  }
  if (entry.disabled === true) {
    return { ok: false, code: 'disabled', message: 'QQ 网关这一行在 profile 里被禁用了。' }
  }
  if (typeof entry.init !== 'function') {
    return { ok: false, code: 'no-init', message: '当前 Loader 版本不支持单行重载，重启 DSH 后生效。' }
  }
  try {
    await entry.init()
    // 等 apply 收敛（最多 3 秒）：这样接口返回的 qq.running 就是真实状态，
    // 而不是「刚 init、还没激活」的瞬时值。
    const fiber = entry.fiber
    if (fiber !== null && fiber !== undefined && typeof fiber.await === 'function') {
      let timer
      await Promise.race([
        Promise.resolve().then(() => fiber.await()).catch(() => {}),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 3000)
          if (typeof timer.unref === 'function') timer.unref()
        }),
      ])
      if (timer !== undefined) clearTimeout(timer)
    }
    return { ok: true, code: 'ok', message: 'QQ 网关已按新绑定重载。' }
  } catch (error) {
    const message = String((error && error.message) || error)
    return { ok: false, code: 'reload-failed', message: `重载 QQ 网关失败：${message}（绑定已写入，重启 DSH 后生效）` }
  }
}

/**
 * 重启网关这一行（先安全卸载，再重新 init）。
 *
 * 只有这样才能让新的 SessionManager 从磁盘读回我们刚写的映射。
 * 失败不抛：调用方把「已写入绑定，但需要重启 DSH」如实告诉用户。
 * @returns {Promise<{ok: boolean, code: string, message: string}>}
 */
export async function restartQqGateway(ctx) {
  const { entry } = findQqEntry(ctx)
  await stopGatewayEntry(entry)
  return startGatewayEntry(ctx, entry)
}

/**
 * 只更新本地绑定记录（qq-bindings.json），不碰 model-prefs.json（由运行中网关 switchSession 自己落盘）。
 */
function recordBindingWithoutPrefs(options, previousSessionId) {
  const peerKey = String(options.peerKey || '')
  const sessionId = String(options.sessionId || '')
  const info = parsePeerKey(peerKey)
  if (info === null) throw new Error(`非法的 QQ peer key：${peerKey}`)
  if (sessionId === '') throw new Error('缺少 sessionId')
  const bindings = readBindings()
  let record = bindings.find((b) => b.peerKey === peerKey)
  if (record === undefined) {
    record = {
      peerKey,
      appId: info.appId,
      scope: info.scope,
      peerId: info.peerId,
      originalSessionId: previousSessionId,
      sessionId,
      cwd: typeof options.cwd === 'string' ? options.cwd : '',
      boundAt: new Date().toISOString(),
    }
    bindings.push(record)
  } else {
    record.sessionId = sessionId
    record.appId = info.appId
    record.scope = info.scope
    record.peerId = info.peerId
    if (typeof options.cwd === 'string' && options.cwd !== '') record.cwd = options.cwd
    record.boundAt = new Date().toISOString()
  }
  writeBindings(bindings)
  return { record, previousSessionId, sessionIds: readQqPrefs().sessionIds }
}

/**
 * 绑定 QQ peer 到指定会话：
 *   1. 优先走补丁 v9 的 companionQq.switchSession(peerKey, sessionId) —— 零断连切会话并由 PrefsStore 原子落盘；
 *   2. 老版补丁没有 switchSession 时：先停网关、写 prefs、最后重新起网关，避免内存 PrefsStore 覆写磁盘。
 */
export async function bindQqPeer(ctx, options) {
  const peerKey = String(options.peerKey || '')
  const sessionId = String(options.sessionId || '')
  if (parsePeerKey(peerKey) === null) throw new Error(`非法的 QQ peer key：${peerKey}`)
  if (sessionId === '') throw new Error('缺少 sessionId')

  try {
    const qq = serviceOf(ctx, 'companionQq')
    if (qq && typeof qq.switchSession === 'function') {
      const prevPrefs = readQqPrefs().sessionIds
      const prevPeer = readQqPeers()[peerKey]
      const previousSessionId = (typeof prevPrefs[peerKey] === 'string' && prevPrefs[peerKey] !== '')
        ? prevPrefs[peerKey]
        : (prevPeer && typeof prevPeer.current === 'string' && prevPeer.current !== '' ? prevPeer.current : null)
      const switched = await qq.switchSession(peerKey, sessionId)
      if (switched && switched.ok) {
        const applied = recordBindingWithoutPrefs(options, previousSessionId)
        setQqPeerCurrent(peerKey, sessionId)
        recordQqMemorySessions([sessionId, previousSessionId].filter((id) => typeof id === 'string' && id !== ''), sessionId, peerKey)
        return {
          ...applied,
          reload: { ok: true, code: 'ok', via: 'switchSession', message: 'QQ 网关已无断连切换到目标会话。' },
        }
      }
    }
  } catch { /* 老版补丁或热切失败，回退到停/写/启 */ }

  const { entry } = findQqEntry(ctx)
  await stopGatewayEntry(entry)
  const applied = applyBinding(options)
  const targetPeerKey = options.peerKey || (applied.record && applied.record.peerKey)
  // 同步 qq-peers.json 的 current，避免网关首条消息到来前 5 秒定时同步把记忆切回旧会话
  if (targetPeerKey) setQqPeerCurrent(targetPeerKey, options.sessionId)
  // 记忆清单：当前目标 + 绑定前的旧会话（上一次 QQ 用的对话），只写这里列出的会话。
  recordQqMemorySessions([options.sessionId, applied.previousSessionId].filter((id) => typeof id === 'string' && id !== ''), options.sessionId, targetPeerKey)
  const reload = await startGatewayEntry(ctx, entry)
  return { ...applied, reload }
}

/** 解绑：同样先停网关、还原 prefs、清 qq-peers.json 与记忆 current、再起网关。 */
export async function unbindQqPeer(ctx, peerKey) {
  const { entry } = findQqEntry(ctx)
  await stopGatewayEntry(entry)
  const removed = removeBinding(peerKey)
  const dropSessionId = removed.record && typeof removed.record.sessionId === 'string' && removed.record.sessionId !== removed.restoredSessionId
    ? removed.record.sessionId
    : ''
  // 清掉 qq-peers.json 的 current（并移除解绑的外部会话），防止 5 秒定时同步把已解绑会话还原回来
  setQqPeerCurrent(peerKey, '', { dropSessionId })
  // 解绑后没有「当前 QQ 对话」了：历史仍保留，但不再往任何会话里注入记忆。
  setQqMemoryCurrent('', peerKey)
  const reload = await startGatewayEntry(ctx, entry)
  return { ...removed, reload }
}

