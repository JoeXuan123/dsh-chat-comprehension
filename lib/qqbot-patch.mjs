/**
 * qqbot-patch.mjs —— 自动识别已安装的 @tencent-connect/dsh-qqbot，并打上 companion 补丁。
 *
 * 为什么需要它（2026-10-30）：补丁以前是手工改 profile 里的 node_modules；
 * QQ 网关一重装/升级，补丁就被覆盖，companionQq / 语音回复 / 表情包发送就悄悄失效。
 * 现在补丁数据随插件包走（qqbot-0.5.3-patches.json），插件加载时自动检测并打上；
 * 需要重启一次 DSH 才会加载到打过补丁的 qqbot 模块。
 *
 * 补丁分两组：
 *   v1 —— companionQq 服务、语音回复包装、关流式（bootstrap.js），按标记整体判断；
 *   v2 —— 语音按 SILK 发、QQ 小程序卡片补链接（bootstrap.js + middleware-setup.js），逐条幂等：
 *         文件里已有 new 就跳过，有 old 就替换，两样都没有才报错。
 * 每个文件第一次改动前留一份 `.companion-orig`；改完跑一次 `node --check`，不过就整份还原。
 */
import { copyFileSync, existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const PATCH_FILE = new URL('./qqbot-0.5.3-patches.json', import.meta.url)
export const PATCH_VERSION = 10
const DEFAULT_MIN_VERSION = '0.5.3'
const BACKUP_PROFILE_RE = /(?:\.bak|\.old|\.backup|\.tmp|-bak)$/i
let manifest = null
function loadManifest() {
  if (!manifest) manifest = JSON.parse(readFileSync(PATCH_FILE, 'utf8'))
  return manifest
}

/** 解析 X.Y.Z[-prerelease]；无法解析返回 null。 */
function parseSemver(raw) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(raw || '').trim())
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] || '' }
}

/** 比较两个 semver 字符串（<0 / 0 / >0）；任一无法解析返回 null。 */
export function compareSemver(a, b) {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return null
  if (pa.major !== pb.major) return pa.major - pb.major
  if (pa.minor !== pb.minor) return pa.minor - pb.minor
  if (pa.patch !== pb.patch) return pa.patch - pb.patch
  if (pa.pre === pb.pre) return 0
  if (!pa.pre) return 1
  if (!pb.pre) return -1
  return pa.pre.localeCompare(pb.pre)
}

/** 版本号是否 >= floor（支持 0.5.6 / 0.5.9 / 0.6.0-rc.1 等）。 */
export function isVersionAtLeast(version, floor) {
  const cmp = compareSemver(version, floor)
  return cmp !== null && cmp >= 0
}

