/**
 * engines.mjs —— 把五个引擎的宿主核心内置进本插件。
 *
 * 关键修正（2026-10-31）：
 *   - 以前用 node_modules/<pkg> 判断“已安装”就跳过；但包在 node_modules 里
 *     ≠ 这个包真的被 profile 的 bundles/rows 加载了。结果是：包在、引擎没跑，
 *     本插件还跳过挂载 ⇒ 页面所有引擎都“没加载”。
 *   - 现在只认 **当前 profile 的 dsh.profile.bundles** 或 `cordis.patch.yml` 里的
 *     引擎行；都没有才从 vendor/ 挂载。repair 强制重挂，并先 dispose 旧挂载。
 *
 * 2026-11-08：挂载时不再一律传 `{}`。dsh-world 的 `scope: qq` / 会话清单 / 镜像路径
 * 只在插件配置里，传空会让它退回默认（= QQ 记忆整个不工作）。这里从旧 profile 的
 * `cordis.patch.yml` 把该引擎那一行 config 读出来合并，并补上 QQ 作用域的默认值。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const VENDORED_ENGINES = [
  { id: 'agent-md', pkg: 'dsh-agent-md', entry: '../vendor/dsh-agent-md/lib/index.js', config: {} },
  { id: 'bili-scroll', pkg: 'dsh-bili-scroll', entry: '../vendor/dsh-bili-scroll/index.js', config: {} },
  { id: 'world', pkg: 'dsh-world', entry: '../vendor/dsh-world/lib/index.js', config: () => worldEngineConfig() },
  { id: 'meme', pkg: 'dsh-meme', entry: '../vendor/dsh-meme/index.js', config: {} },
  { id: 'video-storyboard', pkg: 'dsh-video-storyboard', entry: '../vendor/dsh-video-storyboard/src/index.js', config: {} },
]

function dshHome() {
  const fromEnv = String(process.env.DSH_HOME || '').trim()
  return fromEnv || join(homedir(), '.dsh')
}

export function activeProfileDirs() {
  const explicitDir = String(process.env.DSH_PROFILE_DIR || '').trim()
  if (explicitDir) return [explicitDir]
  const explicitName = String(process.env.DSH_PROFILE || '').trim()
  if (explicitName) return [join(dshHome(), 'profiles', explicitName)]
  const profiles = join(dshHome(), 'profiles')
  if (!existsSync(profiles)) return []
  try {
    return readdirSync(profiles, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !/(?:\.bak|\.old|\.backup|\.tmp|-bak)$/i.test(e.name))
      .map((e) => join(profiles, e.name))
  } catch { return [] }
}

function readText(file) {
  try { return readFileSync(file, 'utf8') } catch { return '' }
}

/** 去掉 YAML 行尾注释：引号里的 # 不算注释。 */
function stripYamlComment(text) {
  let quote = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote !== '') {
      if (ch === '\\' && quote === '"') { i++; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '#' && (i === 0 || /\s/.test(text[i - 1]))) return text.slice(0, i)
  }
  return text
}

/** YAML 标量：引号字符串 / 布尔 / null / 数字 / 行内数组；其它原样当字符串。 */
function parseScalar(raw) {
  const value = String(raw).trim()
  if (value === '') return ''
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) return value.slice(1, -1).replace(/''/g, "'")
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try { return JSON.parse(value) } catch { return value.slice(1, -1) }
  }
  if (/^(true|false)$/i.test(value)) return value.toLowerCase() === 'true'
  if (/^(null|~)$/i.test(value)) return null
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value)
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim()
    if (inner === '') return []
    return inner.split(',').map((part) => parseScalar(part))
  }
  return value
}

/**
 * 读一段 `config:` 下面的标量键（只认第一层；更深的对象/多行文本跳过）。
 * 导出是为了能从 profile 补丁里把旧引擎配置迁移到内置挂载。
 */
export function parseConfigLines(lines, start, rowIndent) {
  const out = {}
  let childIndent = -1
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    const indent = (line.match(/^ */) || [''])[0].length
    if (indent <= rowIndent) break
    if (/^\s*- /.test(line)) {
      if (childIndent >= 0 && indent <= childIndent) break
      continue
    }
    const match = line.match(/^( *)([A-Za-z0-9_$.-]+):(?:[ \t]*(.*))?$/)
    if (!match) continue
    const keyIndent = match[1].length
    if (childIndent < 0) childIndent = keyIndent
    if (keyIndent < childIndent) break
    if (keyIndent > childIndent) continue
    const raw = stripYamlComment(match[3] || '').trim()
    // 嵌套对象 / 多行文本（>- | 等）不迁移：宁可少给一项，也别把 YAML 记号塞进配置
    if (raw === '' || /^[>|]/.test(raw) || raw.startsWith('&') || raw.startsWith('*')) { out[match[2]] = undefined; continue }
    out[match[2]] = parseScalar(raw)
  }
  return out
}

/**
 * 从 profile 的 `cordis.patch.yml` 里找 `name: <pkg>` 那一行，读出它的 `config:`。
 * 引擎改成本插件内置挂载以后，用户以前写在 profile 里的引擎配置不会自动跟过来；
 * 这里把它读出来继续用（多个 profile 时，后读到的覆盖先读到的）。
 */
