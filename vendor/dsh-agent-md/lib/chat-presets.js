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
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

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

/** DSH 0.3.x–0.4.0（或 0.4.1+ 已启用聊天模式时）QQ 新对话的优先默认模式。 */
export const DEFAULT_QQ_PRESET = 'chat'

/** DSH 0.4.1-alpha.1+ 合并后默认提供的内置智能体模式 ID。 */
export const DEFAULT_AGENT_MODE_PRESET = 'ptc'

/** 校验 agentPreset ID 基本格式（防控制字符/超长/路径穿越）。 */
export function isValidPresetId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9@][A-Za-z0-9._:@/-]{0,127}$/.test(id) && !id.includes('..')
}

/* ───────────────────────── DSH 版本识别与语义版本比较 ───────────────────────── */

/** 解析 SemVer（支持 prerelease 如 0.4.1-alpha.1，忽略 +build）。 */
export function parseDshSemver(raw) {
  const text = String(raw || '').trim()
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text)
  if (!m) return null
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part)) : [],
  }
}

/** 比较两个 DSH 语义版本，返回 -1 / 0 / 1；任一非法返回 null。 */
export function compareDshSemver(a, b) {
  const pa = typeof a === 'object' && a !== null ? a : parseDshSemver(a)
  const pb = typeof b === 'object' && b !== null ? b : parseDshSemver(b)
  if (!pa || !pb) return null
  for (const field of ['major', 'minor', 'patch']) {
    if (pa[field] !== pb[field]) return pa[field] > pb[field] ? 1 : -1
  }
  const aPre = pa.prerelease
  const bPre = pb.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1
  const len = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < len; i += 1) {
    if (i >= aPre.length) return -1
    if (i >= bPre.length) return 1
    const ai = aPre[i]
    const bi = bPre[i]
    if (ai === bi) continue
    const aNum = typeof ai === 'number'
    const bNum = typeof bi === 'number'
    if (aNum && bNum) return ai > bi ? 1 : -1
    if (aNum !== bNum) return aNum ? -1 : 1
    return String(ai) > String(bi) ? 1 : -1
  }
  return 0
}

/** 判断 DSH 版本是否达到指定下限（含 prerelease，例如 0.4.1-alpha.1 >= 0.4.1-alpha.1）。 */
export function isDshVersionAtLeast(version, minVersion) {
  const cmp = compareDshSemver(version, minVersion)
  return cmp !== null && cmp >= 0
}

const DSH_VERSION_PROBE_PKGS = [
  '@deepseek-ai/dsh-app-boot',
  '@deepseek-ai/dsh-agent-preset-registry',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-agent',
  '@deepseek-ai/dsh-session',
]

/**
 * 探测宿主当前运行的 DSH 版本号（如 '0.4.1-alpha.1'、'0.4.0-rc.1'、'0.3.0-rc.5'）。
 * 按优先级：profileContext.runtimeVersion → pluginPackages.packageOf → createRequire(baseUrl) → ''。
 */
