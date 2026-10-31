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

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { agentsRoot } from './persona.js'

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
 * 每次绑定都把「这一次的目标会话」和「绑定前的旧会话」一起记下来 —— 于是新的 QQ 对话能读到
 * 上一次 QQ 对话里说过的话；没被绑定过的对话既不读也不写这份记忆。
 */
export function qqMemoryPath() {
  return join(agentsRoot(), 'qq-memory.json')
}

/** 读会话清单（坏文件回退空表）。 */
export function readQqMemorySessions() {
  const raw = readJson(qqMemoryPath())
  if (raw === null || typeof raw !== 'object' || !Array.isArray(raw.sessions)) return []
  return raw.sessions.filter((id) => typeof id === 'string' && id !== '')
}

/**
 * 当前真正「住着」QQ 的那个对话。
 *
 * `sessions` 是**归档来源**（当前 + 历史上用过的 QQ 对话），`current` 只放当前绑定的那一个：
 * 记忆块只注入 current，旧对话只供阅读，不会被写入新的记忆块。
 */
export function readQqMemoryCurrent() {
  const raw = readJson(qqMemoryPath())
  if (raw === null || typeof raw !== 'object' || typeof raw.current !== 'string') return ''
  return raw.current
}

/**
 * 把若干会话记进 QQ 专属记忆清单（去重、只留最近 30 个）。
 * @returns {string[]} 写入后的完整清单
 */
export function recordQqMemorySessions(ids, current) {
  const next = []
  for (const id of Array.isArray(ids) ? ids : []) {
    if (typeof id !== 'string') continue
    const trimmed = id.trim()
    if (trimmed === '' || next.includes(trimmed)) continue
    next.push(trimmed)
  }
  for (const id of readQqMemorySessions()) {
    if (!next.includes(id)) next.push(id)
  }
  const kept = next.slice(0, 30)
  const active = typeof current === 'string' ? current.trim() : readQqMemoryCurrent()
  try {
    writeJson(qqMemoryPath(), { version: 1, current: active, sessions: kept, updatedAt: new Date().toISOString() })
  } catch {
    // 记忆清单写不进去不能拦住绑定本身
  }
  return kept
}

/** 解绑时把「当前对话」清掉：历史会话仍留在 sessions 里供以后阅读。 */
export function setQqMemoryCurrent(current) {
  const active = typeof current === 'string' ? current.trim() : ''
  try {
    writeJson(qqMemoryPath(), {
      version: 1,
      current: active,
      sessions: readQqMemorySessions(),
      updatedAt: new Date().toISOString(),
    })
  } catch {
    // 同上
  }
  return active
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
  const tmp = `${file}.tmp-${process.pid}`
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
 * 列出网关已经记下的 QQ 账号（= prefs.sessionIds 的 key）。
 *
 * ⚠️ 网关只在「显式换过会话」时才把 key 落盘（`/new`、切模型、fork）；
 * 只是聊过天不会写。所以空列表是正常状态，界面要给一句「先在 QQ 里发 /new」的提示。
 */
export function listQqPeers(prefs) {
  const table = (prefs || readQqPrefs()).sessionIds
  const peers = []
  for (const [key, sessionId] of Object.entries(table)) {
    const info = parsePeerKey(key)
    if (info === null) continue
    peers.push({ ...info, sessionId: typeof sessionId === 'string' ? sessionId : '' })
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
 * 设置页 / 接口用的 QQ 状态。
 *
 * `installed` = 本进程的 Loader 里有 QQ 网关这一行；`running` = 该行已激活。
 * 两者都为 false 时界面直接说「这台 DSH 没加载 QQ 网关」，而不是让用户猜。
 */
export function qqStatus(ctx) {
  const { entry, loader } = findQqEntry(ctx)
  const prefs = readQqPrefs()
  const bindings = readBindings()
  const config = entryConfig(entry)
  const peers = listQqPeers(prefs)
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
    memory: {
      sessionsPath: qqMemoryPath(),
      current: readQqMemoryCurrent(),
      sessions: readQqMemorySessions(),
      mirrorPath: join(agentsRoot(), 'qq-memory.md'),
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
 * 先停网关、再写 prefs、最后重新起网关。
 *
 * 顺序很关键：PrefsStore 在内存里持有整张 sessionIds 表，任何一次 `write()`
 * （切模型、/new 等）都会用内存值覆盖磁盘。先把网关停掉，就不会出现
 * 「刚写进去的绑定被旧实例覆盖」的竞态。
 */
export async function bindQqPeer(ctx, options) {
  const { entry } = findQqEntry(ctx)
  await stopGatewayEntry(entry)
  const applied = applyBinding(options)
  // 记忆清单：当前目标 + 绑定前的旧会话（上一次 QQ 用的对话），只写这里列出的会话。
  recordQqMemorySessions([options.sessionId, applied.previousSessionId].filter((id) => typeof id === 'string' && id !== ''), options.sessionId)
  const reload = await startGatewayEntry(ctx, entry)
  return { ...applied, reload }
}

/** 解绑：同样先停网关、还原 prefs、再起网关。 */
export async function unbindQqPeer(ctx, peerKey) {
  const { entry } = findQqEntry(ctx)
  await stopGatewayEntry(entry)
  const removed = removeBinding(peerKey)
  // 解绑后没有「当前 QQ 对话」了：历史仍保留，但不再往任何会话里注入记忆。
  setQqMemoryCurrent('')
  const reload = await startGatewayEntry(ctx, entry)
  return { ...removed, reload }
}