export function readProfileEngineConfig(pkg, dirs = activeProfileDirs()) {
  const out = {}
  const escaped = String(pkg).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const nameRe = new RegExp('^\\s*name:\\s*[\'"]?' + escaped + '[\'"]?\\s*(#.*)?$')
  for (const dir of dirs) {
    const text = readText(join(dir, 'cordis.patch.yml'))
    if (!text) continue
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      if (!nameRe.test(lines[i])) continue
      const rowIndent = (lines[i].match(/^ */) || [''])[0].length
      for (let j = i + 1; j < lines.length; j++) {
        const line = lines[j]
        if (line.trim() === '' || /^\s*#/.test(line)) continue
        const indent = (line.match(/^ */) || [''])[0].length
        if (indent < rowIndent) break
        if (indent !== rowIndent) continue
        if (/^\s*- /.test(line)) break
        const match = line.match(/^ *config:(?:[ \t]*(.*))?$/)
        if (!match) continue
        const inline = stripYamlComment(match[1] || '').trim()
        if (inline !== '') break
        Object.assign(out, parseConfigLines(lines, j + 1, rowIndent))
        break
      }
    }
  }
  return out
}

/**
 * 内置挂载 dsh-world 时用的配置：QQ 作用域 + 本机的记忆清单 / 镜像路径，
 * 再叠加用户旧 profile 里配过的项（名字、life、路径…）。
 */
const WORLD_CONFIG_KEYS = new Set([
  'worldId', 'agentPreset', 'timeZone', 'scope', 'qqSessionsFile', 'qqMirrorFile',
  'companionName', 'partnerName', 'archiveScope', 'life', 'diaryDir', 'fallbackWakeTime',
  'selfFile', 'worldPromptFile', 'alarmTemplateFile', 'personaFile', 'outlets', 'bridge',
  'wechat', 'wechatAdapter', 'toast', 'allowedHosts', 'qqBridgeDir', 'qqBridgePort',
  'qqBridgeNode', 'qqBridgeAutoStart', 'qqBridgeBindHomeSession',
])

export function worldEngineConfig(home = dshHome()) {
  const agents = join(home, 'agents')
  const config = {
    scope: 'qq',
    qqSessionsFile: join(agents, 'qq-memory.json'),
    qqMirrorFile: join(agents, 'qq-memory.md'),
  }
  let saved = {}
  try { saved = readProfileEngineConfig('dsh-world') } catch { saved = {} }
  for (const [key, value] of Object.entries(saved)) {
    if (!WORLD_CONFIG_KEYS.has(key)) continue
    if (value === undefined || value === null) continue
    if (typeof value === 'string' && value.trim() === '') continue
    config[key] = value
  }
  return config
}

/** 这个引擎是否真的被当前 profile 的 bundles 或 patch 行加载。 */
export function engineInstalled(pkg) {
  for (const dir of activeProfileDirs()) {
    try {
      const pkgJson = JSON.parse(readText(join(dir, 'package.json')) || '{}')
      const bundles = pkgJson?.dsh?.profile?.bundles || []
      if (Array.isArray(bundles) && bundles.includes(pkg)) return true
    } catch { /* 没 package.json 就下一个 */ }
    // 只认 cordis.patch.yml 里真正的行（name: <包名>），不认 HMR 路径/注释里出现的包名。
    // 之前用 includes(pkg) 会把 HMR root 的路径也当成“已安装”，导致明明没装也跳过。
    const patch = readText(join(dir, 'cordis.patch.yml'))
    if (patch) {
      const esc = pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const row = new RegExp('^[ \\t]*(?:-[ \\t]+)?name:[ \\t]*[\'"]?' + esc + '[\'"]?[ \\t]*(?:#.*)?\\r?$', 'm')
      if (row.test(patch)) return true
    }
  }
  return false
}

const TOOL_NAMES = {
  'bili-scroll': ['bili_status'],
  meme: ['send_meme'],
  'video-storyboard': ['video_storyboard'],
}
const ROUTE_PATHS = {
  'agent-md': '/api/agent-md/state',
  world: '/dsh-world/console/snapshot',
}

function selfBaseUrl(ctx) {
  const explicit = String(process.env.COMPANION_SELF_URL || '').trim()
  if (explicit) return explicit.replace(/\/+$/, '')
  try {
    const ws = ctx && (typeof ctx.get === 'function' ? ctx.get('webServer') : ctx.webServer)
    const origin = ws && typeof ws.getOrigin === 'function' ? String(ws.getOrigin() || '').trim() : ''
    if (origin) return origin.replace(/\/+$/, '')
  } catch { /* ignore */ }
  return 'http://127.0.0.1:' + (process.env.PORT || 3080)
}

/**
 * 这个引擎是不是作为 profile 的独立行被加载了（老用户的「单独安装」）。
 *
 * 为什么不能只靠 HTTP 探测：新版 DSH 给所有请求都加了登录校验，未登录时任何路径都可能回
 * 401/403；把 401 当成「已加载」会让全新环境里本来该从 vendor 挂载的引擎被跳过。
 */
