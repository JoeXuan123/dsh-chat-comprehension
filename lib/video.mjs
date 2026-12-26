/**
 * video.mjs —— 视频分镜（dsh-video-storyboard）这一块的辅助：
 *   - 看引擎装没装、哪个版本（读 profile 里的 package.json，不 import 它）；
 *   - 找 / 装 yt-dlp（分镜插件靠它拉 B站 视频；装到 ~/.local/bin，分镜插件三个平台都会去那里找）；
 *   - 「用 B站 登录看高清」开关：默认关。打开时把 B站 值班专用号的登录信息写成 cookies.txt，
 *     并在 ~/.dsh/video.json 里指给分镜插件；关掉时删掉这份文件、去掉指向。
 *     只动 video.json 里的 `cookies` 一项，且只在它指向我们自己那份文件时才删。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'

export function createVideoHelper({ home, runProcess, bundledStoryboard = '' }) {
  const videoJson = join(home, 'video.json')
  const cookieFile = join(home, 'agents', 'storyboard-bili-cookies.txt')
  const settingsFile = join(home, 'agents', 'companion-video.json')
  const credFile = join(home, 'bili-duty', 'bili_credential.json')
  const install = { state: 'idle', log: '', step: '' }

  const readJson = (file, fallback) => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return fallback } }

  function storyboard() {
    const out = { installed: false, version: '', profiles: [], bundled: false }
    try {
      for (const p of readdirSync(join(home, 'profiles'))) {
        if (p.startsWith('.') || /(?:\.bak|\.old|\.backup|\.tmp|-bak)$/i.test(p)) continue
        const pkg = readJson(join(home, 'profiles', p, 'node_modules', 'dsh-video-storyboard', 'package.json'), null)
        if (pkg && pkg.version) {
          out.installed = true
          out.version = out.version || String(pkg.version)
          out.profiles.push(p)
        }
      }
    } catch { /* 没有 profiles 目录 */ }
    if (!out.installed && bundledStoryboard) {
      const pkg = readJson(join(bundledStoryboard, 'package.json'), null)
      if (pkg && pkg.version) {
        out.installed = true
        out.version = String(pkg.version)
        out.bundled = true
        out.profiles.push('bundled')
      }
    }
    return out
  }

  /** 跟分镜插件同样的顺序找 yt-dlp：DSH_YTDLP_PATH → PATH → ~/.local/bin → %APPDATA%\Python\*\Scripts → Homebrew。 */
  function ytdlpCandidates() {
    const exe = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'
    const userHome = process.env.USERPROFILE || process.env.HOME || ''
    const out = []
    if (process.env.DSH_YTDLP_PATH) out.push(process.env.DSH_YTDLP_PATH)
    for (const dir of String(process.env.PATH || process.env.Path || '').split(delimiter).filter(Boolean)) out.push(join(dir, exe))
    out.push(join(userHome, '.local', 'bin', exe))
    if (process.platform === 'win32' && process.env.APPDATA) {
      try {
        for (const v of readdirSync(join(process.env.APPDATA, 'Python'))) out.push(join(process.env.APPDATA, 'Python', v, 'Scripts', exe))
      } catch { /* 没装过 pip --user */ }
    }
    if (process.platform === 'darwin') out.push('/opt/homebrew/bin/yt-dlp', '/usr/local/bin/yt-dlp')
    return [...new Set(out)]
  }

  async function ytdlp() {
    for (const bin of ytdlpCandidates()) {
      if (!existsSync(bin)) continue
      const r = await runProcess(bin, ['--version'], { timeout: 20_000 })
      if (r.status === 0) return { found: true, bin, version: String(r.stdout || '').trim().split(/\r?\n/)[0] }
    }
    return { found: false, bin: '', version: '' }
  }

  /** 装 yt-dlp：优先 `uv tool install`（落到 ~/.local/bin），没有 uv 就 `pip install --user`。 */
  async function installYtdlp(uvCmd) {
    if (install.state === 'running') return { ok: false, error: '已经在装了' }
    install.state = 'running'
    install.log = ''
    try {
      let r
      if (uvCmd) {
        install.step = 'uv tool install yt-dlp'
        r = await runProcess(uvCmd, ['tool', 'install', '--upgrade', 'yt-dlp'], { timeout: 10 * 60_000 })
      } else {
        install.step = 'pip install --user yt-dlp'
        const py = process.platform === 'win32' ? { cmd: 'py', args: ['-3'] } : { cmd: 'python3', args: [] }
        r = await runProcess(py.cmd, [...py.args, '-m', 'pip', 'install', '--user', '-U', 'yt-dlp'], { timeout: 10 * 60_000 })
      }
      install.log = String((r.stdout || '') + (r.stderr || '')).slice(-3000)
      const found = await ytdlp()
      install.state = found.found ? 'ok' : 'error'
      return found.found
        ? { ok: true, version: found.version, bin: found.bin, output: install.log }
        : { ok: false, error: r.timedOut ? '安装超时' : '装完还是找不到 yt-dlp', output: install.log }
    } catch (error) {
      install.state = 'error'
      return { ok: false, error: String((error && error.message) || error) }
    }
  }

  /** 找嗅探用的 Edge / Chrome：先看 video.json / 环境变量，再按平台常见安装位置。 */
  function findBrowser() {
    const cfg = readJson(videoJson, {}) || {}
    const explicit = process.env.DSH_VIDEO_BROWSER_PATH || process.env.VIDEO_BROWSER_PATH || cfg.browserPath || ''
    if (explicit && existsSync(explicit)) return explicit
    const pf = process.env.ProgramFiles || ''
    const pfx86 = process.env['PROGRAMFILES(X86)'] || ''
    const local = process.env.LOCALAPPDATA || ''
    const candidates = process.platform === 'win32'
      ? [
          pf && join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          pfx86 && join(pfx86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          local && join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          pf && join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
          local && join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        ]
      : process.platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
        : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge']
    return candidates.filter(Boolean).find((p) => existsSync(p)) || ''
  }

  /** 把嗅探配置同步给内置分镜引擎（它按进程环境变量读；调用时再读，所以改完立即生效）。 */
  function applySniffEnv() {
    const cfg = readJson(videoJson, {}) || {}
    process.env.DSH_VIDEO_SNIFF = cfg.sniff === false ? 'false' : 'true'
    const browser = findBrowser()
    if (browser) process.env.DSH_VIDEO_BROWSER_PATH = browser
    else delete process.env.DSH_VIDEO_BROWSER_PATH
  }

  /** 网页嗅探开关：yt-dlp 认不出的页面交给无头 Edge/Chrome 找真实媒体地址。 */
  function setSniff(on) {
    const cfg = readJson(videoJson, {}) || {}
    cfg.sniff = on !== false
    mkdirSync(dirname(videoJson), { recursive: true })
    writeFileSync(videoJson, JSON.stringify(cfg, null, 2), 'utf8')
    applySniffEnv()
    return { ok: true, sniff: cfg.sniff, browser: findBrowser() }
  }

  function settings() {
    const s = readJson(settingsFile, {}) || {}
    return { useBiliLogin: s.useBiliLogin === true }
  }

  function writeSettings(next) {
    mkdirSync(join(home, 'agents'), { recursive: true })
    writeFileSync(settingsFile, JSON.stringify({ ...settings(), ...next }, null, 2), 'utf8')
  }

  /** B站 登录信息 → Netscape cookies.txt（yt-dlp 认的格式）。返回 true/false。 */
  function writeCookies() {
    const cred = readJson(credFile, null)
    if (!cred || !cred.sessdata) return false
    const clean = (v) => String(v ?? '').replace(/[\r\n\t\0]+/g, '')
    const expires = Math.floor(Date.now() / 1000) + 180 * 24 * 3600
    const row = (name, value) => ['.bilibili.com', 'TRUE', '/', 'FALSE', String(expires), name, clean(value)].join('\t')
    const lines = ['# Netscape HTTP Cookie File', '# 由 dsh-chat-comprehension 生成：给 dsh-video-storyboard 用；关掉开关会自动删除。', '']
    lines.push(row('SESSDATA', cred.sessdata))
    if (cred.bili_jct) lines.push(row('bili_jct', cred.bili_jct))
    if (cred.dedeuserid) lines.push(row('DedeUserID', cred.dedeuserid))
    if (cred.buvid3) lines.push(row('buvid3', cred.buvid3))
    mkdirSync(join(home, 'agents'), { recursive: true })
    writeFileSync(cookieFile, lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(cookieFile, 0o600) } catch { /* Windows 忽略 */ }
    return true
  }

  function pointVideoJson(on) {
    const cfg = readJson(videoJson, {}) || {}
    if (on) {
      if (cfg.cookies && cfg.cookies !== cookieFile) return { ok: false, error: 'video.json 里已经配了别的 cookies（' + cfg.cookies + '），为免覆盖你自己的设置，这里没有改动' }
      cfg.cookies = cookieFile
    } else {
      if (cfg.cookies !== cookieFile) return { ok: true }
      delete cfg.cookies
    }
    mkdirSync(dirname(videoJson), { recursive: true })
    writeFileSync(videoJson, JSON.stringify(cfg, null, 2), 'utf8')
    return { ok: true }
  }

  /** 打开 / 关闭「用 B站 登录看高清」。 */
  function setBiliLogin(on) {
    if (on) {
      if (!writeCookies()) return { ok: false, error: 'B站 值班还没登录（没有专用号的登录信息）；先在 B站 页扫码登录' }
      const r = pointVideoJson(true)
      if (!r.ok) { try { unlinkSync(cookieFile) } catch { /* ignore */ } return r }
      writeSettings({ useBiliLogin: true })
      return { ok: true }
    }
    const r = pointVideoJson(false)
    try { if (existsSync(cookieFile)) unlinkSync(cookieFile) } catch { /* ignore */ }
    writeSettings({ useBiliLogin: false })
    return r
  }

  /**
   * 把找到的 yt-dlp / ffmpeg 所在目录补进 process.env.PATH。
   *
   * 为什么：视频分镜插件（同进程）用裸命令找 yt-dlp / ffmpeg；
   * Windows 桌面版宿主的 PATH 通常没有 `~/.local/bin` 和 winget 的目录 ⇒ 明明装了却找不到，
   * 表现就是「QQ 里分享的视频它不会看」。这里启动时补一次，子进程/同进程都受益。
   */
  function ensureToolPath() {
    const current = String(process.env.PATH || process.env.Path || '')
    const norm = (d) => {
      const s = String(d || '').replace(/[\\/]+$/, '')
      return process.platform === 'win32' ? s.toLowerCase() : s
    }
    const existing = new Set(current.split(delimiter).filter(Boolean).map(norm))
    const added = []
    const addDir = (file) => {
      if (!file || !existsSync(file)) return
      const dir = dirname(file)
      const key = norm(dir)
      if (!key || existing.has(key)) return
      existing.add(key)
      added.push(dir)
    }
    try {
      for (const bin of ytdlpCandidates()) addDir(bin)
      const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
      const ffCandidates = []
      const userHome = process.env.USERPROFILE || process.env.HOME || ''
      ffCandidates.push(join(home, 'companion', 'bin', exe))
      ffCandidates.push(join(userHome, '.local', 'bin', exe))
      for (const dir of current.split(delimiter).filter(Boolean)) ffCandidates.push(join(dir, exe))
      if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
        try {
          for (const v of readdirSync(join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages'))) {
            const base = join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages', v)
            for (const sub of readdirSync(base).slice(0, 5)) {
              ffCandidates.push(join(base, sub, 'bin', exe))
              ffCandidates.push(join(base, sub, exe))
            }
          }
        } catch { /* 没装过 winget 包 */ }
        ffCandidates.push(String.raw`C:\ProgramData\chocolatey\bin\ffmpeg.exe`, String.raw`C:\ffmpeg\bin\ffmpeg.exe`)
      }
      for (const c of ffCandidates) { if (existsSync(c)) { addDir(c); break } }
    } catch { /* 补 PATH 失败不影响加载 */ }
    if (added.length === 0) return []
    const next = [current, ...added].filter(Boolean).join(delimiter)
    process.env.PATH = next
    if (process.platform === 'win32') process.env.Path = next
    return added
  }

  /** 插件启动时：开着就刷新一次 cookies（专用号可能重新登录过）；关着就确保没有残留。 */
  function sync() {
    try {
      applySniffEnv()
      if (settings().useBiliLogin) { if (writeCookies()) pointVideoJson(true) } else if (existsSync(cookieFile)) setBiliLogin(false)
    } catch { /* 不影响插件加载 */ }
  }

  function view() {
    const cfg = readJson(videoJson, {}) || {}
    return {
      storyboard: storyboard(),
      useBiliLogin: settings().useBiliLogin,
      biliLoggedIn: existsSync(credFile),
      cookiesConfigured: Boolean(cfg.cookies),
      cookiesOurs: cfg.cookies === cookieFile,
      sniff: cfg.sniff !== false,
      browser: findBrowser(),
      install: { state: install.state, step: install.step },
    }
  }

  return { storyboard, ytdlp, installYtdlp, setBiliLogin, setSniff, sync, view, cookieFile, ensureToolPath }
}
