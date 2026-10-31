/**
 * engines.mjs —— 把五个引擎的宿主核心内置进本插件。
 *
 * 关键修正（2026-10-31）：
 *   - 以前用 node_modules/<pkg> 判断“已安装”就跳过；但包在 node_modules 里
 *     ≠ 这个包真的被 profile 的 bundles/rows 加载了。结果是：包在、引擎没跑，
 *     本插件还跳过挂载 ⇒ 页面所有引擎都“没加载”。
 *   - 现在只认 **当前 profile 的 dsh.profile.bundles** 或 `cordis.patch.yml` 里的
 *     引擎行；都没有才从 vendor/ 挂载。repair 强制重挂，并先 dispose 旧挂载。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const VENDORED_ENGINES = [
  { id: 'agent-md', pkg: 'dsh-agent-md', entry: '../vendor/dsh-agent-md/lib/index.js', config: {} },
  { id: 'bili-scroll', pkg: 'dsh-bili-scroll', entry: '../vendor/dsh-bili-scroll/index.js', config: {} },
  { id: 'world', pkg: 'dsh-world', entry: '../vendor/dsh-world/lib/index.js', config: {} },
  { id: 'meme', pkg: 'dsh-meme', entry: '../vendor/dsh-meme/index.js', config: {} },
  { id: 'video-storyboard', pkg: 'dsh-video-storyboard', entry: '../vendor/dsh-video-storyboard/src/index.js', config: {} },
]

function dshHome() {
  const fromEnv = String(process.env.DSH_HOME || '').trim()
  return fromEnv || join(homedir(), '.dsh')
}

function activeProfileDirs() {
  const explicitDir = String(process.env.DSH_PROFILE_DIR || '').trim()
  if (explicitDir) return [explicitDir]
  const explicitName = String(process.env.DSH_PROFILE || '').trim()
  if (explicitName) return [join(dshHome(), 'profiles', explicitName)]
  const profiles = join(dshHome(), 'profiles')
  if (!existsSync(profiles)) return []
  try { return readdirSync(profiles).map((name) => join(profiles, name)) } catch { return [] }
}

function readText(file) {
  try { return readFileSync(file, 'utf8') } catch { return '' }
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
      const row = new RegExp('(^|\n)[ \\t]*name:[ \\t]*[\'"]?' + esc + '[\'"]?[ \\t]*(#.*)?$')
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

function selfBaseUrl() {
  const explicit = String(process.env.COMPANION_SELF_URL || '').trim()
  if (explicit) return explicit.replace(/\/+$/, '')
  return 'http://127.0.0.1:' + (process.env.PORT || 3080)
}

/** 真正有没有跑起来：优先看 tools 注册，再看引擎自己的 HTTP 路由。 */
async function engineLoaded(ctx, engine) {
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
      const r = await fetch(selfBaseUrl() + route, { signal: AbortSignal.timeout(3000) })
      // 401/403 也说明引擎路由在；404 才是没加载
      return r.status !== 404
    } catch { return false }
  }
  return false
}

const mounted = new Map()

/**
 * 挂载未由 profile 加载的引擎。返回每项状态，供页面/体检显示。
 * 必须在 webServer/tools 等服务可用之后调用。
 */
export async function mountVendoredEngines(ctx, { force = false } = {}) {
  const results = []
  for (const engine of VENDORED_ENGINES) {
    const loaded = await engineLoaded(ctx, engine)
    if (!force && loaded) {
      results.push({ id: engine.id, pkg: engine.pkg, installed: true, mounted: false, reason: 'already-loaded' })
      continue
    }
    try {
      const mod = await import(new URL(engine.entry, import.meta.url))
      if (typeof ctx.plugin !== 'function') throw new Error('当前宿主没有 ctx.plugin')
      const fiber = ctx.plugin(mod, engine.config)
      mounted.set(engine.id, fiber)
      results.push({ id: engine.id, pkg: engine.pkg, installed: false, mounted: true })
      console.log(`[companion] 已内置挂载引擎 ${engine.pkg}`)
    } catch (error) {
      results.push({ id: engine.id, pkg: engine.pkg, installed: false, mounted: false, error: String((error && error.message) || error) })
      console.warn(`[companion] 内置引擎 ${engine.pkg} 挂载失败：${String((error && error.message) || error)}`)
    }
  }
  return results
}

/** 一键修复：先卸掉上次 vendor 挂载，再强制全部重挂（不动 profile 里已单独加载的引擎）。 */
export async function repairVendoredEngines(ctx) {
  for (const fiber of mounted.values()) {
    try { fiber?.dispose?.() } catch { /* 旧挂载清理失败不影响重挂 */ }
  }
  mounted.clear()
  return mountVendoredEngines(ctx, { force: false })
}
