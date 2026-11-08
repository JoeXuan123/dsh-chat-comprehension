/**
 * models.mjs —— 在插件里看 / 改每个模型的「输入类型」（文字 / 图片），写回 DSH 自己的模型配置。
 *
 * 不碰 cordis.patch.yml 文本：走宿主的 settings 服务（和 DSH「设置 → 模型」页同一条路），
 * 它会校验、加锁、原子写、即时生效，失败自动回滚。DSH 判断「这个模型能不能看图」读的就是这份声明，
 * 所以改完以后 DSH 里这个模型的说明（支持的输入）就跟着变。
 *
 * 写到哪里由路由自己决定（llm.listConfigurableProviders() 给出 settingsNs / settingsPath）：
 *   - 有 `models` 列表的路由（pi-ai 自建网关、DeepSeek 自建目录）：models[i].input / inputModalities
 *   - 没有 `models` 列表、只有 `modelOverrides` 的路由（pi-ai 自带目录、DeepSeek 账号）：modelOverrides[id].…
 * 字段名：pi-ai 用 `input`，DeepSeek 系用 `inputModalities`（看路由现有条目 / 配置结构判断）。
 * DeepSeek 系的条目还支持 `description`：顺手写一句「支持图片输入 / 只支持文字」。
 */

const MODALITIES = ['text', 'image']

function cleanInput(list) {
  const set = new Set((Array.isArray(list) ? list : []).filter((m) => MODALITIES.includes(m)))
  set.add('text')
  return MODALITIES.filter((m) => set.has(m))
}

function getPath(root, path) {
  let cur = root
  for (const key of path) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined
    cur = cur[key]
  }
  return cur
}

/** 这个路由的模型字段叫 input（pi-ai）还是 inputModalities（DeepSeek 系）。 */
function fieldFor(profile, ns) {
  const rows = Array.isArray(profile && profile.models) ? profile.models : []
  for (const row of rows) {
    if (row && Object.hasOwn(row, 'inputModalities')) return 'inputModalities'
    if (row && Object.hasOwn(row, 'input')) return 'input'
  }
  const overrides = profile && typeof profile.modelOverrides === 'object' && profile.modelOverrides !== null ? Object.values(profile.modelOverrides) : []
  for (const row of overrides) {
    if (row && Object.hasOwn(row, 'inputModalities')) return 'inputModalities'
    if (row && Object.hasOwn(row, 'input')) return 'input'
  }
  return /deepseek/i.test(String(ns)) ? 'inputModalities' : 'input'
}

/**
 * 算出要写的 settings ops。纯函数，便于测试。
 * @param {{ ns: string, path: string[], profile: object, modelId: string, input?: string[], reset?: boolean, describe?: boolean }} plan
 * @returns {{ ops: Array<{op:'set'|'unset', path:string[], value?:unknown}>, field: string, where: string }}
 */
export function planInputOps({ ns, path, profile, modelId, input, reset = false, describe = true }) {
  const field = fieldFor(profile, ns)
  const value = cleanInput(input)
  const rows = Array.isArray(profile && profile.models) ? profile.models : null
  const deepseek = field === 'inputModalities'
  const note = value.includes('image') ? '支持图片输入（文字 + 图片）' : '只支持文字输入'
  const ops = []
  if (rows) {
    const index = rows.findIndex((row) => row && row.id === modelId)
    if (index < 0) throw Object.assign(new Error(`路由 ${ns} 的 models 里没有 ${modelId}；先在 DSH「设置 → 模型」里把它加进来`), { status: 400 })
    const base = [...path, 'models', String(index)]
    if (reset) {
      ops.push({ op: 'unset', path: [...base, field] })
      if (deepseek && typeof rows[index].description === 'string' && /^(支持图片输入|只支持文字输入)/.test(rows[index].description)) ops.push({ op: 'unset', path: [...base, 'description'] })
    } else {
      ops.push({ op: 'set', path: [...base, field], value })
      // DeepSeek 自建目录的条目有 description：没写过、或者是我们以前写的那句，才替换
      if (deepseek && describe && (rows[index].description === undefined || /^(支持图片输入|只支持文字输入)/.test(String(rows[index].description)))) {
        ops.push({ op: 'set', path: [...base, 'description'], value: note })
      }
    }
    return { ops, field, where: `${ns}:${base.join('.')}.${field}` }
  }
  const overrides = profile && typeof profile.modelOverrides === 'object' && profile.modelOverrides !== null ? profile.modelOverrides : {}
  const base = [...path, 'modelOverrides', modelId]
  if (reset) {
    const current = overrides[modelId]
    const keys = current && typeof current === 'object' ? Object.keys(current) : []
    // 这条 override 只剩输入类型（和我们写的说明）⇒ 整条删掉；还有别的字段 ⇒ 只删输入类型
    if (keys.every((k) => k === field || (k === 'description' && /^(支持图片输入|只支持文字输入)/.test(String(current.description))))) {
      ops.push({ op: 'unset', path: base })
      // 这条 override 本来就是我们建的：删完 modelOverrides 空了，把空壳也清掉，别在设置里留个 `{}`
      if (keys.length > 0 && Object.keys(overrides).length === 1) ops.push({ op: 'unset', path: [...path, 'modelOverrides'] })
    } else ops.push({ op: 'unset', path: [...base, field] })
  } else {
    ops.push({ op: 'set', path: [...base, field], value })
  }
  return { ops, field, where: `${ns}:${base.join('.')}.${field}` }
}

