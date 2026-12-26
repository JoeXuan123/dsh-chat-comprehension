/**
 * setup.mjs —— 「一键安装全部依赖」的编排器（macOS / Windows / Linux）。
 *
 * 用户只点一次；这里按**固定顺序**一步一步跑，每一步都能单独看到状态与日志：
 *   1. uv            —— 单个可执行文件；没有就自己下一个（GitHub → PyPI 清华镜像）
 *   2. bili-venv     —— Python 3.12 venv + B站 MCP 依赖（bilibili-api / mcp / qrcode / Pillow）
 *   3. dashscope     —— Sambert 语音要用的 Python SDK（装进同一个 venv）
 *   4. ffmpeg        —— 视频分镜 / 语音转码要用的系统工具（winget / brew / apt）
 *   5. yt-dlp        —— 视频分镜拉 B站 视频用（uv tool 或 pip --user）
 *   6. qwen3-tts     —— 可选：本地 Qwen3-TTS 环境（要下模型，几分钟到几十分钟）
 *
 * 顺序是有原因的：后面几步要用前面的产物（venv 要用 uv 建；dashscope 要装进 venv；
 * yt-dlp 优先用 uv tool）。
 */
import { spawn } from 'node:child_process'
import { chmodSync, copyFileSync, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ensureUv } from '../vendor/dsh-bili-scroll/lib/uvfetch.mjs'
import { PIP_MIRRORS, pickPipMirror, probe as probeUrl } from './net.mjs'
import { findFfmpeg } from './tts-local.mjs'

const HOME = () => String(process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh')
const LOG_MAX = 3000

function dshHome() { return HOME() }
function biliDir() { return join(dshHome(), 'bili-duty') }
function venvDir() { return join(biliDir(), '.venv') }
function venvPython() {
  return process.platform === 'win32'
    ? join(venvDir(), 'Scripts', 'python.exe')
    : join(venvDir(), 'bin', 'python')
}
function reqFile() {
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'vendor', 'dsh-bili-scroll', 'vendor', 'bilibili-mcp', 'requirements.txt')
}
function uvDir() { return join(dshHome(), 'companion', 'bin') }
function setupLog() { return join(dshHome(), 'companion', 'setup.log') }

function run(cmd, args, { cwd = dshHome(), env = {}, timeout = 30 * 60_000 } = {}) {
  return new Promise((resolve) => {
    let out = ''
    let child
    const sink = (b) => { out += String(b); if (out.length > 200_000) out = out.slice(-120_000) }
    try {
      child = spawn(cmd, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } })
    } catch (error) {
      resolve({ status: -1, output: String((error && error.message) || error) })
      return
    }
    const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } }, timeout)
    child.stdout?.on('data', sink)
    child.stderr?.on('data', sink)
    child.on('error', (error) => { clearTimeout(timer); resolve({ status: -1, output: out + '\n' + String((error && error.message) || error) }) })
    child.on('exit', (code) => { clearTimeout(timer); resolve({ status: code === null ? -1 : code, output: out }) })
  })
}

