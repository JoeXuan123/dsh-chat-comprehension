/**
 * provider-overlay.mjs —— 把宿主当前 profile 里的模型提供方配置（llm-pi-ai / llm-deepseek /
 * llm-deepseek-account）按需投影进 bili-duty / headless 的 `--patch` overlay。
 *
 * 背景：
 *   dsh-base 已经内置挂载了 `llm-pi-ai`、`llm-deepseek`、`llm-deepseek-account` 和 `credentials`，
 *   但各 profile 的 `cordis.patch.yml` 是独立的。用户在 web profile「设置 → 模型」里新增的
 *   自定义提供方（如 packyapi、第三方中转、OpenAI/Anthropic 路由）只写在 web profile 的设置里，
 *   `bili-duty` 启动时 `llm-pi-ai` 处于空表休眠态，结果 `--patch` 指定 `agent-default-model`
 *   后直接报 `NO_ADAPTER: no adapter registered for provider "<id>"`。
 *
 * 安全原则：
 *   - 只搬运路由结构（api / baseURL / apiKeyEnv / models / compat 等），不把凭据明文写进 overlay；
 *     实际 API Key 由 bili-duty 已启用的 `credentials` 服务从共享的 `$DSH_HOME/.credentials.yaml`
 *     或环境变量按 `apiKeyEnv` 实时解析。
 *   - 零外部依赖：自带严格 YAML 序列化器，所有字符串按 JSON 双引号转义，绝不会拼坏 YAML。
 */

const BUILTIN_PROVIDERS = new Map([
  ['deepseek-account', 'llm-deepseek-account'],
  ['deepseek-official', 'llm-deepseek'],
])

const PLAIN_KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function nonEmptyObject(v) {
  return isPlainObject(v) && Object.keys(v).length > 0 ? v : null
}

function getPath(root, path) {
  let cur = root
  for (const key of path) {
    if (!isPlainObject(cur)) return undefined
    cur = cur[key]
  }
  return cur
}

/** 深拷贝成纯 JSON 形态（剔除 undefined / 函数 / 不可序列化值）。 */
function toPlainJson(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (Array.isArray(value)) {
    const out = []
    for (const item of value) {
      const clean = toPlainJson(item)
      if (clean !== undefined) out.push(clean)
    }
    return out
  }
  if (isPlainObject(value)) {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      const clean = toPlainJson(v)
      if (clean !== undefined) out[k] = clean
    }
    return out
  }
  return undefined
}

/**
 * 清理单个 llm-pi-ai profile：
 *   - 去掉来自 `@deepseek-ai/dsh-llm-pi-ai/provider` 独立行的 `provider` 键（`llm-pi-ai` 字典格式禁止携带）；
 *   - 去掉从 `doc.value` 回退读取时 schemastery 物化出的空壳 `{}` / `[]`，避免误触 catalog 校验。
 */
export function sanitizePiAiProfile(raw, { fromEffectiveValue = false } = {}) {
  const plain = toPlainJson(raw)
  if (!isPlainObject(plain)) return null
  delete plain.provider
  if (fromEffectiveValue) {
    if (Array.isArray(plain.models) && plain.models.length === 0) delete plain.models
    if (isPlainObject(plain.modelOverrides) && Object.keys(plain.modelOverrides).length === 0) delete plain.modelOverrides
    if (isPlainObject(plain.headers) && Object.keys(plain.headers).length === 0) delete plain.headers
    if (isPlainObject(plain.compat) && Object.keys(plain.compat).length === 0) delete plain.compat
    if (Array.isArray(plain.models)) {
      plain.models = plain.models.map((m) => {
        if (!isPlainObject(m)) return m
        const next = { ...m }
        if (Array.isArray(next.input) && next.input.length === 0) delete next.input
        if (isPlainObject(next.compat) && Object.keys(next.compat).length === 0) delete next.compat
        if (isPlainObject(next.reasoningEfforts) && Object.keys(next.reasoningEfforts).length === 0) delete next.reasoningEfforts
        return next
      })
    }
    if (isPlainObject(plain.modelOverrides)) {
      const cleaned = {}
      for (const [id, m] of Object.entries(plain.modelOverrides)) {
        if (!isPlainObject(m)) continue
        const next = { ...m }
        delete next.id
        if (Array.isArray(next.input) && next.input.length === 0) delete next.input
        if (isPlainObject(next.compat) && Object.keys(next.compat).length === 0) delete next.compat
        if (isPlainObject(next.reasoningEfforts) && Object.keys(next.reasoningEfforts).length === 0) delete next.reasoningEfforts
        cleaned[id] = next
      }
      if (Object.keys(cleaned).length > 0) plain.modelOverrides = cleaned
      else delete plain.modelOverrides
    }
  }
  return plain
}