/** 找所有非备份 profile 里安装的 QQ 网关（去重真实路径）。 */
export function findQqbotPackages({ home, activeProfileDir } = {}) {
  const baseHome = String(home || process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh')
  const profiles = join(baseHome, 'profiles')
  const out = []
  const seen = new Set()
  const addDir = (profile, profileDir) => {
    const dir = join(profileDir, 'node_modules', '@tencent-connect', 'dsh-qqbot')
    if (!existsSync(join(dir, 'package.json'))) return
    let real = dir
    try { real = realpathSync(dir) } catch { /* 不是软链就用原路径 */ }
    if (seen.has(real)) return
    seen.add(real)
    out.push({ profile, profileDir, dir: real })
  }
  if (activeProfileDir && existsSync(activeProfileDir)) {
    const activeName = String(activeProfileDir).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'active'
    addDir(activeName, activeProfileDir)
  }
  if (!existsSync(profiles)) return out
  for (const entry of readdirSync(profiles, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const name = entry.name
    if (name.startsWith('.') || BACKUP_PROFILE_RE.test(name)) continue
    addDir(name, join(profiles, name))
  }
  return out
}

/** 对一份文件内容跑一组步骤；返回 { text, changed, error }。 */
export function applySteps(code, entry) {
  let next = code
  const v1Done = Array.isArray(entry.v1Markers) && entry.v1Markers.length > 0 && entry.v1Markers.every((m) => code.includes(m))
  for (const step of entry.steps) {
    // 两种写法：{ old, new } 或 [[oldAlt...], [newAlt...]]（不同版本二选一）
    const pair = Array.isArray(step) ? step : null
    const olds = pair ? pair[0] : step.old
    const news = pair ? pair[1] : step.new
    const oldList = Array.isArray(olds) ? olds : [olds]
    const newList = Array.isArray(news) ? news : [news]
    if (oldList.length !== newList.length) return { text: code, changed: false, error: '补丁数据格式不对（old/new 数量不一致）' }
    if (!oldList.every((x) => typeof x === 'string') || !newList.every((x) => typeof x === 'string')) {
      return { text: code, changed: false, error: '补丁数据格式不对' }
    }
    if (step.group === 'v1' && v1Done) continue
    if (newList.some((n) => next.includes(n))) continue
    const hit = oldList.findIndex((o) => next.includes(o))
    if (hit < 0) {
      return { text: code, changed: false, error: '补丁锚点不匹配（文件可能被改过）：' + oldList[0].slice(0, 60) }
    }
    next = next.replace(oldList[hit], newList[hit])
  }
  return { text: next, changed: next !== code, error: '' }
}

function syntaxOk(file) {
  const check = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', timeout: 15_000, windowsHide: true })
  return { ok: check.status === 0, detail: String(check.stderr || check.error || '').slice(-300) }
}

function hasV1Bootstrap(bootstrap) {
  if (!existsSync(bootstrap)) return false
  try {
    const code = readFileSync(bootstrap, 'utf8')
    return code.includes('companionQq') && code.includes('stripForTts') && code.includes('botReady')
  } catch {
    return false
  }
}

function patchOne(pkg) {
  const pkgJson = JSON.parse(readFileSync(join(pkg.dir, 'package.json'), 'utf8'))
  const version = String(pkgJson.version || '')
  const data = loadManifest()
  // 0.5.3 用 dist/，0.5.4+ 改成 lib/；两套都试。
  const base = existsSync(join(pkg.dir, 'lib', 'gateway', 'bootstrap.js')) ? 'lib'
    : existsSync(join(pkg.dir, 'dist', 'gateway', 'bootstrap.js')) ? 'dist' : ''
  const bootstrap = base ? join(pkg.dir, base, 'gateway', 'bootstrap.js') : join(pkg.dir, 'lib', 'gateway', 'bootstrap.js')
  const testedVersions = Array.isArray(data.versions) && data.versions.length ? data.versions : [data.qqbot]
  const minVersion = String(data.minVersion || DEFAULT_MIN_VERSION)
  const knownTested = testedVersions.includes(version)
  // 不再硬编码版本上限：只要 >= 0.5.3（或位于已验证列表中），一律先在内存里做全文件锚点匹配 + 写后 node --check（失败整组回滚）。
  const eligible = knownTested || isVersionAtLeast(version, minVersion)
  if (!eligible) {
    const v1 = hasV1Bootstrap(bootstrap)
    return {
      found: true, patched: v1, changed: false, supported: v1, version, path: bootstrap, level: v1 ? 1 : 0,
      error: v1 ? '' : '当前网关是 ' + (version || '未知版本') + '，补丁要求 >= ' + minVersion + '（已验证 ' + testedVersions.join('/') + '）；请升级 QQ 网关或等插件更新补丁',
    }
  }
  if (!base) {
    return {
      found: true, patched: false, changed: false, supported: false, version, path: bootstrap, level: 0,
      error: '网关缺 gateway/bootstrap.js（既没有 lib/ 也没有 dist/）',
    }
  }
  // 先在内存里把所有文件都算好，任何一个锚点不对就一个都不写
  const plans = []
  for (const entry of data.files) {
    const file = join(pkg.dir, base, ...entry.file.split('/'))
    if (!existsSync(file)) {
      const v1 = !knownTested && hasV1Bootstrap(bootstrap)
      const detail = '网关缺文件：' + entry.file
      return {
        found: true, patched: v1, changed: false, supported: knownTested || v1, version, path: file, level: v1 ? 1 : 0,
        error: v1 ? '' : (knownTested ? detail : '当前网关是 ' + version + '（尚未验证，已验证 ' + testedVersions.join('/') + '），' + detail),
      }
    }
    const code = readFileSync(file, 'utf8')
    const r = applySteps(code, entry)
    if (r.error) {
      const v1 = !knownTested && hasV1Bootstrap(bootstrap)
      return {
        found: true, patched: v1, changed: false, supported: knownTested || v1, version, path: file, level: v1 ? 1 : 0,
        error: v1 ? '' : (knownTested ? r.error : '当前网关是 ' + version + '（尚未验证，已验证 ' + testedVersions.join('/') + '），' + r.error),
      }
    }
    plans.push({ file, code, next: r.text, changed: r.changed })
  }
  const written = []
  try {
    for (const p of plans.filter((x) => x.changed)) {
      const backup = p.file + '.companion-orig'
      if (!existsSync(backup)) copyFileSync(p.file, backup)
      writeFileSync(p.file, p.next, 'utf8')
      written.push(p)
      const check = syntaxOk(p.file)
      if (!check.ok) throw new Error('补丁后语法检查失败，已还原：' + check.detail)
    }
  } catch (error) {
    for (const p of written) { try { writeFileSync(p.file, p.code, 'utf8') } catch { /* 还原失败只能下次再说 */ } }
    return { found: true, patched: false, changed: false, supported: knownTested, version, path: bootstrap, level: 0, error: String((error && error.message) || error) }
  }
  return {
    found: true,
    patched: true,
    changed: written.length > 0,
    supported: true,
    version,
    path: bootstrap,
    level: (data.level || PATCH_VERSION),
    ...(knownTested ? {} : { untestedVersion: true }),
  }
}

/** 自动检测并打补丁；返回汇总状态（供页面/体检/日志使用）。 */
export function ensureQqbotPatched({ home, activeProfile, activeProfileDir } = {}) {
  let packages = []
  try { packages = findQqbotPackages({ home, activeProfileDir }) } catch (error) {
    return { found: false, patched: false, changed: false, supported: true, isV056OrLater: false, version: '', level: 0, paths: [], error: String((error && error.message) || error) }
  }
  if (!packages.length) return { found: false, patched: false, changed: false, supported: true, isV056OrLater: false, version: '', level: 0, paths: [], error: '' }
  const results = packages.map((pkg) => {
    try { return { profile: pkg.profile, profileDir: pkg.profileDir, ...patchOne(pkg) } } catch (error) {
      return { profile: pkg.profile, profileDir: pkg.profileDir, found: true, patched: false, changed: false, supported: false, version: '', level: 0, path: pkg.dir, error: String((error && error.message) || error) }
    }
  })
  // 若已知当前活跃 profile 且其中装了 qqbot，以活跃 profile 为主判定（不被其它旧/新 profile 掩盖），同时保留其它 profile 告警；
  // 未知活跃 profile 时对全部非备份 profile 汇总，绝不因某一个受支持就掩盖其它不兼容版本。
  const wantName = String(activeProfile || process.env.DSH_PROFILE || '').trim()
  const wantDir = String(activeProfileDir || process.env.DSH_PROFILE_DIR || '').trim()
  let activeHit = null
  if (wantDir) {
    let realWant = wantDir
    try { realWant = realpathSync(wantDir) } catch { /* ignore */ }
    activeHit = results.find((r) => {
      try { return r.profileDir && realpathSync(r.profileDir) === realWant } catch { return r.profileDir === wantDir }
    }) || null
  }
  if (!activeHit && wantName) {
    activeHit = results.find((r) => r.profile === wantName) || null
  }
  const relevant = activeHit ? [activeHit] : results
  const otherWarnings = activeHit
    ? results.filter((r) => r !== activeHit && !r.patched && r.error)
        .map((r) => `[${r.profile}] ${r.error}`)
    : []
  const errorText = relevant
    .map((r) => r.error ? (relevant.length > 1 ? `[${r.profile}] ${r.error}` : r.error) : '')
    .filter(Boolean)
    .join('; ')
  return {
    found: true,
    patched: relevant.every((r) => r.patched),
    changed: results.some((r) => r.changed),
    supported: relevant.every((r) => r.supported !== false),
    isV056OrLater: relevant.some((r) => isVersionAtLeast(r.version, '0.5.6')),
    version: [...new Set(relevant.map((r) => r.version).filter(Boolean))].join(','),
    level: Math.min(...relevant.map((r) => r.level || 0)),
    paths: relevant.map((r) => r.path).filter(Boolean),
    profiles: results.map(({ profile, version, patched, changed, level, error }) => ({ profile, version, patched, changed, level, error: error || '' })),
    ...(otherWarnings.length ? { warnings: otherWarnings } : {}),
    error: errorText,
  }
}