/** 流式下载到文件（不把大文件整块留在内存里，适合低内存机器）。返回 { ok, bytes, error }。 */
export async function downloadTo(url, file, { timeoutMs = 15 * 60_000, maxBytes = 300 * 1024 * 1024 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const tmpFile = file + '.part'
  let ws = null
  let reader = null
  try {
    const r = await fetch(url, { signal: controller.signal, redirect: 'follow' })
    if (!r.ok) return { ok: false, bytes: 0, error: 'HTTP ' + r.status }
    const cl = Number(r.headers.get('content-length') || 0)
    if (Number.isFinite(cl) && cl > maxBytes) {
      try { await r.body?.cancel?.() } catch {}
      return { ok: false, bytes: 0, error: '文件超过 ' + Math.round(maxBytes / 1048576) + 'MB' }
    }
    mkdirSync(dirname(file), { recursive: true })
    ws = createWriteStream(tmpFile)
    // 立刻挂载持久 error 监听，避免打开失败 / 磁盘满 / 权限不足触发未捕获异常崩溃宿主
    let streamError = null
    let rejectPending = null
    const onStreamError = (err) => {
      streamError = err || new Error('写入临时文件失败')
      if (rejectPending) {
        const rej = rejectPending
        rejectPending = null
        rej(streamError)
      }
    }
    ws.on('error', onStreamError)
    let total = 0
    if (r.body) {
      reader = r.body.getReader()
      try {
        for (;;) {
          if (streamError) throw streamError
          const { done, value } = await reader.read()
          if (streamError) throw streamError
          if (done) break
          const chunk = Buffer.from(value)
          total += chunk.byteLength
          if (total > maxBytes) {
            try { await reader.cancel() } catch { /* ignore */ }
            throw new Error('文件超过 ' + Math.round(maxBytes / 1048576) + 'MB')
          }
          if (!ws.write(chunk)) {
            await new Promise((resolve, reject) => {
              if (streamError) { reject(streamError); return }
              const onDrain = () => { rejectPending = null; resolve() }
              rejectPending = (err) => { ws.off('drain', onDrain); reject(err) }
              ws.once('drain', onDrain)
            })
          }
        }
      } finally {
        try { reader.releaseLock() } catch { /* ignore */ }
        reader = null
      }
    }
    if (streamError) throw streamError
    await new Promise((resolve, reject) => {
      if (streamError) { reject(streamError); return }
      const onClose = () => { rejectPending = null; resolve() }
      rejectPending = (err) => { ws.off('close', onClose); reject(err) }
      ws.once('close', onClose)
      ws.end()
    })
    if (streamError) throw streamError
    ws = null
    renameSync(tmpFile, file)
    return { ok: true, bytes: total, error: '' }
  } catch (error) {
    try { await reader?.cancel?.() } catch { /* ignore */ }
    if (ws) {
      try { ws.destroy() } catch { /* ignore */ }
    }
    try { rmSync(tmpFile, { force: true }) } catch { /* ignore */ }
    return { ok: false, bytes: 0, error: String((error && error.message) || error) }
  } finally {
    clearTimeout(timer)
  }
}

/** ffmpeg 只认 `-version`（单横线）；`--version` 会 exit 8，别拿它判断。 */
async function ffmpegOk(cmd = '') {
  const target = cmd || findFfmpeg(dshHome()) || 'ffmpeg'
  return (await probe(target, ['-version']))
}

function probe(cmd, args = ['--version']) {
  return runningPromise(cmd, args)
}
function runningPromise(cmd, args) {
  return new Promise((resolve) => {
    let child
    try { child = spawn(cmd, args, { windowsHide: true, stdio: 'ignore' }) } catch { resolve(false); return }
    child.on('error', () => resolve(false))
    child.on('exit', (code) => resolve(code === 0))
  })
}

async function findUv() {
  const win = process.platform === 'win32'
  const candidates = [
    join(uvDir(), win ? 'uv.exe' : 'uv'),
    join(homedir(), '.local', 'bin', win ? 'uv.exe' : 'uv'),
    win ? 'uv.exe' : 'uv',
  ]
  for (const cmd of candidates) {
    if (cmd.includes('/') || cmd.includes('\\')) { if (!existsSync(cmd)) continue }
    if (await probe(cmd)) return cmd
  }
  return ''
}

/** 静态版 ffmpeg + ffprobe：直接下压缩包解到 ~/.dsh/companion/bin，挑最快的镜像。 */
async function installStaticFfmpeg(ctx) {
  const dir = join(dshHome(), 'companion', 'bin')
  const stage = join(dir, '_ffmpeg_extract')
  const win = process.platform === 'win32'
  const bases = [
    'https://ghfast.top/https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/',
    'https://gh-proxy.com/https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/',
    'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/',
  ]
  const asset = win
    ? 'ffmpeg-master-latest-win64-gpl.zip'
    : (process.arch === 'arm64' ? 'ffmpeg-master-latest-linuxarm64-gpl.tar.xz' : 'ffmpeg-master-latest-linux64-gpl.tar.xz')
  // 先挑一个能连上的镜像
  let base = ''
  for (const b of bases) {
    ctx.log('测镜像：' + b.split('/')[2])
    const p = await probeUrl(b + asset, { timeoutMs: 6000, maxBytes: 32 * 1024 })
    if (p.ok) { base = b; break }
  }
  if (base === '') return { ok: false, detail: '镜像都不通' }
  mkdirSync(dir, { recursive: true })
  const archive = join(dir, asset)
  ctx.log('下载 ' + asset + ' …')
  const dl = await downloadTo(base + asset, archive)
  if (!dl.ok) return { ok: false, detail: '下载失败：' + dl.error }
  ctx.log('已下载 ' + Math.round(dl.bytes / 1048576) + 'MB，解压…')
  rmSync(stage, { recursive: true, force: true })
  mkdirSync(stage, { recursive: true })
  const extract = await run('tar', ['-xf', archive, '-C', stage])
  ctx.log(extract.output)
  try { rmSync(archive, { force: true }) } catch { /* ignore */ }
  const ffmpegName = win ? 'ffmpeg.exe' : 'ffmpeg'
  const ffprobeName = win ? 'ffprobe.exe' : 'ffprobe'
  const foundFfmpeg = findFile(stage, ffmpegName, 4)
  const foundFfprobe = findFile(stage, ffprobeName, 4)
  if (foundFfmpeg === null) {
    rmSync(stage, { recursive: true, force: true })
    return { ok: false, detail: '解压后没找到 ffmpeg' }
  }
  const target = join(dir, ffmpegName)
  copyFileSync(foundFfmpeg, target)
  try { chmodSync(target, 0o755) } catch { /* ignore */ }
  if (foundFfprobe !== null) {
    const probeTarget = join(dir, ffprobeName)
    try { copyFileSync(foundFfprobe, probeTarget); chmodSync(probeTarget, 0o755) } catch { /* ignore */ }
  }
  rmSync(stage, { recursive: true, force: true })
  if (await ffmpegOk(target)) return { ok: true, detail: target + (foundFfprobe ? '（含 ffprobe）' : '') }
  return { ok: false, detail: '装好了但跑不起来（缺少系统库）', hint: target }
}

/** 在目录里找文件名（限深度），找不到返回 null。 */
function findFile(dir, name, depth) {
  if (depth < 0) return null
  let entries = []
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return null }
  for (const e of entries) {
    const full = join(dir, e.name)
    if (e.isFile() && e.name === name) return full
    if (e.isDirectory()) { const hit = findFile(full, name, depth - 1); if (hit !== null) return hit }
  }
  return null
}