function firstModelIdOf(profile) {
  if (!isPlainObject(profile)) return ''
  if (Array.isArray(profile.models)) {
    for (const m of profile.models) {
      if (isPlainObject(m) && typeof m.id === 'string' && m.id.trim() !== '') return m.id.trim()
    }
  }
  return ''
}

function readSettingsDocs(ctx) {
  try {
    const settings = (typeof ctx?.get === 'function' ? ctx.get('settings') : null) || ctx?.settings
    if (!settings || typeof settings.describe !== 'function') return []
    try {
      const docs = settings.describe({ redactSecrets: false })
      if (Array.isArray(docs)) return docs
    } catch { /* 老宿主不认参数对象，退回无参调用 */ }
    const docs = settings.describe()
    return Array.isArray(docs) ? docs : []
  } catch {
    return []
  }
}

function readConfigRows(ctx) {
  try {
    const editor = typeof ctx?.get === 'function' ? ctx.get('configEditor') : null
    const rows = editor && typeof editor.configuration === 'function' ? editor.configuration() : []
    return Array.isArray(rows) ? rows : []
  } catch {
    return []
  }
}

function readLoaderEntries(ctx) {
  try {
    const loader = typeof ctx?.get === 'function' ? ctx.get('loader') : null
    const entries = loader && typeof loader.entries === 'function' ? loader.entries() : []
    return Array.isArray(entries) ? entries : []
  } catch {
    return []
  }
}

function looksLikePiAiRow(doc) {
  if (!doc) return false
  const val = isPlainObject(doc.user) && Object.keys(doc.user).length > 0 ? doc.user : doc.value
  if (!isPlainObject(val)) return false
  return ('api' in val) || ('baseURL' in val) || ('apiKeyEnv' in val) || ('streamIdleTimeoutMs' in val) || ('defaultContextWindow' in val)
}

/**
 * 从当前宿主上下文解析 `providerId` 在 `bili-duty` 中所需的 `--patch` 补丁条目。
 *
 * @param {object} ctx Cordis 上下文
 * @param {string} providerId 提供方 id（例如 `packyapi`、`deepseek-account`、`openai`）
 * @returns {{ supported: boolean, source: string, patches: Array<{ id: string, config: object }>, defaultModel: string }}
 */
