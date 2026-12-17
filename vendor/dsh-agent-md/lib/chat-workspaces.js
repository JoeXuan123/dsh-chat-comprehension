/**
 * chat-workspaces.js —— 给每个 QQ 对话指定它跑在哪个「工作区」。
 *
 * 为什么需要：人格是按工作区（会话 cwd）注入的；QQ 网关默认用同一个 cwd，
 * 于是 QQ 的私聊 / 各个群全都套用同一个工作区的人格。把每个 peer 指定到不同工作区后，
 * 新建的会话会用那个工作区的目录（和它的人格）。
 *
 * 存：<agentsRoot>/chat-workspaces.json  { "<peerKey>": "<绝对路径>" }
 * 读：QQ 网关的会话管理器在建新会话时按 peerKey 取（见 qqbot 补丁 v3）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

import { agentsRoot } from './persona.js'
import { parsePeerKey, readQqSessions } from './chat-persona.js'

export function chatWorkspacesPath() {
  return join(agentsRoot(), 'chat-workspaces.json')
}

export function readChatWorkspaces() {
  try {
    const parsed = JSON.parse(readFileSync(chatWorkspacesPath(), 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function writeChatWorkspaces(map) {
  const file = chatWorkspacesPath()
  mkdirSync(agentsRoot(), { recursive: true })
  const body = `${JSON.stringify(map, null, 2)}\n`
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, body, 'utf8')
  try {
    renameSync(tmp, file)
  } catch {
    try { writeFileSync(file, body, 'utf8') } finally { try { unlinkSync(tmp) } catch { /* ignore */ } }
  }
}

/** 某个 peer 指定的工作区（没有返回 ''）。 */
export function chatWorkspaceOf(peerKey) {
  const map = readChatWorkspaces()
  const cwd = Object.hasOwn(map, peerKey) ? map[peerKey] : ''
  return typeof cwd === 'string' ? cwd : ''
}

/** 保存；cwd 为空表示清除（回到网关默认）。 */
export function saveChatWorkspace(peerKey, cwd) {
  if (typeof peerKey !== 'string' || parsePeerKey(peerKey) === null) throw Object.assign(new Error('非法或缺少 peerKey'), { status: 400 })
  const map = readChatWorkspaces()
  const value = String(cwd || '').trim()
  if (value === '') {
    delete map[peerKey]
    writeChatWorkspaces(map)
    return { ok: true, peerKey, cwd: '' }
  }
  if (!isAbsolute(value)) throw Object.assign(new Error('工作区必须是绝对路径'), { status: 400 })
  if (!existsSync(value)) throw Object.assign(new Error('这个目录不存在：' + value), { status: 400 })
  let isDir = false
  try { isDir = statSync(value).isDirectory() } catch { isDir = false }
  if (!isDir) throw Object.assign(new Error('不是目录：' + value), { status: 400 })
  map[peerKey] = value
  writeChatWorkspaces(map)
  return { ok: true, peerKey, cwd: value }
}

/** 列表：每个 QQ 会话 + 它指定到哪个工作区。 */
export function listChatWorkspaces() {
  const sessions = readQqSessions()
  const map = readChatWorkspaces()
  return Object.keys(sessions).map((peerKey) => ({
    peerKey,
    ...(parsePeerKey(peerKey) || {}),
    sessionId: String(sessions[peerKey] || ''),
    cwd: typeof map[peerKey] === 'string' ? map[peerKey] : '',
  }))
}