/** 步骤定义：顺序 + 判定「已经好了吗」+ 执行。 */
export const STEPS = [
  {
    id: 'net', label: '网速探测（自动选最快的源）', required: false,
    async check() { return false },
    async run(ctx) {
      const picked = await pickPipMirror({ force: true, log: (m) => ctx.log(m) })
      return { ok: true, detail: picked.label + ' · ' + picked.kbps + ' KB/s（' + picked.reason + '）' }
    },
  },
  {
    id: 'uv', label: 'uv（Python 环境工具）', required: true,
    async check() { return (await findUv()) !== '' },
    async run(ctx) {
      const found = await findUv()
      if (found !== '') return { ok: true, detail: found }
      const got = await ensureUv({ dir: uvDir(), log: (m) => ctx.log(m) })
      const uv = typeof got === 'string' ? got : (got && (got.cmd || got.path))
      if (!uv) return { ok: false, detail: '没下到 uv（网络到不了 GitHub / PyPI 镜像）', hint: winHint('uv') }
      return { ok: true, detail: String(uv) }
    },
  },
  {
    id: 'bili-venv', label: 'B站 Python 环境（venv + MCP 依赖）', required: true,
    async check() {
      const py = venvPython()
      if (!existsSync(py)) return false
      // 光有 python 不算好：关键依赖要真的 import 得进来
      const r = await run(py, ['-c', 'import bilibili_api, mcp, qrcode, PIL; print("ok")'], { timeout: 60_000 })
      return r.status === 0
    },
    async run(ctx) {
      const uv = await findUv()
      if (uv === '') return { ok: false, detail: '没有 uv，先跑第 1 步' }
      mkdirSync(biliDir(), { recursive: true })
      if (!existsSync(venvPython())) {
        const v = await run(uv, ['venv', '--seed', '--python', '3.12', venvDir()])
        ctx.log(v.output)
        if (v.status !== 0) {
          const v2 = await run(uv, ['venv', '--seed', venvDir()])
          ctx.log(v2.output)
          if (v2.status !== 0) return { ok: false, detail: '建 venv 失败（两条路都试过）' }
        }
      }
      const py = venvPython()
      // 先测网速选最快的源，再按「快 → 次快」依次重试，尽量一次装成
      const picked = await pickPipMirror({ log: (m) => ctx.log(m) })
      const order = [picked.url, ...PIP_MIRRORS.map((m) => m.url).filter((u) => u !== picked.url)]
      let last = ''
      for (const m of order) {
        ctx.log('用镜像：' + m)
        const r = await run(uv, ['pip', 'install', '--python', py, '-i', m, '-r', reqFile()])
        ctx.log(r.output)
        last = r.output
        if (r.status === 0) {
          // 装完再验一次「真的能 import」——有的镜像会缺包但返回 0
          const verify = await run(py, ['-c', 'import bilibili_api, mcp, qrcode, PIL; print("ok")'], { timeout: 60_000 })
          ctx.log(verify.output)
          if (verify.status === 0) return { ok: true, detail: '依赖已装好（' + picked.label + '，' + picked.kbps + ' KB/s）' }
          ctx.log('装完验不过，换下一个镜像重试')
        }
      }
      return { ok: false, detail: '依赖没装上（所有镜像都失败）', output: last.slice(-800) }
    },
  },
  {
    id: 'dashscope', label: 'dashscope（Sambert 语音）', required: false,
    async check() {
      const py = venvPython()
      if (!existsSync(py)) return false
      const r = await run(py, ['-c', 'import dashscope'])
      return r.status === 0
    },
    async run(ctx) {
      const py = venvPython()
      if (!existsSync(py)) return { ok: false, detail: '还没有 venv（先跑第 2 步）' }
      const uv = await findUv()
      const picked = await pickPipMirror({ log: (m) => ctx.log(m) })
      const cmds = uv !== ''
        ? [[uv, ['pip', 'install', '--python', py, '-i', picked.url, 'dashscope']], [uv, ['pip', 'install', '--python', py, '-i', PIP_MIRRORS[1].url, 'dashscope']]]
        : [[py, ['-m', 'pip', 'install', '-i', picked.url, '-U', 'dashscope']], [py, ['-m', 'pip', 'install', '-i', PIP_MIRRORS[1].url, '-U', 'dashscope']]]
      for (const [cmd, args] of cmds) {
        const r = await run(cmd, args)
        ctx.log(r.output)
        if (r.status === 0) {
          const check = await run(py, ['-c', 'import dashscope; print(dashscope.__version__)'])
          if (check.status === 0) return { ok: true, detail: String(check.output).trim().slice(0, 40) }
        }
      }
      return { ok: false, detail: '装 dashscope 失败' }
    },
  },
  {
    id: 'ffmpeg', label: 'ffmpeg（视频分镜 / 音频转码）', required: false,
    async check() { return (await ffmpegOk()) },
    async run(ctx) {
      const attempts = []
      if (process.platform === 'win32') {
        attempts.push(['winget', ['install', '--id', 'Gyan.FFmpeg', '-e', '--accept-source-agreements', '--accept-package-agreements']])
      } else if (process.platform === 'darwin') {
        if (await probe('brew')) attempts.push(['brew', ['install', 'ffmpeg']])
      } else {
        attempts.push(['sudo', ['-n', 'apt-get', 'install', '-y', 'ffmpeg']])
        attempts.push(['apt-get', ['install', '-y', 'ffmpeg']])
      }
      for (const [cmd, args] of attempts) {
        ctx.log('$ ' + cmd + ' ' + args.join(' '))
        const r = await run(cmd, args)
        ctx.log(r.output)
        if (await ffmpegOk()) return { ok: true, detail: '已安装' }
      }
      // 包管理器不行 → 试静态构建（带 GitHub 加速镜像），只支持 Windows / Linux
      if (process.platform !== 'darwin') {
        const got = await installStaticFfmpeg(ctx)
        if (got.ok) return got
      }
      return {
        ok: false, detail: '自动装不上，请手动装',
        hint: process.platform === 'win32' ? 'winget install Gyan.FFmpeg'
          : process.platform === 'darwin' ? 'brew install ffmpeg'
            : 'sudo apt install ffmpeg（或你的发行版的包管理器）',
      }
    },
  },
  {
    id: 'yt-dlp', label: 'yt-dlp（视频分镜拉 B站 视频）', required: false,
    async check() {
      const win = process.platform === 'win32'
      const exe = win ? 'yt-dlp.exe' : 'yt-dlp'
      const localCandidates = [
        join(homedir(), '.local', 'bin', exe),
        join(venvDir(), win ? 'Scripts' : 'bin', exe),
      ]
      if (await probe(exe)) return true
      for (const p of localCandidates) {
        if (existsSync(p) && await probe(p)) return true
      }
      return false
    },
    async run(ctx) {
      const uv = await findUv()
      const picked = await pickPipMirror({ log: (m) => ctx.log(m) })
      if (uv !== '') {
        const r = await run(uv, ['tool', 'install', '--upgrade', '--index-url', picked.url, 'yt-dlp'])
        ctx.log(r.output)
        if (await this.check()) return { ok: true, detail: 'uv tool 已装（' + picked.label + '）' }
      }
      const py = venvPython()
      if (existsSync(py)) {
        const r = await run(py, ['-m', 'pip', 'install', '-i', picked.url, '-U', 'yt-dlp'])
        ctx.log(r.output)
        const local = process.platform === 'win32' ? join(venvDir(), 'Scripts', 'yt-dlp.exe') : join(venvDir(), 'bin', 'yt-dlp')
        if (existsSync(local)) return { ok: true, detail: local }
      }
      return { ok: false, detail: '装不上 yt-dlp', hint: 'uv tool install yt-dlp' }
    },
  },
  {
    id: 'qwen3-tts', label: '本地语音大模型（可选，支持 CUDA 自动配置）', required: false, optional: true,
    async check() {
      const win = process.platform === 'win32'
      const qwenPy = join(dshHome(), 'tts-qwen3', '.venv', win ? 'Scripts' : 'bin', win ? 'python.exe' : 'python')
      if (existsSync(qwenPy)) return true
      const engDir = join(dshHome(), 'tts-engines')
      if (existsSync(engDir)) {
        for (const id of ['qwen3-vllm', 'cosyvoice', 'fish-speech', 'gpt-sovits']) {
          const py = join(engDir, id, '.venv', win ? 'Scripts' : 'bin', win ? 'python.exe' : 'python')
          if (existsSync(py)) return true
        }
      }
      return false
    },
    async run() {
      return { ok: false, skipped: true, detail: '可选：到「语音」页按本机显卡/CUDA 推荐一键安装本地语音引擎' }
    },
  },
]