export function resolveProviderOverlay(ctx, providerId) {
  const pid = String(providerId || '').trim()
  if (pid === '') return { supported: false, source: 'empty', patches: [], defaultModel: '' }

  const docs = readSettingsDocs(ctx)
  const docByNs = new Map(docs.filter((d) => d && typeof d.ns === 'string').map((d) => [d.ns, d]))
  const configRows = readConfigRows(ctx)
  const configRowById = new Map(
    configRows
      .filter((r) => r && r.entry && r.entry.options && typeof r.entry.options.id === 'string')
      .map((r) => [r.entry.options.id, r]),
  )
  const loaderEntries = readLoaderEntries(ctx)

  const readSectionOverride = (ns) => {
    const doc = docByNs.get(ns)
    const fromUser = nonEmptyObject(doc && doc.user)
    if (fromUser) return toPlainJson(fromUser)
    const row = configRowById.get(ns)
    const fromRow = nonEmptyObject(row && row.override)
    if (fromRow) return toPlainJson(fromRow)
    return null
  }

  // ① 内置 DeepSeek 路由：bili-duty 已挂载对应适配器；如有用户自定义覆盖（如自建 baseURL/models），一并带过去
  if (BUILTIN_PROVIDERS.has(pid)) {
    const ns = BUILTIN_PROVIDERS.get(pid)
    const override = readSectionOverride(ns)
    const patches = override && Object.keys(override).length > 0 ? [{ id: ns, config: override }] : []
    return { supported: true, source: 'builtin:' + ns, patches, defaultModel: '' }
  }

  const emitPiAi = (profileRaw, fromEffectiveValue, source) => {
    const profile = sanitizePiAiProfile(profileRaw, { fromEffectiveValue })
    if (!profile) return null
    return {
      supported: true,
      source,
      patches: [{ id: 'llm-pi-ai', config: { providers: { [pid]: profile } } }],
      defaultModel: firstModelIdOf(profile),
    }
  }

  // ② 优先问宿主 `llm.listConfigurableProviders()`，拿到精确的 settingsNs / settingsPath
  let entry = null
  try {
    const llm = typeof ctx?.get === 'function' ? ctx.get('llm') : null
    const list = llm && typeof llm.listConfigurableProviders === 'function' ? llm.listConfigurableProviders() : []
    if (Array.isArray(list)) entry = list.find((e) => e && e.provider === pid) || null
  } catch { entry = null }

  if (entry && typeof entry.settingsNs === 'string' && entry.settingsNs !== '') {
    const ns = entry.settingsNs
    const path = Array.isArray(entry.settingsPath) ? entry.settingsPath : []
    const doc = docByNs.get(ns)
    const row = configRowById.get(ns)

    if (ns === 'llm-deepseek' || ns === 'llm-deepseek-account') {
      const override = readSectionOverride(ns) || toPlainJson(nonEmptyObject(doc && doc.value))
      const patches = override && Object.keys(override).length > 0 ? [{ id: ns, config: override }] : []
      return { supported: true, source: ns, patches, defaultModel: '' }
    }

    if (ns === 'llm-pi-ai') {
      const pUser = getPath(doc && doc.user, path) ?? getPath(row && row.override, path)
      if (isPlainObject(pUser)) {
        const res = emitPiAi(pUser, false, 'llm-pi-ai')
        if (res) return res
      }
      const pVal = getPath(doc && doc.value, path) ?? getPath(row && row.entry && row.entry.options && row.entry.options.config, path)
      if (isPlainObject(pVal)) {
        const res = emitPiAi(pVal, true, 'llm-pi-ai')
        if (res) return res
      }
    }

    // 独立 `@deepseek-ai/dsh-llm-pi-ai/provider` 条目行（settingsPath = []，id != 'llm-pi-ai'）
    const entryPkg = row && row.entry && row.entry.options && row.entry.options.name
    const isPiAiRow = entryPkg === '@deepseek-ai/dsh-llm-pi-ai/provider'
      || loaderEntries.some((e) => e && e.options && e.options.id === ns && e.options.name === '@deepseek-ai/dsh-llm-pi-ai/provider')
      || (path.length === 0 && looksLikePiAiRow(doc))
    if (isPiAiRow) {
      const pUser = nonEmptyObject(doc && doc.user) || nonEmptyObject(row && row.override)
      if (pUser) {
        const res = emitPiAi(pUser, false, 'llm-pi-ai/provider')
        if (res) return res
      }
      const pVal = nonEmptyObject(doc && doc.value) || nonEmptyObject(row && row.entry && row.entry.options && row.entry.options.config)
      if (pVal) {
        const res = emitPiAi(pVal, true, 'llm-pi-ai/provider')
        if (res) return res
      }
    }
  }

  // ③ 兜底：不依赖 listConfigurableProviders，直接扫描 settings / configEditor / loader 里的 llm-pi-ai 条目
  const piDoc = docByNs.get('llm-pi-ai')
  const piRow = configRowById.get('llm-pi-ai')
  const directUser = (piDoc && piDoc.user && piDoc.user.providers && piDoc.user.providers[pid])
    ?? (piRow && piRow.override && piRow.override.providers && piRow.override.providers[pid])
  if (isPlainObject(directUser)) {
    const res = emitPiAi(directUser, false, 'llm-pi-ai')
    if (res) return res
  }
  const directVal = (piDoc && piDoc.value && piDoc.value.providers && piDoc.value.providers[pid])
    ?? (piRow && piRow.entry && piRow.entry.options && piRow.entry.options.config && piRow.entry.options.config.providers && piRow.entry.options.config.providers[pid])
  if (isPlainObject(directVal)) {
    const res = emitPiAi(directVal, true, 'llm-pi-ai')
    if (res) return res
  }
  for (const r of configRows) {
    const opts = r && r.entry && r.entry.options
    if (!opts || opts.name !== '@deepseek-ai/dsh-llm-pi-ai/provider') continue
    if (opts.config && opts.config.provider === pid) {
      const res = emitPiAi(nonEmptyObject(r.override) || opts.config, !nonEmptyObject(r.override), 'llm-pi-ai/provider')
      if (res) return res
    }
  }
  for (const e of loaderEntries) {
    const opts = e && e.options
    if (!opts || !opts.config) continue
    if (opts.id === 'llm-pi-ai' && isPlainObject(opts.config.providers) && isPlainObject(opts.config.providers[pid])) {
      const res = emitPiAi(opts.config.providers[pid], false, 'llm-pi-ai')
      if (res) return res
    }
    if (opts.name === '@deepseek-ai/dsh-llm-pi-ai/provider' && opts.config.provider === pid) {
      const res = emitPiAi(opts.config, false, 'llm-pi-ai/provider')
      if (res) return res
    }
  }

  return { supported: false, source: 'unsupported', patches: [], defaultModel: '' }
}

