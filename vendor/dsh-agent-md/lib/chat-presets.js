/**
 * chat-presets.js —— 给 QQ 全局与每个 QQ 对话管理 DSH 模式（agentPreset）。
 *
 * 状态文件（均在 <DSH_HOME>/agents/ 下）：
 *   - companion-preset.json : { "agentPreset": "<id>", "updatedAt": "<iso>" }（缺失/空串 → 默认 'chat'）
 *   - chat-presets.json     : { "<peerKey>": "<presetId>" }（缺失/空串 → 继承 QQ 默认模式）
 *
 * 兼容性：
 *   - DSH 0.3+ / 0.4+ 内置 'chat'（聊天模式），作为 QQ 新对话默认模式；
 *   - DSH 0.2.x 没有内置 'chat'，解析有效默认值时自动回落到 hostDefaultPreset 或首个可用预设 / 'standard'。
 *
 * 只 import node: 内置模块与同目录模块，保证本地 link 安装时不依赖裸包名解析。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { agentsRoot } from './persona.js'

function isValidPeerKey(key) {
  if (typeof key !== 'string' || !key.startsWith('qqbot:')) return false
  const parts = key.split(':')
  if (parts.length < 4) return false
  const appId = parts[1]
  const scope = parts[2]
  const peerId = parts.slice(3).join(':')
  return Boolean(appId && peerId && (scope === 'c2c' || scope === 'group'))
}

/** QQ 新对话的默认 DSH 模式（聊天模式）。 */
export const DEFAULT_QQ_PRESET = 'chat'

/** 校验 agentPreset ID 基本格式（防控制字符/超长/路径穿越）。 */
export function isValidPresetId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9@][A-Za-z0-9._:@/-]{0,127}$/.test(id) && !id.includes('..')
}

/** DSH 内置模式的中文展示文案（与 @deepseek-ai/dsh-client-ui-agent-preset 对齐）。 */
export const BUILTIN_PRESET_LABELS = {
  standard: {
    label: '标准模式',
    description: '处理代码、文件和资料，适合大多数任务。Agent 会按需使用检索、编辑和终端等工具。',
  },
  chat: {
    label: '聊天模式',
    description: '接近 DeepSeek 网页端的对话体验：按需联网搜索、阅读链接后作答。不读写文件，也不运行命令。',
  },
  ptc: {
    label: 'PTC 模式',
    description: '包含标准模式的所有能力，更适合批量调用工具，并对结果进行筛选、整理、去重、统计或汇总的任务。',
  },
  minimal: {
    label: '极简模式',
    description: 'Agent 使用终端和图片读取工具，并支持上下文压缩，适合测试和对比其基础表现。',
  },
  cordis: {
    label: '创造模式',
    description: '用对话定制 DSH：让 Agent 编写插件，添加新功能或界面；也能组合工具和提示词，创建自己的模式。',
  },
}

function writeJsonAtomic(file, value) {
  mkdirSync(agentsRoot(), { recursive: true })
  const body = `${JSON.stringify(value, null, 2)}\n`
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  writeFileSync(tmp, body, 'utf8')
  try {
    renameSync(tmp, file)
  } catch {
    try { writeFileSync(file, body, 'utf8') } finally { try { unlinkSync(tmp) } catch { /* ignore */ } }
  }
}

/* ───────────────────────── QQ 全局默认模式 ───────────────────────── */

export function companionPresetPath() {
  return join(agentsRoot(), 'companion-preset.json')
}