function winHint(what) {
  if (what === 'uv') {
    return process.platform === 'win32'
      ? 'powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"'
      : 'curl -LsSf https://astral.sh/uv/install.sh | sh'
  }
  return ''
}

/** 编排状态（内存 + 落盘日志）。 */
const state = {
  running: false,
  startedAt: null,
  finishedAt: null,
  current: '',
  steps: STEPS.map((s) => ({ id: s.id, label: s.label, required: s.required === true, optional: s.optional === true, state: 'pending', detail: '', hint: '', log: '', ms: 0 })),
}
let chain = null

function persist() {
  try {
    mkdirSync(dirname(setupLog()), { recursive: true })
    writeFileSync(setupLog(), JSON.stringify({ at: new Date().toISOString(), ...snapshot() }, null, 2), 'utf8')
  } catch { /* 日志写不了不影响安装 */ }
}

function snapshot() {
  return {
    running: state.running,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt,
    current: state.current,
    steps: state.steps.map((s) => ({ ...s, log: s.log.slice(-LOG_MAX) })),
  }
}

export function setupStatus() { return snapshot() }

export function isSetupRunning() { return state.running }

/** 只体检、不安装：按顺序返回每一步现在是否已就绪。 */
export async function setupPlan() {
  const out = []
  for (const step of STEPS) {
    let ok = false
    try { ok = await step.check() } catch { ok = false }
    out.push({ id: step.id, label: step.label, required: step.required === true, optional: step.optional === true, ok })
  }
  return out
}