/** 把单个键格式化成合法 YAML 键。 */
function formatYamlKey(key) {
  const k = String(key)
  return PLAIN_KEY_RE.test(k) && !/^(true|false|null|yes|no|on|off|~)$/i.test(k) ? k : JSON.stringify(k)
}

/**
 * 零依赖 YAML 块序列化器：
 *   - 字符串一律用 JSON 双引号输出（合法 YAML 1.2 子集），免疫冒号 / 井号 / 换行 / 引号注入；
 *   - 嵌套对象与数组输出标准缩进块格式，便于人工排错。
 */
export function serializeYamlValue(value, indent = 0) {
  const pad = ' '.repeat(indent)
  if (value === null) return 'null'
  if (typeof value === 'boolean' || typeof value === 'number') return String(value)
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    return value.map((item) => {
      if (item === null || typeof item !== 'object') {
        return `${pad}- ${serializeYamlValue(item, indent + 2)}`
      }
      if (Array.isArray(item)) {
        if (item.length === 0) return `${pad}- []`
        return `${pad}-\n${serializeYamlValue(item, indent + 2)}`
      }
      const entries = Object.entries(item)
      if (entries.length === 0) return `${pad}- {}`
      const lines = []
      entries.forEach(([k, v], idx) => {
        const prefix = idx === 0 ? `${pad}- ` : `${pad}  `
        const keyStr = formatYamlKey(k)
        if (v !== null && typeof v === 'object' && ((Array.isArray(v) && v.length > 0) || (!Array.isArray(v) && Object.keys(v).length > 0))) {
          lines.push(`${prefix}${keyStr}:`)
          lines.push(serializeYamlValue(v, indent + 4))
        } else {
          lines.push(`${prefix}${keyStr}: ${serializeYamlValue(v, indent + 4)}`)
        }
      })
      return lines.join('\n')
    }).join('\n')
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value)
    if (entries.length === 0) return '{}'
    const lines = []
    for (const [k, v] of entries) {
      const keyStr = formatYamlKey(k)
      if (v !== null && typeof v === 'object' && ((Array.isArray(v) && v.length > 0) || (!Array.isArray(v) && Object.keys(v).length > 0))) {
        lines.push(`${pad}${keyStr}:`)
        lines.push(serializeYamlValue(v, indent + 2))
      } else {
        lines.push(`${pad}${keyStr}: ${serializeYamlValue(v, indent + 2)}`)
      }
    }
    return lines.join('\n')
  }
  return JSON.stringify(String(value))
}

/** 把若干 `{ id, config }` patch 条目渲染为 cordis.patch.yml 片段（数组行列表）。 */
export function renderPatchEntries(patches) {
  const lines = []
  for (const p of Array.isArray(patches) ? patches : []) {
    if (!p || !p.id || !isPlainObject(p.config) || Object.keys(p.config).length === 0) continue
    lines.push('- id: ' + formatYamlKey(p.id))
    lines.push('  config:')
    lines.push(serializeYamlValue(p.config, 4))
    lines.push('')
  }
  return lines
}
