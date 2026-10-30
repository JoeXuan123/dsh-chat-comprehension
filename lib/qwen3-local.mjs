/**
 * qwen3-local.mjs —— 本插件自带的 Qwen3-TTS 本地小服务：装环境、起 / 停服务、看状态。
 *
 * 环境装在 $DSH_HOME/tts-qwen3/.venv（不碰 B站 那个 venv，也不碰系统 Python）；
 * 模型默认从 ModelScope 下到 $DSH_HOME/tts-qwen3/models。
 * PyTorch 按平台挑：苹果芯片 / Linux+NVIDIA 用 PyPI 默认包；Windows+NVIDIA 用 PyTorch 的 CUDA 源；
 * 没有显卡用 CPU 版（体积小很多）。
 *
 * 所有子进程都是异步的、可取消的；插件卸载时全部停掉。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SERVER_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'qwen3_tts_server.py')
const TAIL = 12000

export const QWEN3_MODELS = [
  { id: 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice', name: '0.6B CustomVoice（9 个内置音色，最省资源）', task: 'custom_voice', size: '约 1.5 GB' },
  { id: 'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice', name: '1.7B CustomVoice（内置音色 + 语气指令）', task: 'custom_voice', size: '约 4 GB' },
  { id: 'Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign', name: '1.7B VoiceDesign（用一句话描述音色）', task: 'voice_design', size: '约 4 GB' },
  { id: 'Qwen/Qwen3-TTS-12Hz-0.6B-Base', name: '0.6B Base（参考音频克隆）', task: 'base', size: '约 1.5 GB' },
  { id: 'Qwen/Qwen3-TTS-12Hz-1.7B-Base', name: '1.7B Base（参考音频克隆）', task: 'base', size: '约 4 GB' },
]
export const QWEN3_SPEAKERS = ['Vivian', 'Serena', 'Uncle_Fu', 'Dylan', 'Eric', 'Ryan', 'Aiden', 'Ono_Anna', 'Sohee']

function tailPush(state, chunk) {
  state.log = (state.log + chunk.toString('utf8')).slice(-TAIL)
}

export function createQwen3Local({ home, runProcess }) {
  const root = join(home, 'tts-qwen3')
  const venv = join(root, '.venv')
  const venvPython = join(venv, ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']))
  const install = { state: 'idle', step: '', log: '', startedAt: null, endedAt: null, child: null }
  const server = { state: 'stopped', log: '', child: null, port: 0, startedAt: null, health: null, error: '' }
  let disposed = false

  function runStreaming(cmd, args, { timeout = 60 * 60_000 } = {}) {
    return new Promise((resolve) => {
      let child
      try {
        child = spawn(cmd, args, { env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      } catch (error) {
        resolve({ status: null, error })
        return
      }
      install.child = child
      const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } }, timeout)
      child.stdout.on('data', (c) => tailPush(install, c))
      child.stderr.on('data', (c) => tailPush(install, c))
      child.on('error', (error) => { clearTimeout(timer); install.child = null; resolve({ status: null, error }) })
      child.on('close', (code) => { clearTimeout(timer); install.child = null; resolve({ status: code, error: null }) })
    })
  }

  async function hasNvidia() {
    const r = await runProcess('nvidia-smi', ['-L'], { timeout: 8000 })
    return r.status === 0 && /GPU/i.test(String(r.stdout || ''))
  }

  async function findUv() {
    const home2 = process.env.USERPROFILE || process.env.HOME || ''
    const names = process.platform === 'win32' ? [join(home2, '.local', 'bin', 'uv.exe'), 'uv.exe', 'uv'] : [join(home2, '.local', 'bin', 'uv'), 'uv']
    for (const cmd of names) {
      const r = await runProcess(cmd, ['--version'], { timeout: 5000 })
      if (r.status === 0) return cmd
    }
    return ''
  }

  /** 选 PyTorch 的源。返回 { index: string|null, label } */
  async function torchIndex(device) {
    const plat = process.platform
    if (plat === 'darwin') return { index: null, label: 'macOS（MPS / CPU）' }
    const gpu = device === 'cuda' || (device === 'auto' && await hasNvidia())
    if (!gpu || device === 'cpu') return { index: 'https://download.pytorch.org/whl/cpu', label: 'CPU 版' }
    if (plat === 'win32') return { index: 'https://download.pytorch.org/whl/cu126', label: 'Windows CUDA 12.6' }
    return { index: null, label: 'Linux CUDA（PyPI 默认）' }
  }

  async function doInstall({ device = 'auto', pipIndex = '' } = {}) {
    install.log = ''
    mkdirSync(root, { recursive: true })
    const uv = await findUv()
    const mirror = /^https?:\/\//i.test(String(pipIndex || '').trim()) ? String(pipIndex).trim() : ''
    const pick = await torchIndex(device)
    tailPush(install, `平台：${process.platform} ${process.arch}；PyTorch：${pick.label}；${uv ? 'uv' : 'python -m venv + pip'}\n`)
    const pipArgs = (extra) => (uv ? ['pip', 'install', '--python', venvPython, ...extra] : ['-m', 'pip', 'install', ...extra])
    const pipCmd = uv || venvPython
    if (!existsSync(venvPython)) {
      install.step = '建 Python 环境'
      const r = uv
        ? await runStreaming(uv, ['venv', '--python', '3.12', venv], { timeout: 15 * 60_000 })
        : await runStreaming(process.platform === 'win32' ? 'py' : 'python3', [...(process.platform === 'win32' ? ['-3'] : []), '-m', 'venv', venv], { timeout: 10 * 60_000 })
      if (r.status !== 0) throw new Error('建 Python 环境失败' + (r.error ? '：' + r.error.message : '') + (uv ? '' : '（没装 uv，系统 Python 也建不了 venv；建议先装 uv）'))
    }
    if (!uv) {
      install.step = '升级 pip'
      await runStreaming(venvPython, ['-m', 'pip', 'install', '-U', 'pip', ...(mirror ? ['-i', mirror] : [])], { timeout: 10 * 60_000 })
    }
    install.step = '装 PyTorch（' + pick.label + '，体积大，要等一会儿）'
    let r = await runStreaming(pipCmd, pipArgs(['torch', 'torchaudio', ...(pick.index ? ['--index-url', pick.index] : (mirror ? ['--index-url', mirror] : []))]))
    if (r.status !== 0) throw new Error('装 PyTorch 失败，看下面的日志')
    install.step = '装 qwen-tts 和 modelscope'
    r = await runStreaming(pipCmd, pipArgs(['qwen-tts', 'modelscope', 'numpy', ...(mirror ? ['--index-url', mirror] : [])]))
    if (r.status !== 0) throw new Error('装 qwen-tts 失败，看下面的日志')
    install.step = '自检'
    const check = await runProcess(venvPython, ['-c', 'import torch, qwen_tts; print("torch", torch.__version__, "cuda", torch.cuda.is_available())'], { timeout: 120_000 })
    tailPush(install, String(check.stdout || check.stderr || ''))
    if (check.status !== 0) throw new Error('装完了但导入失败，看下面的日志')
  }

  function startInstall(opts) {
    if (install.state === 'running') return { ok: true, already: true }
    install.state = 'running'
    install.step = '准备'
    install.startedAt = new Date().toISOString()
    install.endedAt = null
    doInstall(opts).then(() => {
      install.state = 'ok'
      install.step = '装好了'
    }).catch((error) => {
      install.state = disposed ? 'idle' : 'error'
      install.step = String((error && error.message) || error)
    }).finally(() => { install.endedAt = new Date().toISOString() })
    return { ok: true }
  }

  async function probeHealth(port) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3000) })
      return res.ok ? await res.json() : null
    } catch {
      return null
    }
  }

  function start({ model, source = 'modelscope', device = 'auto', port = 8077, host = '127.0.0.1' } = {}) {
    if (server.child) return { ok: true, already: true }
    if (!existsSync(venvPython)) return { ok: false, error: '还没装本地 Qwen3-TTS 环境；先点「安装环境」' }
    const p = Math.max(1024, Math.min(65535, Number(port) || 8077))
    const args = [SERVER_SCRIPT, '--model', String(model || QWEN3_MODELS[0].id), '--source', String(source), '--models-dir', join(root, 'models'),
      '--device', String(device || 'auto'), '--port', String(p), '--host', host === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1']
    let child
    try {
      child = spawn(venvPython, args, { env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch (error) {
      server.state = 'error'
      server.error = String(error.message || error)
      return { ok: false, error: server.error }
    }
    server.child = child
    server.port = p
    server.log = ''
    server.error = ''
    server.health = null
    server.state = 'starting'
    server.startedAt = new Date().toISOString()
    child.stdout.on('data', (c) => tailPush(server, c))
    child.stderr.on('data', (c) => {
      tailPush(server, c)
      const s = c.toString('utf8')
      if (/就绪：/.test(s)) server.state = 'ready'
      else if (/开始加载模型|ModelScope 下载|加载 /.test(s) && server.state !== 'ready') server.state = 'loading'
    })
    child.on('error', (error) => { server.state = 'error'; server.error = String(error.message || error); server.child = null })
    child.on('close', (code) => {
      server.child = null
      if (server.state !== 'stopping') {
        server.state = code === 0 ? 'stopped' : 'error'
        if (code !== 0) server.error = code === 3 ? '模型加载失败（看日志）' : code === 4 ? '端口被占用，换一个端口' : '服务退出了（代码 ' + code + '）'
      } else server.state = 'stopped'
    })
    return { ok: true }
  }

  function stop() {
    const child = server.child
    if (!child) { server.state = 'stopped'; return { ok: true } }
    server.state = 'stopping'
    try { child.kill() } catch { /* ignore */ }
    setTimeout(() => { if (server.child === child) { try { child.kill('SIGKILL') } catch { /* ignore */ } } }, 4000)
    return { ok: true }
  }

  async function status() {
    if (server.child && server.port) {
      const health = await probeHealth(server.port)
      if (health) {
        server.health = health
        if (health.ok) server.state = 'ready'
        else if (health.loading && server.state === 'starting') server.state = 'loading'
      }
    }
    return {
      installed: existsSync(venvPython),
      venv,
      install: { state: install.state, step: install.step, log: install.log, startedAt: install.startedAt, endedAt: install.endedAt },
      server: { state: server.state, port: server.port, error: server.error, log: server.log, health: server.health, startedAt: server.startedAt },
      models: QWEN3_MODELS,
      speakers: QWEN3_SPEAKERS,
    }
  }

  function dispose() {
    disposed = true
    try { if (install.child) install.child.kill() } catch { /* ignore */ }
    stop()
  }

  return { startInstall, start, stop, status, dispose, isRunning: () => Boolean(server.child), venvPython }
}