/** 一键安装（幂等：已经就绪的步骤会跳过）。同一时间只跑一份。 */
export function runSetup({ only = [] } = {}) {
  if (state.running) return { ok: true, busy: true, ...snapshot() }
  state.running = true
  state.startedAt = new Date().toISOString()
  state.finishedAt = null
  state.current = ''
  for (const s of state.steps) { s.state = 'pending'; s.detail = ''; s.hint = ''; s.log = ''; s.ms = 0 }
  persist()

  chain = (async () => {
    for (let i = 0; i < STEPS.length; i++) {
      const step = STEPS[i]
      const row = state.steps[i]
      if (only.length > 0 && !only.includes(step.id)) { row.state = 'skipped'; continue }
      const startedAt = Date.now()
      row.state = 'running'
      state.current = step.id
      persist()
      try {
        const ready = await step.check().catch(() => false)
        if (ready) {
          row.state = 'ok'
          row.detail = '已就绪，跳过'
        } else {
          const ctx = { log: (m) => { if (m) { row.log = (row.log + '\n' + String(m)).slice(-LOG_MAX); persist() } } }
          const r = await step.run(ctx)
          if (r && r.skipped) { row.state = 'skipped'; row.detail = String(r.detail || '') }
          else if (r && r.ok) { row.state = 'ok'; row.detail = String(r.detail || '完成') }
          else {
            row.state = 'failed'
            row.detail = String((r && r.detail) || '失败')
            row.hint = String((r && r.hint) || '')
          }
        }
      } catch (error) {
        row.state = 'failed'
        row.detail = String((error && error.message) || error)
      }
      row.ms = Date.now() - startedAt
      persist()
    }
    state.current = ''
    state.running = false
    state.finishedAt = new Date().toISOString()
    persist()
    try {
      const tail = state.steps.map((s) => `${s.label}: ${s.state}${s.detail ? ' — ' + s.detail : ''}`).join('\n')
      console.log('[companion] 依赖安装结束\n' + tail)
    } catch { /* ignore */ }
  })().catch((error) => {
    state.running = false
    state.finishedAt = new Date().toISOString()
    console.log('[companion] 依赖安装异常：' + String((error && error.message) || error))
    persist()
  })
  return { ok: true, started: true, ...snapshot() }
}
