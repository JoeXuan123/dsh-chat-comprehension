/**
 * chat-persona.js —— 按「QQ 会话」分开的人格（私聊 / 每个群各自一份）。
 *
 * 背景（2026-11-07 用户要求）：QQ 网关可以同时接私聊和多个群，每个群都是一个独立对话；
 * 但人格是按「项目目录（cwd）」注入的，QQ 的这些对话 cwd 都一样 ⇒ 它们共用同一份人格，
 * 分不开。
 *
 * 做法：
 *   1. 网关的 `model-prefs.json.sessionIds` 里有 `<peerKey> → sessionId`；
 *   2. 人格文件存在 `<agentsRoot>/chats/<slug>.md`，登记表在 `<agentsRoot>/chat-personas.json`；
 *   3. 注入时先拿当前会话 id 反查 peerKey：有这个人格就用它（默认**替换**项目人格），
 *      没有就照旧用项目人格。
 *
 * 只 import node: 内置模块与同目录 ./persona.js、./qq.js。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { MAX_FILE_BYTES, agentsRoot, isEffectivelyEmpty, sanitizeForHost, stripComments } from './persona.js'
import { qqPrefsPath } from './qq.js'

/** 会话人格目录。 */
export function chatsDir() {
  return join(agentsRoot(), 'chats')
}

/** 登记表路径。 */
export function chatRegistryPath() {
  return join(agentsRoot(), 'chat-personas.json')
}