export function loadedFromProfile(ctx, pkg) {
  try {
    const loader = ctx && typeof ctx.get === 'function' ? ctx.get('loader') : null
    const entries = loader && typeof loader.entries === 'function' ? loader.entries() : []
    for (const entry of Array.isArray(entries) ? entries : []) {
      const name = entry && entry.options && entry.options.name
      if (typeof name !== 'string') continue
      if (name !== pkg && !name.startsWith(pkg + '/')) continue
      if (entry.disabled === true) continue
      const fiber = entry.fiber
      if (fiber === null || fiber === undefined) continue
      // Cordis fiber.state：2 = active；老版本没有 state 时退回 runtime 是否就绪
      if (typeof fiber.state === 'number') {
        if (fiber.state !== 2) continue
      } else if (fiber.runtime === null || fiber.runtime === undefined) continue
      return true
    }
  } catch { /* 老宿主没有 loader 服务 */ }
  return false
}

/** 真正有没有跑起来：先看本插件挂载表与 profile 行，再看 tools 注册，最后用 HTTP 路由的 JSON 应答兜底。 */
export async function engineLoaded(ctx, engine) {
  const prev = mounted.get(engine.id)
  if (prev && (typeof prev.state !== 'number' || prev.state === 2)) return true
  if (loadedFromProfile(ctx, engine.pkg)) return true
  const tools = ctx.get('tools')
  const names = TOOL_NAMES[engine.id]
  if (names && tools && typeof tools.list === 'function') {
    try {
      const list = tools.list()
      const ids = new Set((Array.isArray(list) ? list : []).map((t) => (typeof t === 'string' ? t : t && t.name)).filter(Boolean))
      if (names.some((n) => ids.has(n))) return true
    } catch { /* 工具列表读不到就退回 HTTP */ }
  }
  const route = ROUTE_PATHS[engine.id]
  if (route) {
    try {
      const r = await fetch(selfBaseUrl(ctx) + route, { signal: AbortSignal.timeout(3000) })
      // 只认「真的返回了 JSON」：401/403（宿主登录校验）和 SPA 的 HTML 兜底都不能算已加载。
      if (r.status !== 200) return false
      if (!/json/i.test(String(r.headers.get('content-type') || ''))) return false
      const body = await r.json()
      return Boolean(body && typeof body === 'object')
    } catch { return false }
  }
  return false
}

const mounted = new Map()

function isCtxInactive(ctx) {
  try {
    const fiber = ctx && ctx.fiber
    if (fiber && (fiber.uid === null || (typeof fiber.state === 'number' && fiber.state >= 3))) return true
    const rootFiber = ctx && ctx.root && ctx.root.fiber
    if (rootFiber && (rootFiber.uid === null || (typeof rootFiber.state === 'number' && rootFiber.state >= 3))) return true
  } catch { /* ignore */ }
  return false
}

/**
 * 挂载未由 profile 加载的引擎。返回每项状态，供页面/体检显示。
 * 必须在 webServer/tools 等服务可用之后调用。
 */
export async function mountVendoredEngines(ctx, { force = false } = {}) {
  if (isCtxInactive(ctx)) return []
  const results = []
  for (const engine of VENDORED_ENGINES) {
    if (isCtxInactive(ctx)) break
    const loaded = await engineLoaded(ctx, engine)
    if (!force && loaded) {
      results.push({ id: engine.id, pkg: engine.pkg, installed: true, mounted: false, reason: 'already-loaded' })
      continue
    }
    try {
      const mod = await import(new URL(engine.entry, import.meta.url))
      if (isCtxInactive(ctx)) break
      if (typeof ctx.plugin !== 'function') throw new Error('当前宿主没有 ctx.plugin')
      const config = typeof engine.config === 'function' ? engine.config() : engine.config
      const fiber = ctx.plugin(mod, config)
      mounted.set(engine.id, fiber)
      if (engine.id === 'world') console.log('[companion] dsh-world 以 QQ 作用域挂载：清单 ' + config.qqSessionsFile + ' / 镜像 ' + config.qqMirrorFile)
      results.push({ id: engine.id, pkg: engine.pkg, installed: false, mounted: true })
      console.log(`[companion] 已内置挂载引擎 ${engine.pkg}`)
    } catch (error) {
      if (isCtxInactive(ctx)) break
      results.push({ id: engine.id, pkg: engine.pkg, installed: false, mounted: false, error: String((error && error.message) || error) })
      console.warn(`[companion] 内置引擎 ${engine.pkg} 挂载失败：${String((error && error.message) || error)}`)
    }
  }
  return results
}

/** 一键修复：先卸掉上次 vendor 挂载，再强制全部重挂（不动 profile 里已单独加载的引擎）。 */
export async function repairVendoredEngines(ctx) {
  for (const fiber of mounted.values()) {
    try { await fiber?.dispose?.() } catch { /* 旧挂载清理失败不影响重挂 */ }
  }
  mounted.clear()
  return mountVendoredEngines(ctx, { force: false })
}