/**
 * 列出所有模型和它们的输入类型（给页面）。
 * @returns {Promise<{ providers: Array<{ id, label, configurable, models: Array<{ id, label, input: string[]|null, declared: boolean }> }> }>}
 */
export async function listModelCapabilities(ctx) {
  const llm = typeof ctx.get === 'function' ? ctx.get('llm') : null
  if (!llm || typeof llm.listProviders !== 'function') return { providers: [] }
  const settings = typeof ctx.get === 'function' ? ctx.get('settings') : null
  const configurable = new Map()
  try {
    for (const entry of (typeof llm.listConfigurableProviders === 'function' ? llm.listConfigurableProviders() : [])) configurable.set(entry.provider, entry)
  } catch { /* 老宿主 */ }
  let docs = []
  try { docs = settings && typeof settings.describe === 'function' ? settings.describe({ redactSecrets: true }) : [] } catch { docs = [] }
  const providers = []
  for (const p of llm.listProviders()) {
    const id = p.id || p.provider || p.name || ''
    if (!id) continue
    let models = []
    try { models = await llm.listModels(id) } catch { models = [] }
    const entry = configurable.get(id)
    const doc = entry ? docs.find((d) => d.ns === entry.settingsNs) : null
    const profile = doc ? getPath(doc.value, entry.settingsPath) : null
    const field = entry ? fieldFor(profile, entry.settingsNs) : 'input'
    const declaredOf = (modelId) => {
      if (!profile || typeof profile !== 'object') return false
      const row = Array.isArray(profile.models) ? profile.models.find((m) => m && m.id === modelId) : (profile.modelOverrides && profile.modelOverrides[modelId])
      return Boolean(row && Array.isArray(row[field]) && row[field].length > 0)
    }
    providers.push({
      id,
      label: p.label || p.displayName || p.name || id,
      configurable: Boolean(entry && profile && typeof profile === 'object'),
      models: (Array.isArray(models) ? models : []).map((m) => ({
        id: m.id || m.model || '',
        label: m.name || m.label || m.id || '',
        input: Array.isArray(m.inputModalities) ? m.inputModalities : null,
        declared: declaredOf(m.id || m.model || ''),
        ...(typeof m.description === 'string' ? { description: m.description } : {}),
      })).filter((m) => m.id !== ''),
    })
  }
  return { providers }
}

/** 改一个模型的输入类型（或恢复默认）。 */
export async function setModelInput(ctx, { provider, model, input, reset = false }) {
  const llm = typeof ctx.get === 'function' ? ctx.get('llm') : null
  const settings = typeof ctx.get === 'function' ? ctx.get('settings') : null
  if (!llm || !settings || typeof settings.mutate !== 'function' || typeof settings.describe !== 'function') {
    throw Object.assign(new Error('这个 DSH 版本没有可写的设置服务；请到 DSH「设置 → 模型」里改'), { status: 501 })
  }
  const entry = (typeof llm.listConfigurableProviders === 'function' ? llm.listConfigurableProviders() : []).find((e) => e.provider === provider)
  if (!entry) throw Object.assign(new Error(`模型服务 ${provider} 不能在插件里改（不是配置出来的路由）`), { status: 400 })
  const doc = settings.describe({ redactSecrets: true }).find((d) => d.ns === entry.settingsNs)
  if (!doc) throw Object.assign(new Error(`找不到 ${entry.settingsNs} 的设置`), { status: 400 })
  const profile = getPath(doc.value, entry.settingsPath) || {}
  const plan = planInputOps({ ns: entry.settingsNs, path: [...entry.settingsPath], profile, modelId: model, input, reset })
  try {
    await settings.mutate(entry.settingsNs, plan.ops, doc.revision)
  } catch (error) {
    // 别处刚改过设置：让页面刷新重来，别把「设置冲突」当成上游 502
    if (error && error.code === 'SETTINGS_CONFLICT') {
      throw Object.assign(new Error('设置刚被别处改过，刷新页面后再试一次'), { status: 409, code: 'settings-conflict' })
    }
    throw error
  }
  // 读回宿主现在认的输入类型，确认真的生效
  let effective = null
  try {
    const info = typeof llm.resolveModelInfo === 'function' ? await llm.resolveModelInfo(provider, model) : null
    effective = info && Array.isArray(info.inputModalities) ? info.inputModalities : null
  } catch { effective = null }
  return { ok: true, where: plan.where, field: plan.field, ops: plan.ops.length, effective }
}