export function detectDshRuntimeVersion(ctx) {
  if (ctx) {
    try {
      const pc = typeof ctx.get === 'function' ? ctx.get('profileContext') : ctx.profileContext
      if (pc && typeof pc.runtimeVersion === 'string' && parseDshSemver(pc.runtimeVersion)) {
        return pc.runtimeVersion.trim()
      }
    } catch { /* ignore */ }

    const anchors = []
    if (typeof ctx.baseUrl === 'string' && ctx.baseUrl.trim() !== '') anchors.push(ctx.baseUrl.trim())
    try {
      const pc = typeof ctx.get === 'function' ? ctx.get('profileContext') : ctx.profileContext
      if (pc && typeof pc.installAnchor === 'string' && pc.installAnchor.trim() !== '') {
        const anchor = pc.installAnchor.trim()
        const url = anchor.startsWith('file://')
          ? anchor
          : pathToFileURL(/\.(json|m?js|cjs)$/i.test(anchor) ? anchor : join(anchor, 'package.json')).href
        if (!anchors.includes(url)) anchors.push(url)
      }
    } catch { /* ignore */ }

    try {
      const pp = typeof ctx.get === 'function' ? ctx.get('pluginPackages') : ctx.pluginPackages
      if (pp && typeof pp.packageOf === 'function') {
        for (const anchor of anchors) {
          for (const pkg of DSH_VERSION_PROBE_PKGS) {
            try {
              const hit = pp.packageOf(pkg, anchor)
              if (hit && typeof hit.version === 'string' && parseDshSemver(hit.version)) {
                return hit.version.trim()
              }
            } catch { /* ignore */ }
          }
        }
      }
    } catch { /* ignore */ }

    for (const anchor of anchors) {
      try {
        const req = createRequire(anchor)
        for (const pkg of DSH_VERSION_PROBE_PKGS) {
          try {
            const manifestPath = req.resolve(pkg + '/package.json')
            const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
            if (manifest && typeof manifest.version === 'string' && parseDshSemver(manifest.version)) {
              return manifest.version.trim()
            }
          } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    }
  }
  return ''
}

/**
 * 判断当前宿主所处的 DSH 模式体系时代：
 *   - 'v041+'    : DSH >= 0.4.1-alpha.1（合并为「智能体模式」ptc 默认，standard 为可开启的「传统模式」，chat 需在高级设置开启）
 *   - 'v030-040' : DSH 0.3.x – 0.4.0（标准模式 / 聊天模式 / PTC 模式 / 极简模式 / 创造模式并列）
 *   - 'v02x'     : DSH 0.2.x（无聊天模式）
 */
export function resolveDshPresetEra({ dshVersion = '', hasLegacyModel = false, hasChatPreset = false } = {}) {
  const ver = String(dshVersion || '').trim()
  if (ver !== '' && parseDshSemver(ver)) {
    if (isDshVersionAtLeast(ver, '0.4.1-alpha.1')) return 'v041+'
    if (isDshVersionAtLeast(ver, '0.3.0-alpha.1')) return 'v030-040'
    return 'v02x'
  }
  if (hasLegacyModel) return 'v041+'
  if (hasChatPreset) return 'v030-040'
  return 'v02x'
}

/** DSH 0.2.x–0.4.0 内置模式的中文展示文案。 */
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

/** DSH 0.4.1-alpha.1+ 内置模式的中文展示文案（与 @deepseek-ai/dsh-client-ui-agent-preset@0.4.1 对齐）。 */
export const BUILTIN_PRESET_LABELS_V041 = {
  ptc: {
    label: '智能体模式',
    description: '编写代码、撰写文档、分析数据。开启「自动电脑操作」后，智能体还可以操作你授权的应用。',
  },
  chat: {
    label: '聊天模式',
    description: '接近 DeepSeek 网页端的对话体验：按需联网搜索、阅读链接后作答。不读写文件，也不运行命令。',
  },
  standard: {
    label: '传统模式',
    description: 'Agent 直接调用工具来检索资料、编辑文件和运行命令，适用于依赖直接调用工具的工作流。',
  },
  minimal: {
    label: '极简模式',
    description: 'Agent 使用终端和图片读取工具，并支持上下文压缩，适合测试和对比其基础表现。',
  },
}

/** 按 DSH 模式时代取内置预设的本地化文案。 */
export function builtinPresetMeta(id, presetEra = 'v030-040') {
  const key = String(id || '').trim()
  if (!key) return undefined
  if (presetEra === 'v041+') {
    return Object.hasOwn(BUILTIN_PRESET_LABELS_V041, key) ? BUILTIN_PRESET_LABELS_V041[key] : undefined
  }
  return Object.hasOwn(BUILTIN_PRESET_LABELS, key) ? BUILTIN_PRESET_LABELS[key] : undefined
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
 * 读取 DSH 0.4.1+ 中 `ui-agent-preset` 的 `chatEnabled` 开关（决定聊天模式是否在选择器中显示）。
 * 返回 true / false / null（null 表示未找到 ui-agent-preset 配置项，视为未开启）。
 */
export function readUiChatEnabledSetting(ctx) {
  if (!ctx) return null
  try {
    const settings = typeof ctx.get === 'function' ? ctx.get('settings') : ctx.settings
    if (settings && typeof settings.describe === 'function') {
      const list = settings.describe()
      if (Array.isArray(list)) {
        const hit = list.find((row) => row && row.ns === 'ui-agent-preset')
        if (hit && hit.value && typeof hit.value === 'object') {
          if (typeof hit.value.chatEnabled === 'boolean') return hit.value.chatEnabled
          return false
        }
      }
    }
  } catch { /* ignore */ }
  try {
    const loader = typeof ctx.get === 'function' ? ctx.get('loader') : ctx.loader
    if (loader && typeof loader.entries === 'function') {
      for (const entry of loader.entries()) {
        const opts = entry && entry.options
        if (!opts) continue
        if (opts.id === 'ui-agent-preset' || opts.name === '@deepseek-ai/dsh-client-ui-agent-preset') {
          const cfg = opts.config
          if (cfg && typeof cfg === 'object' && typeof cfg.chatEnabled === 'boolean') return cfg.chatEnabled
          return false
        }
      }
    }
  } catch { /* ignore */ }
  return null
}

function formatPresetRow(row, { presetEra, hostDefaultPreset }) {
  const id = String(row.id || '').trim()
  const hasPublishedName = typeof row.name === 'string' && row.name.trim() !== ''
  const builtinMeta = builtinPresetMeta(id, presetEra)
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
    isHostDefault: Boolean(row.isDefault) || (hostDefaultPreset !== '' && id === hostDefaultPreset),
    broken,
  }
}

/**
 * 动态读取宿主当前版本应展示的 DSH Agent 预设（含内置与第三方/自定义预设，如 blank）。
 * - DSH 0.4.1-alpha.1+：优先读取 remoteExportList()，遵守 availability(hidden/legacy) 与 ui-agent-preset.chatEnabled，
 *   并将 ptc 标记为「智能体模式」、standard 标记为「传统模式」，隐藏项保留在 unavailable 映射里供历史会话展示名称。
 * - DSH 0.3.x–0.4.0：展示标准模式 / 聊天模式 / PTC 模式 / 极简模式 / 创造模式 + 自定义预设。
 * - DSH 0.2.x：展示可用内置模式 + 自定义预设。
 * 注意：agentPresets.list() / remoteExportList() 在有未就绪行时会 await loader.await()，绝不能在插件 apply() 同步启动路径调用。
 */
export async function listDshPresets(ctx) {
  const dshVersion = detectDshRuntimeVersion(ctx)
  const svc = agentPresetsService(ctx)
  if (!svc || (typeof svc.list !== 'function' && typeof svc.remoteExportList !== 'function')) {
    const presetEra = resolveDshPresetEra({ dshVersion })
    return {
      supported: false,
      dshVersion,
      presetEra,
      hostDefaultPreset: '',
      chatEnabled: null,
      legacyEnabled: null,
      unavailable: {},
      presets: [],
    }
  }

  let remoteRoster = null
  let rawRows = []
  try {
    if (typeof svc.remoteExportList === 'function') {
      const res = await svc.remoteExportList()
      if (res && typeof res === 'object' && Array.isArray(res.presets)) {
        remoteRoster = res
        rawRows = res.presets
      } else if (Array.isArray(res)) {
        rawRows = res
      }
    }
    if (!remoteRoster && typeof svc.list === 'function') {
      rawRows = await svc.list()
    }
  } catch {
    const presetEra = resolveDshPresetEra({ dshVersion })
    return {
      supported: false,
      dshVersion,
      presetEra,
      hostDefaultPreset: '',
      chatEnabled: null,
      legacyEnabled: null,
      unavailable: {},
      presets: [],
    }
  }

  let hasLegacyConfig = false
  try {
    hasLegacyConfig = Boolean(svc.config && svc.config.legacyEnabled !== undefined)
  } catch { /* ignore */ }
  const hasLegacyModel = Boolean(
    hasLegacyConfig
    || (remoteRoster && (
      typeof remoteRoster.legacyEnabled === 'boolean'
      || Array.isArray(remoteRoster.legacyIds)
      || (remoteRoster.unavailable && typeof remoteRoster.unavailable === 'object')
    )),
  )
  const validRows = (Array.isArray(rawRows) ? rawRows : [])
    .filter((row) => row && typeof row.id === 'string' && row.id.trim() !== '')
  const hasChatInRoster = validRows.some((row) => row.id.trim() === 'chat')
    || Boolean(remoteRoster && remoteRoster.unavailable && Object.hasOwn(remoteRoster.unavailable, 'chat'))
  const presetEra = resolveDshPresetEra({ dshVersion, hasLegacyModel, hasChatPreset: hasChatInRoster })

  const hostDefaultFromRow = validRows.find((r) => r.isDefault === true)?.id?.trim() || ''
  const hostDefaultPreset = (typeof svc.defaultId === 'string' && svc.defaultId.trim() !== '')
    ? svc.defaultId.trim()
    : hostDefaultFromRow

  const unavailable = {}
  if (remoteRoster && remoteRoster.unavailable && typeof remoteRoster.unavailable === 'object') {
    for (const [key, src] of Object.entries(remoteRoster.unavailable)) {
      if (!key || !src || typeof src !== 'object') continue
      const formatted = formatPresetRow({ ...src, id: src.id || key }, { presetEra, hostDefaultPreset })
      unavailable[key] = {
        id: formatted.id,
        label: formatted.label,
        description: formatted.description,
      }
    }
  }

  let legacyEnabled = null
  if (remoteRoster && typeof remoteRoster.legacyEnabled === 'boolean') {
    legacyEnabled = remoteRoster.legacyEnabled
  } else if (presetEra === 'v041+') {
    try {
      const lv = svc.config?.legacyEnabled
      if (lv && typeof lv.get === 'function') legacyEnabled = Boolean(lv.get())
      else if (typeof lv === 'boolean') legacyEnabled = lv
    } catch { /* ignore */ }
  }

  let chatEnabled = null
  let filteredRows = validRows
  if (presetEra === 'v041+') {
    // 若宿主未提供 remoteExportList（例如部分测试 mock 只实现了 list()），在 0.4.1+ 仍兜底过滤 availability: hidden/legacy
    if (!remoteRoster) {
      filteredRows = filteredRows.filter((row) => {
        if (row.availability === 'hidden') {
          const fmt = formatPresetRow(row, { presetEra, hostDefaultPreset })
          unavailable[fmt.id] = { id: fmt.id, label: fmt.label, description: fmt.description }
          return false
        }
        if (row.availability === 'legacy' && legacyEnabled !== true) {
          const fmt = formatPresetRow(row, { presetEra, hostDefaultPreset })
          unavailable[fmt.id] = { id: fmt.id, label: fmt.label, description: fmt.description }
          return false
        }
        return true
      })
    }
    const chatRow = filteredRows.find((row) => {
      const id = row.id.trim()
      const hasPublishedName = typeof row.name === 'string' && row.name.trim() !== ''
      return id === 'chat' && !hasPublishedName
    })
    if (chatRow) {
      const uiChat = readUiChatEnabledSetting(ctx)
      chatEnabled = Boolean(chatRow.isDefault || hostDefaultPreset === 'chat' || uiChat === true)
      if (!chatEnabled) {
        const fmt = formatPresetRow(chatRow, { presetEra, hostDefaultPreset })
        unavailable.chat = { id: fmt.id, label: fmt.label, description: fmt.description }
        filteredRows = filteredRows.filter((row) => row !== chatRow)
      }
    } else if (Object.hasOwn(unavailable, 'chat')) {
      chatEnabled = false
    }
  }

  const presets = filteredRows
    .map((row) => formatPresetRow(row, { presetEra, hostDefaultPreset }))
    .sort((a, b) => Number(b.builtin) - Number(a.builtin) || a.order - b.order || a.id.localeCompare(b.id))

  return {
    supported: true,
    dshVersion,
    presetEra,
    hostDefaultPreset,
    chatEnabled,
    legacyEnabled,
    unavailable,
    presets,
  }
}

/**
 * 从 roster 里挑默认兜底模式：
 *   - DSH 0.3.x–0.4.0（或 0.4.1+ 且已开启聊天模式）：优先 'chat'（聊天模式）
 *   - DSH 0.4.1-alpha.1+（默认仅提供智能体模式 + 自定义模式）：优先宿主默认 'ptc'（智能体模式）
 *   - DSH 0.2.x（无 'chat'）：优先宿主默认 'standard'（标准模式）
 */
export function resolveFallbackPreset(roster) {
  if (!roster || roster.supported !== true) {
    if (roster && roster.presetEra === 'v041+') return roster.hostDefaultPreset || DEFAULT_AGENT_MODE_PRESET
    return DEFAULT_QQ_PRESET
  }
  const presets = Array.isArray(roster.presets) ? roster.presets : []
  const usable = (id) => Boolean(id && presets.some((p) => p.id === id && !p.broken))
  if (usable(DEFAULT_QQ_PRESET)) return DEFAULT_QQ_PRESET
  if (usable(roster.hostDefaultPreset)) return roster.hostDefaultPreset
  if (roster.presetEra === 'v041+' && usable(DEFAULT_AGENT_MODE_PRESET)) return DEFAULT_AGENT_MODE_PRESET
  const firstUsable = presets.find((p) => !p.broken)
  if (firstUsable) return firstUsable.id
  return roster.hostDefaultPreset || (roster.presetEra === 'v041+' ? DEFAULT_AGENT_MODE_PRESET : 'standard')
}

/** 解析当前 QQ 全局默认模式（companion-preset.json 优先，否则按当前 DSH 版本回落到默认模式）。 */
export function resolveEffectiveDefaultPreset(roster, savedDefault = readCompanionPreset().agentPreset) {
  const saved = String(savedDefault || '').trim()
  if (saved !== '') {
    if (!roster || roster.supported !== true) return saved
    if (Array.isArray(roster.presets) && roster.presets.some((p) => p.id === saved && !p.broken)) return saved
  }
  return resolveFallbackPreset(roster)
}

/** 解析某个 QQ 会话最终生效的模式（per-peer 覆盖 > QQ 默认 > 当前 DSH 版本兜底）。 */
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