export function readCompanionPreset() {
  try {
    const parsed = JSON.parse(readFileSync(companionPresetPath(), 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return { agentPreset: '', updatedAt: null }
    const raw = typeof parsed.agentPreset === 'string'
      ? parsed.agentPreset
      : (typeof parsed.preset === 'string' ? parsed.preset : '')
    return {
      agentPreset: raw.trim(),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    }
  } catch {
    return { agentPreset: '', updatedAt: null }
  }
}

export function writeCompanionPreset(agentPreset) {
  const value = String(agentPreset || '').trim()
  const file = companionPresetPath()
  const updatedAt = new Date().toISOString()
  if (value === '') {
    try {
      if (existsSync(file)) unlinkSync(file)
      return { agentPreset: '', updatedAt }
    } catch {
      writeJsonAtomic(file, { agentPreset: '', updatedAt })
      return { agentPreset: '', updatedAt }
    }
  }
  const body = { agentPreset: value, updatedAt }
  writeJsonAtomic(file, body)
  return body
}

/* ───────────────────────── 按 QQ 会话分开的模式 ───────────────────────── */

export function chatPresetsPath() {
  return join(agentsRoot(), 'chat-presets.json')
}

export function readChatPresets() {
  try {
    const parsed = JSON.parse(readFileSync(chatPresetsPath(), 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && v.trim() !== '') out[k] = v.trim()
    }
    return out
  } catch {
    return {}
  }
}

export function writeChatPresets(map) {
  const clean = {}
  if (map && typeof map === 'object') {
    for (const [k, v] of Object.entries(map)) {
      if (typeof v === 'string' && v.trim() !== '') clean[k] = v.trim()
    }
  }
  writeJsonAtomic(chatPresetsPath(), clean)
}

/** 某个 peer 指定的模式覆盖（未设置返回 ''）。 */
export function chatPresetOf(peerKey) {
  const map = readChatPresets()
  const val = Object.hasOwn(map, peerKey) ? map[peerKey] : ''
  return typeof val === 'string' ? val.trim() : ''
}

/** 保存某个 peer 的模式覆盖；空串表示清除（回到 QQ 默认模式）。 */
export function saveChatPreset(peerKey, agentPreset) {
  if (!isValidPeerKey(peerKey)) {
    throw Object.assign(new Error('非法或缺少 peerKey'), { status: 400 })
  }
  const map = readChatPresets()
  const value = String(agentPreset || '').trim()
  if (value !== '' && !isValidPresetId(value)) {
    throw Object.assign(new Error('非法的模式 ID：' + value.slice(0, 64)), { status: 400 })
  }
  if (value === '') {
    delete map[peerKey]
  } else {
    map[peerKey] = value
  }
  writeChatPresets(map)
  return { ok: true, peerKey, agentPreset: value }
}

/* ───────────────────────── DSH 模式动态发现与解析 ───────────────────────── */

function agentPresetsService(ctx) {
  if (!ctx) return null
  try {
    if (typeof ctx.get === 'function') {
      const svc = ctx.get('agentPresets')
      if (svc !== undefined && svc !== null) return svc
    }
    return ctx.agentPresets || null
  } catch {
    return null
  }
}

/**
 * 动态读取宿主当前注册的所有 DSH Agent 预设（含内置与第三方/自定义预设，如 blank）。
 * 注意：agentPresets.list() 在有未就绪行时会 await loader.await()，绝不能在插件 apply() 同步启动路径调用。
 */
export async function listDshPresets(ctx) {
  const svc = agentPresetsService(ctx)
  if (!svc || typeof svc.list !== 'function') {
    return { supported: false, hostDefaultPreset: '', presets: [] }
  }
  let raw = []
  try {
    raw = await svc.list()
  } catch {
    return { supported: false, hostDefaultPreset: '', presets: [] }
  }
  const hostDefaultPreset = typeof svc.defaultId === 'string' ? svc.defaultId.trim() : ''
  const presets = (Array.isArray(raw) ? raw : [])
    .filter((row) => row && typeof row.id === 'string' && row.id.trim() !== '')
    .map((row) => {
      const id = row.id.trim()
      const hasPublishedName = typeof row.name === 'string' && row.name.trim() !== ''
      const builtinMeta = BUILTIN_PRESET_LABELS[id]
      const builtin = !hasPublishedName && builtinMeta !== undefined
      const label = hasPublishedName ? row.name.trim() : (builtinMeta ? builtinMeta.label : id)
      const description = typeof row.description === 'string' && row.description.trim() !== ''
        ? row.description.trim()
        : (builtinMeta ? builtinMeta.description : '')
      const order = typeof row.order === 'number' && Number.isFinite(row.order) ? row.order : 999
      const broken = typeof row.broken === 'string' ? row.broken : ''
      return {
        id,
        label,
        description,
        order,
        builtin,
        isHostDefault: hostDefaultPreset !== '' && id === hostDefaultPreset,
        broken,
      }
    })
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  return { supported: true, hostDefaultPreset, presets }
}

/** 从 roster 里挑默认兜底模式：优先 'chat'，DSH 0.2.x 缺 'chat' 时退回宿主默认 / 首个可用 / 'standard'。 */
export function resolveFallbackPreset(roster) {
  if (!roster || roster.supported !== true) return DEFAULT_QQ_PRESET
  const presets = Array.isArray(roster.presets) ? roster.presets : []
  const usable = (id) => Boolean(id && presets.some((p) => p.id === id && !p.broken))
  if (usable(DEFAULT_QQ_PRESET)) return DEFAULT_QQ_PRESET
  if (usable(roster.hostDefaultPreset)) return roster.hostDefaultPreset
  const firstUsable = presets.find((p) => !p.broken)
  if (firstUsable) return firstUsable.id
  return roster.hostDefaultPreset || 'standard'
}

/** 解析当前 QQ 全局默认模式（companion-preset.json 优先，否则回落到聊天模式/0.2.x 兜底）。 */
export function resolveEffectiveDefaultPreset(roster, savedDefault = readCompanionPreset().agentPreset) {
  const saved = String(savedDefault || '').trim()
  if (saved !== '') {
    if (!roster || roster.supported !== true) return saved
    if (Array.isArray(roster.presets) && roster.presets.some((p) => p.id === saved && !p.broken)) return saved
  }
  return resolveFallbackPreset(roster)
}

/** 解析某个 QQ 会话最终生效的模式（per-peer 覆盖 > QQ 默认 > 'chat' / 0.2.x 兜底）。 */
export function resolveEffectivePeerPreset(peerKey, roster, savedDefault = readCompanionPreset().agentPreset) {
  const peer = chatPresetOf(peerKey)
  if (peer !== '') {
    if (!roster || roster.supported !== true) return peer
    if (Array.isArray(roster.presets) && roster.presets.some((p) => p.id === peer && !p.broken)) return peer
  }
  return resolveEffectiveDefaultPreset(roster, savedDefault)
}

/** 读取某个活跃/已加载会话当前使用的 DSH 模式（读不到返回 ''，绝不抛错）。 */
export function sessionPresetOf(ctx, sessionId) {
  const id = String(sessionId || '').trim()
  if (!ctx || id === '') return ''
  const ap = agentPresetsService(ctx)
  try {
    const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : ctx.sessions
    const session = sessions && typeof sessions.get === 'function' ? sessions.get(id) : null
    if (session) {
      if (ap && typeof ap.presetForSession === 'function') {
        const projected = ap.presetForSession(session)
        if (typeof projected === 'string' && projected.trim() !== '') return projected.trim()
      }
      if (typeof session.header?.agentPreset === 'string' && session.header.agentPreset.trim() !== '') {
        return session.header.agentPreset.trim()
      }
    }
  } catch { /* ignore */ }
  try {
    const agents = typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents
    const agent = agents && typeof agents.get === 'function' ? agents.get(id) : null
    if (agent) {
      if (ap && typeof ap.composedPreset === 'function') {
        const composed = ap.composedPreset(agent.ctx)
        if (typeof composed === 'string' && composed.trim() !== '') return composed.trim()
      }
      if (typeof agent.session?.header?.agentPreset === 'string' && agent.session.header.agentPreset.trim() !== '') {
        return agent.session.header.agentPreset.trim()
      }
    }
  } catch { /* ignore */ }
  return ''
}