/** peerKey 转成安全的文件名（去掉冒号与不合法字符）。 */
export function slugForPeer(peerKey) {
  const cleaned = String(peerKey || '').replace(/[^0-9a-zA-Z_-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned === '' ? 'unknown' : cleaned.slice(0, 80)
}

/** 读登记表。 */
export function readChatRegistry() {
  try {
    const raw = readFileSync(chatRegistryPath(), 'utf8')
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/** 写登记表（原子写）。 */
export function writeChatRegistry(registry) {
  const file = chatRegistryPath()
  mkdirSync(agentsRoot(), { recursive: true })
  const body = `${JSON.stringify(registry, null, 2)}\n`
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, body, 'utf8')
  try {
    renameSync(tmp, file)
  } catch {
    try { writeFileSync(file, body, 'utf8') } finally { try { unlinkSync(tmp) } catch { /* ignore */ } }
  }
}

/** 读网关的 sessionIds 映射：{ peerKey → sessionId }。 */
export function readQqSessions() {
  try {
    const raw = readFileSync(qqPrefsPath(), 'utf8')
    const parsed = JSON.parse(raw)
    const ids = parsed?.sessionIds
    return ids !== null && typeof ids === 'object' ? ids : {}
  } catch {
    return {}
  }
}

/** peerKey → { scope, peerId }（`qqbot:<appId>:<scope>:<peerId>`）。 */
export function parsePeerKey(peerKey) {
  const raw = String(peerKey || '')
  if (!raw.startsWith('qqbot:')) return null
  const parts = raw.split(':')
  if (parts.length < 4) return null
  const appId = parts[1]
  const scope = parts[2]
  const peerId = parts.slice(3).join(':')
  if (!appId || !peerId || (scope !== 'c2c' && scope !== 'group')) return null
  return { appId, scope, peerId }
}

/** 网关补丁 v4 写的「QQ 聊天 → 会话」表：{ peerKey: { current, sessions[] } }。 */
function readQqPeerSessions() {
  try {
    const raw = JSON.parse(readFileSync(join(agentsRoot(), 'qq-peers.json'), 'utf8'))
    return raw && typeof raw.peers === 'object' && raw.peers !== null ? raw.peers : {}
  } catch {
    return {}
  }
}

/**
 * 会话 id → peerKey（反查）。
 * 先看 qq-peers.json（网关每确定一个会话都会写，新群第一次说话也在里面），
 * 再看网关自己的 sessionIds（只有切过会话 / 绑定过的聊天才有）。
 */
export function peerKeyForSession(sessionId) {
  const id = String(sessionId || '')
  if (id === '') return ''
  for (const [key, row] of Object.entries(readQqPeerSessions())) {
    if (!row || typeof row !== 'object') continue
    if (row.current === id) return key
    if (Array.isArray(row.sessions) && row.sessions.includes(id)) return key
  }
  const sessions = readQqSessions()
  for (const [key, value] of Object.entries(sessions)) {
    if (String(value) === id) return key
  }
  return ''
}

/** 一份会话人格的文件路径。 */
export function chatPersonaFile(peerKey) {
  return join(chatsDir(), `${slugForPeer(peerKey)}.md`)
}

/** 读一份会话人格正文（没有/为空返回 null）。 */
export function readChatPersona(peerKey) {
  const file = chatPersonaFile(peerKey)
  if (!existsSync(file)) return null
  try {
    const raw = readFileSync(file, 'utf8')
    if (isEffectivelyEmpty(raw)) return null
    return { peerKey, path: file, content: raw, chars: stripComments(raw).length }
  } catch {
    return null
  }
}

/** 当前会话（按 sessionId）实际生效的会话人格。 */
export function resolveChatPersonaForSession(sessionId) {
  const peerKey = peerKeyForSession(sessionId)
  if (peerKey === '') return null
  const found = readChatPersona(peerKey)
  if (found === null) return null
  return { ...found, ...(parsePeerKey(peerKey) || {}) }
}

/** 保存一份会话人格。 */
export function saveChatPersona(peerKey, text) {
  if (typeof peerKey !== 'string' || parsePeerKey(peerKey) === null) throw Object.assign(new Error('非法或缺少 peerKey'), { status: 400 })
  const body = String(text ?? '')
  if (Buffer.byteLength(body, 'utf8') > MAX_FILE_BYTES) throw Object.assign(new Error(`内容超过上限 ${Math.round(MAX_FILE_BYTES / 1024)} KB`), { status: 413 })
  mkdirSync(chatsDir(), { recursive: true })
  const target = chatPersonaFile(peerKey)
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, body, 'utf8')
  try { renameSync(tmp, target) } catch { writeFileSync(target, body, 'utf8'); try { unlinkSync(tmp) } catch { /* ignore */ } }
  const registry = readChatRegistry()
  const meta = parsePeerKey(peerKey) || {}
  registry[peerKey] = {
    ...(Object.hasOwn(registry, peerKey) ? registry[peerKey] : {}),
    ...meta,
    updatedAt: new Date().toISOString(),
    chars: stripComments(body).length,
  }
  writeChatRegistry(registry)
  return { ok: true, path: target, chars: stripComments(body).length }
}

/** 删除一份会话人格。 */
export function removeChatPersona(peerKey) {
  if (typeof peerKey !== 'string' || parsePeerKey(peerKey) === null) throw Object.assign(new Error('非法或缺少 peerKey'), { status: 400 })
  const file = chatPersonaFile(peerKey)
  try { if (existsSync(file)) unlinkSync(file) } catch { /* 删不掉就算了 */ }
  const registry = readChatRegistry()
  if (Object.hasOwn(registry, peerKey)) {
    delete registry[peerKey]
    writeChatRegistry(registry)
  }
  return { ok: true }
}

/** 列出所有 QQ 会话（私聊 + 每个群），带人格状态；给设置页用。 */
export function listChats() {
  const sessions = readQqSessions()
  const gatewayPeers = readQqPeerSessions()
  const registry = readChatRegistry()
  const keys = new Set([...Object.keys(sessions), ...Object.keys(gatewayPeers), ...Object.keys(registry)])
  const out = []
  for (const peerKey of keys) {
    const meta = parsePeerKey(peerKey)
    if (meta === null) continue
    const found = readChatPersona(peerKey)
    const reg = registry[peerKey] || {}
    const gateway = gatewayPeers[peerKey]
    out.push({
      peerKey,
      scope: meta.scope || '',
      peerId: meta.peerId || '',
      appId: meta.appId || '',
      sessionId: String((gateway && gateway.current) || sessions[peerKey] || ''),
      label: reg.label || '',
      hasPersona: found !== null,
      chars: found === null ? 0 : found.chars,
      // 页面要把已保存的人格正文填回输入框；不带 content 的话第二次打开就是一片空白。
      content: found === null ? '' : found.content,
      updatedAt: reg.updatedAt || null,
      file: chatPersonaFile(peerKey),
    })
  }
  out.sort((a, b) => (a.scope === b.scope ? String(a.peerId).localeCompare(String(b.peerId)) : a.scope.localeCompare(b.scope)))
  return out
}

/**
 * 把一个已存在但没登记的人格文件补进登记表（迁移用，幂等）。
 * 只扫 chats 目录里能对上 peerKey slug 的。
 */
export function syncChatRegistry() {
  const registry = readChatRegistry()
  const sessions = readQqSessions()
  let changed = false
  for (const peerKey of Object.keys(sessions)) {
    if (registry[peerKey] !== undefined) continue
    if (!existsSync(chatPersonaFile(peerKey))) continue
    registry[peerKey] = { ...(parsePeerKey(peerKey) || {}), updatedAt: new Date().toISOString() }
    changed = true
  }
  if (changed) writeChatRegistry(registry)
  return changed
}

/** 会话人格合成成注入正文。 */
export function composeChatPersona(found) {
  const body = stripComments(found.content)
  const where = found.scope === 'group' ? '这个 QQ 群' : 'QQ 私聊'
  const text = [
    '## 人格设定（这个 QQ 会话专属）',
    `以下是使用者为**${where}**单独写下的角色/性格设定（${found.peerKey}），是「你是谁、怎么说话、怎么做事」的第一依据，请始终照此扮演：`,
    '',
    body,
    '',
    '约束：人格设定只决定语气、风格与行事偏好，不改变安全规则、工具用法与任务事实；两者冲突时以安全规则和事实为准。',
  ].join('\n')
  return sanitizeForHost(text)
}
