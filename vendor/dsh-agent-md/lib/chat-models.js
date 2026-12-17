/**
 * chat-models.js —— 按「QQ 会话」指定模型（私聊 / 每个群各自一份）。
 *
 * 背景（2026-11-07 用户要求）：QQ 接进来的每个私聊/群都是一个独立对话，
 * 希望它们各自能用 DSH 里已经配置好的某个 provider 的某个 model。
 *
 * 做法：
 *   - 登记表 `<agentsRoot>/chat-models.json`：`<peerKey> → { provider, model, reasoningEffort? }`
 *   - `agent/created` 时按会话 id 反查 peerKey，命中就 `agent.model.select(...)`，
 *     只影响这个会话，不动全局默认模型。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { agentsRoot } from './persona.js'
import { peerKeyForSession, parsePeerKey, readQqSessions } from './chat-persona.js'
import { readQqPeers } from './qq.js'

export function chatModelsPath() {
  return join(agentsRoot(), 'chat-models.json')
}

export function readChatModels() {
  try {
    const parsed = JSON.parse(readFileSync(chatModelsPath(), 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function writeChatModels(registry) {
  const file = chatModelsPath()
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

/** 全局默认模型（由 dsh-chat-comprehension 写入；没有返回 null）。 */
export function globalModel() {
  try {
    const parsed = JSON.parse(readFileSync(join(agentsRoot(), 'companion-model.json'), 'utf8'))
    const provider = String(parsed?.provider || '').trim()
    const model = String(parsed?.model || '').trim()
    if (provider === '' || model === '') return null
    const reasoningEffort = String(parsed?.reasoningEffort || '').trim()
    return { provider, model, ...(reasoningEffort !== '' ? { reasoningEffort } : {}) }
  } catch {
    return null
  }
}

/** 这个会话被指定的模型选择（没有返回 null）。 */
export function chatModelForSession(sessionId) {
  const peerKey = peerKeyForSession(sessionId)
  if (peerKey === '') return null
  const entry = readChatModels()[peerKey]
  if (entry === null || typeof entry !== 'object') return null
  const provider = String(entry.provider || '').trim()
  const model = String(entry.model || '').trim()
  if (provider === '' || model === '') return null
  const reasoningEffort = String(entry.reasoningEffort || '').trim()
  return { peerKey, provider, model, ...(reasoningEffort !== '' ? { reasoningEffort } : {}) }
}

/** 保存一个会话的模型（provider/model 必须非空）。 */
export function saveChatModel(peerKey, selection) {
  if (typeof peerKey !== 'string' || parsePeerKey(peerKey) === null) throw Object.assign(new Error('非法或缺少 peerKey'), { status: 400 })
  const provider = String(selection?.provider || '').trim()
  const model = String(selection?.model || '').trim()
  if (provider === '' || model === '') throw Object.assign(new Error('provider 和 model 都要填'), { status: 400 })
  const reasoningEffort = String(selection?.reasoningEffort || '').trim()
  const registry = readChatModels()
  registry[peerKey] = {
    ...(parsePeerKey(peerKey) || {}),
    provider,
    model,
    ...(reasoningEffort !== '' ? { reasoningEffort } : {}),
    updatedAt: new Date().toISOString(),
  }
  writeChatModels(registry)
  return { ok: true, selection: registry[peerKey] }
}

export function removeChatModel(peerKey) {
  if (typeof peerKey !== 'string' || parsePeerKey(peerKey) === null) throw Object.assign(new Error('非法或缺少 peerKey'), { status: 400 })
  const registry = readChatModels()
  if (Object.hasOwn(registry, peerKey)) {
    delete registry[peerKey]
    writeChatModels(registry)
  }
  return { ok: true }
}

/** 列出所有 QQ 会话 + 它们各自的模型（给设置页用：合并 prefs、qq-peers 与 chat-models）。 */
export function listChatModels() {
  const sessions = readQqSessions()
  const gatewayPeers = readQqPeers()
  const registry = readChatModels()
  const keys = new Set([...Object.keys(sessions), ...Object.keys(gatewayPeers), ...Object.keys(registry)])
  const out = []
  for (const peerKey of keys) {
    const meta = parsePeerKey(peerKey)
    if (meta === null) continue
    const entry = Object.hasOwn(registry, peerKey) && registry[peerKey] && typeof registry[peerKey] === 'object' ? registry[peerKey] : {}
    const gw = Object.hasOwn(gatewayPeers, peerKey) ? gatewayPeers[peerKey] : null
    out.push({
      peerKey,
      ...meta,
      sessionId: String((gw && gw.current) || sessions[peerKey] || ''),
      provider: String(entry.provider || ''),
      model: String(entry.model || ''),
      reasoningEffort: String(entry.reasoningEffort || ''),
      updatedAt: entry.updatedAt || null,
    })
  }
  return out
}
