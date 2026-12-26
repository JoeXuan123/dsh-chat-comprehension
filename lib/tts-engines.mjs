/**
 * tts-engines.mjs —— 统一的 5 引擎本地语音大模型托管层（自动配 CUDA / PyTorch / 镜像 / 启停 / 体检）。
 *
 * 支持的本地托管引擎（每个引擎拥有独立虚拟环境，互不冲突）：
 *   1. qwen3-local  —— 插件内置 Qwen3-TTS 小服务（Win / Mac / Linux，CUDA / MPS / CPU）
 *   2. qwen3-vllm   —— vLLM-Omni 托管 Qwen3-TTS（Linux + NVIDIA CUDA，高并发最快）
 *   3. cosyvoice    —— FunAudioLLM/CosyVoice FastAPI 服务（Win / Linux，中英日方言与情感自然）
 *   4. fish-speech  —— FishAudio/Fish-Speech（OpenAudio-S1-Mini / 1.5，表现力强）
 *   5. gpt-sovits   —— RVC-Boss/GPT-SoVITS api_v2（二次元/角色克隆音色还原度极高）
 *
 * 傻瓜式设计原则：
 *   - 自动探测显卡与驱动 CUDA 版本 → 自动匹配 PyTorch cu128/cu126/cu124/cu121/cu118/mps/cpu
 *   - 自动测速国内镜像（PyPI、PyTorch、ModelScope、HF-Mirror、GitHub 加速）并逐个回退
 *   - 单引擎互斥保护：启动新引擎时自动停止其它正在占显存/内存的托管引擎，防爆内存
 *   - 支持一键取消安装、查看实时日志、自动自检 `torch.cuda.is_available()`
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ensureUv } from '../vendor/dsh-bili-scroll/lib/uvfetch.mjs'
import { PIP_MIRRORS, pickPipMirror } from './net.mjs'
import { QWEN3_MODELS, QWEN3_SPEAKERS } from './qwen3-local.mjs'
import { pickTorchIndex, probeHardware, selectTorchWheel } from './cuda-env.mjs'
import { findFfmpeg } from './tts-local.mjs'

const QWEN3_SERVER_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'qwen3_tts_server.py')
const LOG_TAIL = 16_000

const GITHUB_PROXIES = [
  'https://ghfast.top/',
  'https://gh-proxy.com/',
  '',
]

export const LOCAL_ENGINE_IDS = ['qwen3-local', 'qwen3-vllm', 'cosyvoice', 'fish-speech', 'gpt-sovits']

export const LOCAL_ENGINE_SPECS = {
  'qwen3-local': {
    id: 'qwen3-local',
    name: 'Qwen3-TTS（插件内置小服务）',
    shortName: 'Qwen3-TTS',
    defaultPort: 8077,
    apiSuffix: '/v1',
    pythonVersion: '3.12',
    needsGit: false,
    supportsClone: true,
    defaultModel: QWEN3_MODELS[0].id,
    models: QWEN3_MODELS,
    speakers: QWEN3_SPEAKERS,
    defaultSampleRate: 24000,
    healthPaths: ['/health'],
    description: '最省心的全平台本地方案（Win/Mac/Linux，支持 CUDA/MPS/CPU），零配置即可内置音色或 3 秒音色克隆。',
  },
  'qwen3-vllm': {
    id: 'qwen3-vllm',
    name: 'vLLM-Omni（Qwen3-TTS 高速版）',
    shortName: 'vLLM-Omni',
    defaultPort: 8000,
    apiSuffix: '/v1',
    pythonVersion: '3.12',
    needsGit: false,
    supportsClone: true,
    linuxOnly: true,
    cudaRequired: true,
    defaultModel: 'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice',
    models: QWEN3_MODELS,
    speakers: QWEN3_SPEAKERS.map((s) => s.toLowerCase()),
    defaultSampleRate: 24000,
    healthPaths: ['/health', '/v1/models'],
    description: 'vLLM-Omni 引擎，仅限 Linux + NVIDIA GPU（CUDA 12.1+），显存充足时吞吐和首字延迟最优。',
  },
  cosyvoice: {
    id: 'cosyvoice',
    name: 'CosyVoice（阿里通义自然语音）',
    shortName: 'CosyVoice',
    defaultPort: 50000,
    apiSuffix: '',
    pythonVersion: '3.10',
    needsGit: true,
    repoUrl: 'https://github.com/FunAudioLLM/CosyVoice.git',
    supportsClone: true,
    defaultModel: 'iic/CosyVoice2-0.5B',
    models: [
      { id: 'iic/CosyVoice2-0.5B', name: 'CosyVoice2-0.5B（推荐：零样本克隆 + 情感/方言指令，24kHz）', task: 'zero_shot', size: '约 2 GB', sampleRate: 24000 },
      { id: 'iic/CosyVoice-300M-SFT', name: 'CosyVoice-300M-SFT（内置中文女/男等音色，显存最省，22kHz）', task: 'sft', size: '约 1.5 GB', sampleRate: 22050 },
      { id: 'iic/CosyVoice-300M', name: 'CosyVoice-300M（零样本克隆轻量版，22kHz）', task: 'zero_shot', size: '约 1.5 GB', sampleRate: 22050 },
    ],
    speakers: ['中文女', '中文男', '日语男', '粤语女', '英文女', '英文男', '韩语女'],
    defaultSampleRate: 24000,
    healthPaths: ['/openapi.json', '/docs'],
    description: '自然度与方言/情感控制极强；选 CosyVoice2-0.5B 配合「角色声音」可零样本克隆，选 300M-SFT 可直接用内置音色。',
  },
  'fish-speech': {
    id: 'fish-speech',
    name: 'Fish-Speech（OpenAudio-S1 / 1.5）',
    shortName: 'Fish-Speech',
    defaultPort: 8080,
    apiSuffix: '',
    pythonVersion: '3.12',
    needsGit: true,
    repoUrl: 'https://github.com/fishaudio/fish-speech.git',
    supportsClone: true,
    defaultModel: 'fishaudio/fish-speech-1.5',
    models: [
      { id: 'fishaudio/fish-speech-1.5', name: 'Fish-Speech 1.5（开源稳定，情感起伏强，中英日）', task: 'clone', size: '约 2.5 GB', decoder: 'firefly-gan-vq-fsq-8x1024-21hz-generator.pth', decoderConfig: 'firefly_gan_vq' },
      { id: 'fishaudio/openaudio-s1-mini', name: 'OpenAudio-S1-Mini（新一代，情绪与笑声/叹气更逼真）', task: 'clone', size: '约 2 GB', decoder: 'codec.pth', decoderConfig: 'modded_dac_vq' },
    ],
    speakers: [],
    defaultSampleRate: 44100,
    healthPaths: ['/v1/health', '/docs'],
    description: '多语种情感表达很出色，支持传入参考音频直接克隆（也可留空用默认音色）。',
  },
  'gpt-sovits': {
    id: 'gpt-sovits',
    name: 'GPT-SoVITS（api_v2 角色克隆）',
    shortName: 'GPT-SoVITS',
    defaultPort: 9880,
    apiSuffix: '',
    pythonVersion: '3.10',
    needsGit: true,
    repoUrl: 'https://github.com/RVC-Boss/GPT-SoVITS.git',
    supportsClone: true,
    defaultModel: 'v2',
    models: [
      { id: 'v2', name: 'GPT-SoVITS v2 通用预训练底模（中/英/日/韩/粤零样本克隆）', task: 'clone', size: '约 3 GB' },
      { id: 'v2Pro', name: 'GPT-SoVITS v2Pro 增强底模（更高保真，显存略增）', task: 'clone', size: '约 3.5 GB' },
    ],
    speakers: [],
    defaultSampleRate: 32000,
    healthPaths: ['/openapi.json', '/docs'],
    description: '角色声音与二次元音色克隆口碑最好；可在「角色声音」上传 5 秒人声直接克隆，也可指定自训 GPT / SoVITS 权重。',
  },
}

function tailPush(target, chunk) {
  const s = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
  target.log = (target.log + s).slice(-LOG_TAIL)
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null) return
  const pid = child.pid
  try {
    if (process.platform === 'win32' && pid) {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {})
    } else if (process.platform !== 'win32' && pid) {
      // POSIX 进程组终止：连同子进程（uv/python/vllm worker）一起停止，避免遗留孤儿占用端口与显存
      try { process.kill(-pid, 'SIGTERM') } catch { /* group already gone */ }
    }
    child.kill('SIGTERM')
  } catch { /* ignore */ }
  const ref = child
  const timer = setTimeout(() => {
    try {
      if (ref.exitCode === null) {
        if (process.platform !== 'win32' && pid) {
          try { process.kill(-pid, 'SIGKILL') } catch { /* group already gone */ }
        }
        ref.kill('SIGKILL')
      }
    } catch { /* ignore */ }
  }, 4000)
  if (typeof timer.unref === 'function') timer.unref()
}

function waitChildExit(child, timeoutMs = 4000) {
  if (!child || child.exitCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      child.off('close', finish)
      child.off('exit', finish)
      resolve()
    }
    const timer = setTimeout(finish, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    child.once('close', finish)
    child.once('exit', finish)
  })
}

function engineRoot(home, id) {
  // qwen3-local 沿用 $DSH_HOME/tts-qwen3 路径，老用户零迁移
  if (id === 'qwen3-local') return join(home, 'tts-qwen3')
  return join(home, 'tts-engines', id)
}

function venvPythonOf(root) {
  return join(root, '.venv', ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']))
}

function venvBinOf(root, name) {
  const win = process.platform === 'win32'
  return join(root, '.venv', win ? 'Scripts' : 'bin', win ? name + '.exe' : name)
}

export function engineBaseUrl(id, port) {
  const spec = LOCAL_ENGINE_SPECS[id]
  if (!spec) return ''
  const p = Math.max(1024, Math.min(65535, Number(port) || spec.defaultPort))
  return `http://127.0.0.1:${p}${spec.apiSuffix || ''}`
}

/** 根据引擎和目录构造过滤后的 requirements.txt（去掉会覆盖我们已配 CUDA PyTorch 或平台不兼容的包）。 */
export function filterRequirements(rawText, { dropPackages = [] } = {}) {
  const drop = new Set(['torch', 'torchaudio', 'torchvision', 'triton', 'tensorrt', 'tensorrt-cu12', 'tensorrt-cu12-bindings', 'tensorrt-cu12-libs', 'deepspeed', ...dropPackages.map((s) => s.toLowerCase())])
  const out = []
  for (const rawLine of String(rawText || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (/^--?(extra-index-url|index-url|find-links)\b/i.test(line)) continue
    const pkg = line.split(/[=<>!~;\[@\s]/)[0].trim().toLowerCase()
    if (drop.has(pkg)) continue
    out.push(line)
  }
  return out.join('\n') + '\n'
}

/** 构造启动参数与环境变量（纯函数，便于测试）。 */
export function buildEngineStartPlan({ id, home, options = {}, hw = null }) {
  const spec = LOCAL_ENGINE_SPECS[id]
  if (!spec) throw new Error('未知本地语音引擎：' + id)
  const root = engineRoot(home, id)
  const py = venvPythonOf(root)
  const repo = join(root, 'repo')
  const modelsDir = join(root, 'models')
  const port = Math.max(1024, Math.min(65535, Number(options.port) || spec.defaultPort))
  const host = options.host === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1'
  const model = String(options.model || spec.defaultModel).trim()
  const source = ['modelscope', 'huggingface', 'hf-mirror'].includes(options.source) ? options.source : 'modelscope'
  const device = ['auto', 'cuda', 'mps', 'cpu'].includes(options.device) ? options.device : 'auto'
  const baseEnv = {
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    ...(source === 'hf-mirror' ? { HF_ENDPOINT: 'https://hf-mirror.com' } : {}),
  }
  const ff = findFfmpeg(home)
  if (ff) {
    const ffDir = dirname(ff)
    const curPath = String(process.env.PATH || process.env.Path || '')
    baseEnv.PATH = ffDir + delimiter + curPath
    if (process.platform === 'win32') baseEnv.Path = baseEnv.PATH
  }

  if (id === 'qwen3-local') {
    const args = [
      QWEN3_SERVER_SCRIPT,
      '--model', model,
      '--source', source,
      '--models-dir', modelsDir,
      '--voices-dir', join(home, 'tts-qwen3', 'voices'),
      '--device', device,
      '--port', String(port),
      '--host', host,
    ]
    const env = {
      ...baseEnv,
      ...(options.apiKey ? { QWEN3_TTS_API_KEY: String(options.apiKey) } : {}),
    }
    return { cmd: py, args, cwd: root, env, port, host, model }
  }

  if (id === 'qwen3-vllm') {
    const vllmBin = venvBinOf(root, 'vllm')
    const shortName = model.split('/').pop()
    const localModelDir = join(modelsDir, shortName)
    const modelArg = existsSync(localModelDir) ? localModelDir : model
    const maxVramGb = hw && Array.isArray(hw.gpus) ? hw.gpus.reduce((m, g) => Math.max(m, Number(g.vramTotalGb) || 0), 0) : 0
    const util = maxVramGb > 0 && maxVramGb < 12 ? '0.75' : '0.85'
    const cmd = existsSync(vllmBin) ? vllmBin : py
    const args = existsSync(vllmBin)
      ? ['serve', modelArg, '--omni', '--host', host, '--port', String(port), '--gpu-memory-utilization', util]
      : ['-m', 'vllm.entrypoints.openai.api_server', '--model', modelArg, '--omni', '--host', host, '--port', String(port), '--gpu-memory-utilization', util]
    return { cmd, args, cwd: root, env: baseEnv, port, host, model }
  }

  if (id === 'cosyvoice') {
    const shortName = model.split('/').pop()
    const localModelDir = join(modelsDir, shortName)
    const serverScript = join(repo, 'runtime', 'python', 'fastapi', 'server.py')
    const matchaDir = join(repo, 'third_party', 'Matcha-TTS')
    const env = {
      ...baseEnv,
      PYTHONPATH: [repo, matchaDir, process.env.PYTHONPATH || ''].filter(Boolean).join(delimiter),
      ...(device === 'cpu' ? { CUDA_VISIBLE_DEVICES: '' } : {}),
    }
    const args = [serverScript, '--port', String(port), '--model_dir', existsSync(localModelDir) ? localModelDir : model]
    return { cmd: py, args, cwd: repo, env, port, host, model }
  }

  if (id === 'fish-speech') {
    const shortName = model.split('/').pop()
    const ckptDir = (isAbsolute(model) && existsSync(model)) ? model : join(modelsDir, shortName)
    const modelMeta = spec.models.find((m) => m.id === model) || spec.models[0]
    let decoderFile = join(ckptDir, modelMeta.decoder || 'codec.pth')
    let decoderConfig = modelMeta.decoderConfig || 'modded_dac_vq'
    if (existsSync(ckptDir)) {
      if (existsSync(join(ckptDir, 'codec.pth'))) {
        decoderFile = join(ckptDir, 'codec.pth')
        decoderConfig = 'modded_dac_vq'
      } else if (existsSync(join(ckptDir, 'firefly-gan-vq-fsq-8x1024-21hz-generator.pth'))) {
        decoderFile = join(ckptDir, 'firefly-gan-vq-fsq-8x1024-21hz-generator.pth')
        decoderConfig = 'firefly_gan_vq'
      }
    }
    const apiScript = join(repo, 'tools', 'api_server.py')
    const args = [
      apiScript,
      '--listen', `${host}:${port}`,
      '--llama-checkpoint-path', ckptDir,
      '--decoder-checkpoint-path', decoderFile,
      '--decoder-config-name', decoderConfig,
    ]
    if (device === 'cpu') args.push('--device', 'cpu')
    else if (device === 'mps') args.push('--device', 'mps')
    else if (device === 'cuda') args.push('--device', 'cuda')
    return { cmd: py, args, cwd: repo, env: baseEnv, port, host, model }
  }

  if (id === 'gpt-sovits') {
    const apiScript = join(repo, 'api_v2.py')
    const args = [apiScript, '-a', host, '-p', String(port)]
    const customConf = join(root, 'tts_infer.yaml')
    const baseConf = join(repo, 'GPT_SoVITS', 'configs', 'tts_infer.yaml')
    const cleanWeight = (p) => {
      const s = String(p || '').trim()
      if (!s || /[\r\n\0]/.test(s) || !isAbsolute(s)) return ''
      return s
    }
    const gpt = cleanWeight(options.gptWeights)
    const sovits = cleanWeight(options.sovitsWeights)
    if (existsSync(baseConf)) {
      // 每次启动都从干净的 repo 模板重建 tts_infer.yaml，避免上次启动残留的自定义权重或设备配置污染本次启动
      try {
        const useCuda = device === 'cuda' || (device === 'auto' && Boolean(hw && Array.isArray(hw.gpus) && hw.gpus.length > 0))
        let text = readFileSync(baseConf, 'utf8')
        text = text.replace(/is_half:\s*(true|false)/gi, `is_half: ${useCuda ? 'true' : 'false'}`)
        text = text.replace(/device:\s*(cuda|cpu|mps)/gi, `device: ${useCuda ? 'cuda' : 'cpu'}`)
        if (gpt) text = text.replace(/(t2s_weights_path:\s*).*/i, (_, prefix) => prefix + JSON.stringify(gpt))
        if (sovits) text = text.replace(/(vits_weights_path:\s*).*/i, (_, prefix) => prefix + JSON.stringify(sovits))
        writeFileSync(customConf, text, 'utf8')
      } catch { /* ignore */ }
    } else if (!gpt && !sovits && existsSync(customConf)) {
      try { rmSync(customConf, { force: true }) } catch { /* ignore */ }
    }
    if (existsSync(customConf)) args.push('-c', customConf)
    const env = {
      ...baseEnv,
      PYTHONPATH: [repo, join(repo, 'GPT_SoVITS'), process.env.PYTHONPATH || ''].filter(Boolean).join(delimiter),
      ...(device === 'cpu' ? { CUDA_VISIBLE_DEVICES: '', is_half: 'False' } : {}),
    }
    return { cmd: py, args, cwd: repo, env, port, host, model }
  }

  throw new Error('不支持的本地引擎：' + id)
}

/** 创建统一的本地语音引擎管理器（同时兼容旧的 qwen3-local 接口）。 */
export function createLocalTtsHub({ home, runProcess }) {
  let disposed = false
  const states = new Map()

  for (const id of LOCAL_ENGINE_IDS) {
    states.set(id, {
      install: { state: 'idle', step: '', log: '', startedAt: null, endedAt: null, child: null, cancelled: false, torchTag: '', runId: 0, activeRun: null, activePromise: null },
      server: { state: 'stopped', log: '', child: null, port: LOCAL_ENGINE_SPECS[id].defaultPort, host: '127.0.0.1', model: LOCAL_ENGINE_SPECS[id].defaultModel, apiKey: '', startedAt: null, health: null, error: '', startSeq: 0, starting: false },
    })
  }

  function runStreaming(st, cmd, args, { cwd, env = {}, timeout = 60 * 60_000, run = null } = {}) {
    return new Promise((resolve) => {
      const isCancelled = () => disposed || (run ? run.cancelled : st.install.cancelled)
      if (isCancelled()) { resolve({ status: -2, cancelled: true }); return }
      let child
      try {
        child = spawn(cmd, args, {
          cwd,
          env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', ...env },
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
        })
      } catch (error) {
        resolve({ status: null, error })
        return
      }
      if (run) run.child = child
      st.install.child = child
      const timer = setTimeout(() => killProcessTree(child), timeout)
      if (typeof timer.unref === 'function') timer.unref()
      child.stdout?.on('data', (c) => { if (!run || st.install.runId === run.id) tailPush(st.install, c) })
      child.stderr?.on('data', (c) => { if (!run || st.install.runId === run.id) tailPush(st.install, c) })
      child.on('error', (error) => {
        clearTimeout(timer)
        if (run && run.child === child) run.child = null
        if (st.install.child === child) st.install.child = null
        resolve({ status: null, error, cancelled: isCancelled() })
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (run && run.child === child) run.child = null
        if (st.install.child === child) st.install.child = null
        resolve({ status: code, error: null, cancelled: isCancelled() })
      })
    })
  }

  async function resolveUv(st) {
    const win = process.platform === 'win32'
    const exe = win ? 'uv.exe' : 'uv'
    const binDir = join(home, 'companion', 'bin')
    const candidates = [
      join(binDir, exe),
      join(homedir(), '.local', 'bin', exe),
      exe,
    ]
    for (const cmd of candidates) {
      if ((cmd.includes('/') || cmd.includes('\\')) && !existsSync(cmd)) continue
      const r = await runProcess(cmd, ['--version'], { timeout: 5000 })
      if (r.status === 0) return cmd
    }
    st.install.step = '自动下载 uv（Python 环境工具）'
    tailPush(st.install, '本机没找到 uv，正在自动下载单文件 uv 到 ' + binDir + ' …\n')
    const got = await ensureUv({ dir: binDir, log: (m) => tailPush(st.install, m + '\n') })
    return typeof got === 'string' ? got : (got && (got.cmd || got.path)) || ''
  }

  async function cloneRepoWithMirrors(st, repoUrl, destDir, { submodules = false, run = null } = {}) {
    if (existsSync(join(destDir, '.git'))) {
      tailPush(st.install, `源码目录已存在：${destDir}（跳过克隆）\n`)
      return true
    }
    rmSync(destDir, { recursive: true, force: true })
    for (const prefix of GITHUB_PROXIES) {
      if ((run ? run.cancelled : st.install.cancelled) || disposed) return false
      const url = prefix ? prefix + repoUrl : repoUrl
      tailPush(st.install, `克隆源码：${url}\n`)
      const args = ['clone', '--depth', '1']
      if (submodules) args.push('--recursive', '--shallow-submodules')
      args.push(url, destDir)
      const r = await runStreaming(st, 'git', args, { cwd: dirname(destDir), timeout: 20 * 60_000, run })
      if (r.cancelled) return false
      if (r.status === 0 && existsSync(destDir)) return true
      rmSync(destDir, { recursive: true, force: true })
      tailPush(st.install, `此镜像克隆失败，切换下一个源…\n`)
    }
    return false
  }

  async function ensureModelDownloaded(st, py, { modelId, targetDir, source = 'modelscope', extraEnv = {}, run = null }) {
    if (!modelId || existsSync(join(targetDir, '.dsh-model-ready'))) return true
    mkdirSync(targetDir, { recursive: true })
    if (source === 'modelscope') {
      const code = [
        'import sys',
        'from modelscope import snapshot_download',
        'snapshot_download(sys.argv[1], local_dir=sys.argv[2])',
        'print("MODEL_OK")',
      ].join('\n')
      const r = await runStreaming(st, py, ['-c', code, modelId, targetDir], { cwd: dirname(targetDir), env: extraEnv, timeout: 60 * 60_000, run })
      if (r.cancelled) return false
      if (r.status === 0) {
        writeFileSync(join(targetDir, '.dsh-model-ready'), modelId + '\n', 'utf8')
        return true
      }
      tailPush(st.install, 'ModelScope 下载失败，尝试 HF-Mirror 兜底…\n')
    }
    const hfEnv = { ...extraEnv, ...(source !== 'huggingface' ? { HF_ENDPOINT: 'https://hf-mirror.com' } : {}) }
    const code = [
      'import sys',
      'from huggingface_hub import snapshot_download',
      'snapshot_download(repo_id=sys.argv[1], local_dir=sys.argv[2])',
      'print("MODEL_OK")',
    ].join('\n')
    const r = await runStreaming(st, py, ['-c', code, modelId, targetDir], { cwd: dirname(targetDir), env: hfEnv, timeout: 60 * 60_000, run })
    if (r.cancelled) return false
    if (r.status === 0) {
      writeFileSync(join(targetDir, '.dsh-model-ready'), modelId + '\n', 'utf8')
      return true
    }
    return false
  }

  function writeGptSovitsConfig(root, repo, { device, model = 'v2' } = {}) {
    const isHalf = device === 'cuda'
    const baseCfgPath = join(repo, 'GPT_SoVITS', 'configs', 'tts_infer.yaml')
    if (!existsSync(baseCfgPath)) return
    try {
      let text = readFileSync(baseCfgPath, 'utf8')
      text = text.replace(/is_half:\s*(true|false)/gi, `is_half: ${isHalf ? 'true' : 'false'}`)
      text = text.replace(/device:\s*cuda/gi, `device: ${device === 'cuda' ? 'cuda' : 'cpu'}`)
      writeFileSync(join(root, 'tts_infer.yaml'), text, 'utf8')
    } catch { /* ignore */ }
  }

  async function doInstall(id, opts = {}, run = null, prevPromise = null) {
    const spec = LOCAL_ENGINE_SPECS[id]
    const st = states.get(id)
    const root = engineRoot(home, id)
    const venv = join(root, '.venv')
    const py = venvPythonOf(root)
    const repo = join(root, 'repo')
    const modelsDir = join(root, 'models')
    const checkCancelled = () => { if ((run ? run.cancelled : st.install.cancelled) || disposed) throw new Error('已取消安装') }
    if (prevPromise) {
      st.install.step = '等待上次取消的安装清理完成'
      await prevPromise.catch(() => {})
      checkCancelled()
    }
    st.install.log = ''

    // ① 硬件与前置检查
    st.install.step = '体检显卡 / CUDA / 磁盘与前置工具'
    const hw = await probeHardware({ home, runProcess, force: true })
    checkCancelled()
    if (spec.linuxOnly && hw.platform !== 'linux') {
      throw new Error(`${spec.name} 官方仅支持 Linux + NVIDIA 显卡；当前系统是 ${hw.platform}，请改选「Qwen3-TTS（插件内置小服务）」`)
    }
    if (spec.cudaRequired && hw.gpus.length === 0) {
      throw new Error(`${spec.name} 需要 NVIDIA 显卡与 CUDA 驱动，当前机器未检测到 NVIDIA 显卡`)
    }
    if (spec.needsGit && !hw.tools.git) {
      throw new Error(`安装 ${spec.shortName} 需要 Git；请先装 Git（${hw.platform === 'win32' ? 'winget install Git.Git' : hw.platform === 'darwin' ? 'xcode-select --install' : 'sudo apt install -y git'}）`)
    }
    if (hw.platform === 'win32' && hw.tools.vcRedist === false) {
      throw new Error('Windows 缺少 Visual C++ 运行库（vcruntime140.dll），PyTorch 无法加载；请先安装 VC++ Redistributable 2015-2022')
    }
    const suit = hw.engines && hw.engines[id]
    const minDiskGb = Math.max(4, Number(suit && suit.minDiskGb) || 4)
    if (hw.freeDiskGb > 0 && hw.freeDiskGb < minDiskGb) {
      throw new Error(`磁盘剩余空间不足（仅 ${hw.freeDiskGb} GB，安装 ${spec.shortName} 至少需要 ${minDiskGb} GB）`)
    }

    const desiredDevice = ['auto', 'cuda', 'mps', 'cpu'].includes(opts.device) ? opts.device : 'auto'
    let wheel = selectTorchWheel({
      platform: hw.platform,
      arch: hw.arch,
      gpus: hw.gpus,
      driverCuda: hw.driverCuda,
      desiredDevice,
    })
    // 允许高级用户手动覆盖 CUDA 轮子标签（cu128/cu126/cu124/cu121/cu118/cpu）
    const overrideTag = String(opts.cudaTag || '').trim().toLowerCase()
    if (['cu128', 'cu126', 'cu124', 'cu121', 'cu118', 'cpu'].includes(overrideTag)) {
      const official = `https://download.pytorch.org/whl/${overrideTag}`
      wheel = {
        ...wheel,
        tag: overrideTag,
        device: overrideTag === 'cpu' ? 'cpu' : 'cuda',
        label: overrideTag === 'cpu' ? 'CPU 版（手动指定）' : `NVIDIA CUDA (${overrideTag.toUpperCase()} · 手动指定)`,
        officialIndex: official,
        mirrorIndexes: [
          { label: `阿里云 PyTorch 镜像 (${overrideTag})`, url: `https://mirrors.aliyun.com/pytorch-wheels/${overrideTag}` },
          { label: `上海交大 PyTorch 镜像 (${overrideTag})`, url: `https://mirror.sjtu.edu.cn/pytorch-wheels/${overrideTag}` },
          { label: `PyTorch 官方源 (${overrideTag})`, url: official },
        ],
      }
    }
    st.install.torchTag = wheel.tag
    tailPush(st.install, `=== ${spec.name} 自动安装 ===\n`)
    tailPush(st.install, `系统：${hw.platform} ${hw.arch} | 内存：${hw.ramGb} GB | 剩余磁盘：${hw.freeDiskGb} GB\n`)
    tailPush(st.install, `显卡：${hw.gpus.length ? hw.gpus.map((g) => `${g.name} (${g.vramTotalGb} GB, 驱动 ${g.driver})`).join(' / ') : '无 NVIDIA 显卡'}${hw.driverCuda ? ' | 驱动 CUDA ' + hw.driverCuda.raw : ''}\n`)
    tailPush(st.install, `PyTorch 方案：${wheel.label}\n${wheel.advice}\n`)

    mkdirSync(root, { recursive: true })
    mkdirSync(modelsDir, { recursive: true })

    // ② 准备 uv 与国内镜像测速
    const uv = await resolveUv(st)
    checkCancelled()
    st.install.step = '测速挑选最快的 PyPI 与 PyTorch 镜像'
    const customMirror = /^https?:\/\//i.test(String(opts.pipIndex || '').trim()) ? String(opts.pipIndex).trim() : ''
    const pickedPip = customMirror
      ? { url: customMirror, label: '自定义镜像', kbps: 0 }
      : await pickPipMirror({ log: (m) => tailPush(st.install, m + '\n') })
    checkCancelled()
    const pipOrder = [pickedPip.url, ...PIP_MIRRORS.map((m) => m.url).filter((u) => u !== pickedPip.url)]
    const pickedTorch = await pickTorchIndex(wheel, { log: (m) => tailPush(st.install, m + '\n') })
    checkCancelled()
    tailPush(st.install, `PyPI 镜像：${pickedPip.label} (${pickedPip.url})\nPyTorch 源：${pickedTorch.label}${pickedTorch.url ? ' (' + pickedTorch.url + ')' : ''}\n`)

    // ③ 建独立 venv
    if (!existsSync(py)) {
      st.install.step = `创建独立 Python ${spec.pythonVersion} 环境`
      let r
      if (uv) {
        r = await runStreaming(st, uv, ['venv', '--seed', '--python', spec.pythonVersion, venv], { cwd: root, timeout: 15 * 60_000, run })
        if (r.status !== 0 && !r.cancelled) {
          tailPush(st.install, `指定 Python ${spec.pythonVersion} 失败，改用默认 Python 版本建环境…\n`)
          r = await runStreaming(st, uv, ['venv', '--seed', venv], { cwd: root, timeout: 15 * 60_000, run })
        }
      } else {
        r = await runStreaming(st, process.platform === 'win32' ? 'py' : 'python3', [...(process.platform === 'win32' ? ['-3'] : []), '-m', 'venv', venv], { cwd: root, timeout: 10 * 60_000, run })
      }
      if (r.cancelled) throw new Error('已取消安装')
      if (r.status !== 0) throw new Error('创建 Python 虚拟环境失败，请看下方日志')
    }

    const pipInstall = async (pkgs, { indexUrl = '', extraIndexUrl = '' } = {}) => {
      const runOne = async (idx) => {
        const baseArgs = uv ? ['pip', 'install', '--python', py] : ['-m', 'pip', 'install']
        const args = [...baseArgs]
        if (idx) args.push('--index-url', idx)
        if (extraIndexUrl) args.push('--extra-index-url', extraIndexUrl)
        args.push(...pkgs)
        return runStreaming(st, uv || py, args, { cwd: root, run })
      }
      if (indexUrl) {
        const r = await runOne(indexUrl)
        if (r.status === 0 || r.cancelled) return r
        // 若是 PyTorch 镜像失败，回退 PyTorch 官方源
        if (wheel.officialIndex && indexUrl !== wheel.officialIndex) {
          tailPush(st.install, '镜像装 PyTorch 失败，自动切换官方 PyTorch 源重试…\n')
          return runOne(wheel.officialIndex)
        }
        return r
      }
      let last = { status: -1 }
      for (const idx of pipOrder) {
        last = await runOne(idx)
        if (last.status === 0 || last.cancelled) return last
        tailPush(st.install, '该 PyPI 镜像失败，换下一个源重试…\n')
      }
      return last
    }

    // ④ 安装匹配的 PyTorch（CUDA / MPS / CPU）：优先仅使用 PyTorch 轮子源，防止 PyPI 高版本 CPU 轮子覆盖 CUDA 轮子
    st.install.step = `安装 PyTorch（${wheel.label}，文件较大请耐心等待）`
    const torchPkgs = id === 'gpt-sovits' ? ['torch', 'torchaudio', 'torchvision'] : ['torch', 'torchaudio']
    let rTorch = await pipInstall(torchPkgs, {
      indexUrl: pickedTorch.url || pickedPip.url,
      extraIndexUrl: '',
    })
    if (rTorch.status !== 0 && !rTorch.cancelled && pickedTorch.url) {
      tailPush(st.install, '纯 PyTorch 源缺少间接依赖，补充 PyPI 辅助源重试…\n')
      rTorch = await pipInstall(torchPkgs, {
        indexUrl: pickedTorch.url,
        extraIndexUrl: pickedPip.url,
      })
    }
    if (rTorch.cancelled) throw new Error('已取消安装')
    if (rTorch.status !== 0) throw new Error('安装 PyTorch 失败（可能是网络中断或磁盘不足），可重新点一键安装续传')
    if (wheel.device === 'cuda') {
      const cudaCheck = await runProcess(py, ['-c', 'import torch, sys; print("torch", torch.__version__, "cuda_build", torch.version.cuda); sys.exit(0 if torch.version.cuda else 2)'], { timeout: 60_000 })
      tailPush(st.install, String(cudaCheck.stdout || cudaCheck.stderr || ''))
      if (cudaCheck.status === 2) throw new Error('装到了无 CUDA 的 CPU 版 PyTorch，请检查网络或切换 PyTorch CUDA 轮子版本后重试')
    }

    // ⑤ 按引擎安装专属依赖与模型
    const source = ['modelscope', 'huggingface', 'hf-mirror'].includes(opts.source) ? opts.source : 'modelscope'
    const chosenModel = String(opts.model || (suit && suit.recommendedModel) || spec.defaultModel).trim()

    if (id === 'qwen3-local') {
      st.install.step = '安装 qwen-tts 与 modelscope'
      const r = await pipInstall(['qwen-tts', 'modelscope', 'huggingface_hub', 'numpy'])
      if (r.cancelled) throw new Error('已取消安装')
      if (r.status !== 0) throw new Error('安装 qwen-tts 失败，请查看下方日志')
      st.install.step = 'CUDA / 模块自检'
      const check = await runProcess(py, ['-c', 'import torch, qwen_tts; print("torch", torch.__version__, "cuda", torch.cuda.is_available(), "device", torch.cuda.get_device_name(0) if torch.cuda.is_available() else "cpu")'], { timeout: 120_000 })
      tailPush(st.install, String(check.stdout || check.stderr || ''))
      if (check.status !== 0) throw new Error('环境装完但导入 qwen_tts 失败，请看日志')
    } else if (id === 'qwen3-vllm') {
      st.install.step = '安装 vLLM 与 vLLM-Omni'
      const r = await pipInstall(['vllm', 'vllm-omni', 'modelscope', 'huggingface_hub'])
      if (r.cancelled) throw new Error('已取消安装')
      if (r.status !== 0) throw new Error('安装 vllm / vllm-omni 失败，请看日志（确认 Linux + CUDA 12.1+）')
      st.install.step = '预下载模型权重（' + chosenModel.split('/').pop() + '）'
      await ensureModelDownloaded(st, py, { modelId: chosenModel, targetDir: join(modelsDir, chosenModel.split('/').pop()), source, run })
      checkCancelled()
      st.install.step = 'CUDA / vLLM 自检'
      const check = await runProcess(py, ['-c', 'import torch, vllm; print("torch", torch.__version__, "vllm", vllm.__version__, "cuda", torch.cuda.is_available())'], { timeout: 120_000 })
      tailPush(st.install, String(check.stdout || check.stderr || ''))
      if (check.status !== 0) throw new Error('vLLM 导入自检失败，请看日志')
    } else if (id === 'cosyvoice') {
      st.install.step = '拉取 CosyVoice 源码（含子模块）'
      const cloned = await cloneRepoWithMirrors(st, spec.repoUrl, repo, { submodules: true, run })
      checkCancelled()
      if (!cloned) throw new Error('拉取 CosyVoice 源码失败（检查网络与 Git）')
      st.install.step = '安装 CosyVoice 依赖（已自动过滤冲突包）'
      const reqPath = join(repo, 'requirements.txt')
      const filteredPath = join(root, 'requirements.filtered.txt')
      if (existsSync(reqPath)) {
        writeFileSync(filteredPath, filterRequirements(readFileSync(reqPath, 'utf8'), { dropPackages: ['onnxruntime-gpu'] }), 'utf8')
        const r = await pipInstall(['-r', filteredPath, 'fastapi', 'uvicorn', 'python-multipart', 'modelscope', 'huggingface_hub', wheel.device === 'cuda' ? 'onnxruntime-gpu' : 'onnxruntime'])
        if (r.cancelled) throw new Error('已取消安装')
        if (r.status !== 0) throw new Error('安装 CosyVoice 依赖失败，请看下方日志')
      }
      st.install.step = `下载模型 ${chosenModel.split('/').pop()}（首次需几分钟）`
      const okModel = await ensureModelDownloaded(st, py, { modelId: chosenModel, targetDir: join(modelsDir, chosenModel.split('/').pop()), source, run })
      checkCancelled()
      if (!okModel) throw new Error('下载 CosyVoice 模型失败，请检查网络后重试')
      st.install.step = 'CosyVoice 环境自检'
      const check = await runProcess(py, ['-c', 'import torch, fastapi, uvicorn; print("torch", torch.__version__, "cuda", torch.cuda.is_available())'], { timeout: 120_000 })
      tailPush(st.install, String(check.stdout || check.stderr || ''))
      if (check.status !== 0) throw new Error('CosyVoice 环境自检失败')
    } else if (id === 'fish-speech') {
      st.install.step = '拉取 Fish-Speech 源码'
      const cloned = await cloneRepoWithMirrors(st, spec.repoUrl, repo, { submodules: false, run })
      checkCancelled()
      if (!cloned) throw new Error('拉取 Fish-Speech 源码失败（检查网络与 Git）')
      st.install.step = '安装 Fish-Speech 依赖'
      const r = await pipInstall(['-e', repo, 'modelscope', 'huggingface_hub', 'uvicorn', 'fastapi'])
      if (r.cancelled) throw new Error('已取消安装')
      if (r.status !== 0) throw new Error('安装 Fish-Speech 依赖失败，请看下方日志')
      st.install.step = `下载模型 ${chosenModel.split('/').pop()}（首次需几分钟）`
      const okModel = await ensureModelDownloaded(st, py, { modelId: chosenModel, targetDir: join(modelsDir, chosenModel.split('/').pop()), source, run })
      checkCancelled()
      if (!okModel) throw new Error('下载 Fish-Speech 模型权重失败（若选 OpenAudio-S1-Mini 在 HF 需要授权，可切换 Fish-Speech 1.5 或用 ModelScope）')
      st.install.step = 'Fish-Speech 环境自检'
      const check = await runProcess(py, ['-c', 'import torch, fish_speech; print("torch", torch.__version__, "cuda", torch.cuda.is_available())'], { timeout: 120_000 })
      tailPush(st.install, String(check.stdout || check.stderr || ''))
      if (check.status !== 0) throw new Error('Fish-Speech 导入自检失败')
    } else if (id === 'gpt-sovits') {
      st.install.step = '拉取 GPT-SoVITS 源码'
      const cloned = await cloneRepoWithMirrors(st, spec.repoUrl, repo, { submodules: false, run })
      checkCancelled()
      if (!cloned) throw new Error('拉取 GPT-SoVITS 源码失败（检查网络与 Git）')
      st.install.step = '安装 GPT-SoVITS 依赖'
      const reqPath = join(repo, 'requirements.txt')
      const filteredPath = join(root, 'requirements.filtered.txt')
      if (existsSync(reqPath)) {
        writeFileSync(filteredPath, filterRequirements(readFileSync(reqPath, 'utf8')), 'utf8')
        const r = await pipInstall(['-r', filteredPath, 'modelscope', 'huggingface_hub', 'fastapi', 'uvicorn'])
        if (r.cancelled) throw new Error('已取消安装')
        if (r.status !== 0) throw new Error('安装 GPT-SoVITS 依赖失败，请看下方日志')
      }
      st.install.step = '下载 GPT-SoVITS 预训练底模（约 3 GB，首次较久）'
      const pretrainedDir = join(repo, 'GPT_SoVITS', 'pretrained_models')
      const okModel = await ensureModelDownloaded(st, py, { modelId: 'lj1995/GPT-SoVITS', targetDir: pretrainedDir, source, run })
      checkCancelled()
      if (!okModel) tailPush(st.install, '预训练底模自动下载未完全成功，启动前可重试或手工放入 GPT_SoVITS/pretrained_models\n')
      writeGptSovitsConfig(root, repo, { device: wheel.device, model: chosenModel })
      st.install.step = 'GPT-SoVITS 环境自检'
      const check = await runProcess(py, ['-c', 'import torch, fastapi, librosa; print("torch", torch.__version__, "cuda", torch.cuda.is_available())'], { timeout: 120_000 })
      tailPush(st.install, String(check.stdout || check.stderr || ''))
      if (check.status !== 0) throw new Error('GPT-SoVITS 环境自检失败')
    }
  }

  function startInstall(id, opts = {}) {
    if (!LOCAL_ENGINE_SPECS[id]) return { ok: false, error: '未知本地语音引擎：' + id }
    const st = states.get(id)
    if (st.install.state === 'running') return { ok: true, already: true }
    // 防低内存机器同时装两个引擎把内存/磁盘撑爆
    for (const [otherId, other] of states.entries()) {
      if (otherId !== id && other.install.state === 'running') {
        return { ok: false, error: `正在安装 ${LOCAL_ENGINE_SPECS[otherId].shortName}，请等它完成或取消后再装 ${LOCAL_ENGINE_SPECS[id].shortName}` }
      }
    }
    const prevPromise = st.install.activePromise
    const run = { id: ++st.install.runId, cancelled: false, child: null }
    st.install.activeRun = run
    st.install.state = 'running'
    st.install.step = '准备安装'
    st.install.startedAt = new Date().toISOString()
    st.install.endedAt = null
    st.install.cancelled = false
    const p = doInstall(id, opts, run, prevPromise).then(() => {
      if (st.install.runId !== run.id) return
      if (run.cancelled || st.install.cancelled) {
        st.install.state = 'idle'
        st.install.step = '已取消'
      } else {
        st.install.state = 'ok'
        st.install.step = '安装完成 ✓'
      }
    }).catch((error) => {
      if (st.install.runId !== run.id) return
      st.install.state = (disposed || run.cancelled || st.install.cancelled) ? 'idle' : 'error'
      st.install.step = String((error && error.message) || error)
    }).finally(() => {
      if (st.install.activePromise === p) st.install.activePromise = null
      if (st.install.activeRun === run) st.install.activeRun = null
      if (st.install.runId === run.id) st.install.endedAt = new Date().toISOString()
    })
    st.install.activePromise = p
    return { ok: true }
  }

  function cancelInstall(id) {
    if (!LOCAL_ENGINE_SPECS[id]) return { ok: false, error: '未知引擎：' + id }
    const st = states.get(id)
    st.install.cancelled = true
    if (st.install.activeRun) {
      st.install.activeRun.cancelled = true
      if (st.install.activeRun.child) killProcessTree(st.install.activeRun.child)
    }
    if (st.install.child) killProcessTree(st.install.child)
    if (st.install.state === 'running') {
      st.install.state = 'idle'
      st.install.step = '已手动取消'
    }
    return { ok: true }
  }

  function isInstalled(id) {
    const spec = LOCAL_ENGINE_SPECS[id]
    if (!spec) return false
    const root = engineRoot(home, id)
    if (!existsSync(venvPythonOf(root))) return false
    if (spec.needsGit && !existsSync(join(root, 'repo'))) return false
    return true
  }

  async function probeEngineHealth(id, port) {
    const spec = LOCAL_ENGINE_SPECS[id]
    if (!spec) return null
    for (const path of spec.healthPaths) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(2500) })
        if (!res.ok) continue
        const ctype = String(res.headers.get('content-type') || '')
        if (/json/i.test(ctype)) {
          const data = await res.json().catch(() => null)
          if (data && typeof data === 'object') {
            return { ok: data.ok !== false && data.loading !== true, loading: data.loading === true, raw: data }
          }
        }
        return { ok: true, loading: false }
      } catch { /* try next */ }
    }
    return null
  }

  function stop(id) {
    if (!LOCAL_ENGINE_SPECS[id]) return { ok: false, error: '未知引擎：' + id }
    const st = states.get(id)
    // 递增 startSeq 以取消任何正在 probeHardware/等待中的异步 start()
    st.server.startSeq += 1
    st.server.starting = false
    const child = st.server.child
    if (!child) { st.server.state = 'stopped'; return { ok: true } }
    st.server.state = 'stopping'
    killProcessTree(child)
    return { ok: true }
  }

  async function stopOthers(exceptId) {
    const stopped = []
    const waits = []
    for (const [id, st] of states.entries()) {
      if (id !== exceptId && (st.server.child || st.server.starting)) {
        const child = st.server.child
        stop(id)
        stopped.push(id)
        if (child) waits.push(waitChildExit(child, 4000))
      }
    }
    if (waits.length) await Promise.allSettled(waits)
    return stopped
  }

  async function start(id, options = {}) {
    if (!LOCAL_ENGINE_SPECS[id]) return { ok: false, error: '未知本地语音引擎：' + id }
    const spec = LOCAL_ENGINE_SPECS[id]
    const st = states.get(id)
    if (st.server.starting || (st.server.child && st.server.state !== 'stopping')) {
      return { ok: true, already: true }
    }
    if (!isInstalled(id)) return { ok: false, error: `还没装好 ${spec.shortName} 环境；请先点「① 一键安装环境」` }
    const seq = ++st.server.startSeq
    st.server.starting = true
    try {
      // 如果旧进程正处于 stopping，先等它退出释放端口，避免 EADDRINUSE
      if (st.server.child && st.server.state === 'stopping') {
        await waitChildExit(st.server.child, 5000)
        if (disposed || st.server.startSeq !== seq) return { ok: false, error: '启动已取消' }
      }
      const hw = await probeHardware({ home, runProcess }).catch(() => null)
      if (disposed || st.server.startSeq !== seq) return { ok: false, error: '启动已取消' }
      if (spec.linuxOnly && hw && hw.platform !== 'linux') {
        return { ok: false, error: `${spec.shortName} 仅支持 Linux + NVIDIA GPU` }
      }
      // 防止低内存/小显存机器同时跑两个本地语音模型 OOM
      const stoppedOthers = options.keepOthers ? [] : await stopOthers(id)
      if (disposed || st.server.startSeq !== seq) return { ok: false, error: '启动已取消' }
      const sessionApiKey = id === 'qwen3-local' ? (String(options.apiKey || '').trim() || randomBytes(24).toString('hex')) : ''
      const plan = buildEngineStartPlan({ id, home, options: { ...options, ...(sessionApiKey ? { apiKey: sessionApiKey } : {}) }, hw })
      let child
      try {
        child = spawn(plan.cmd, plan.args, {
          cwd: plan.cwd,
          env: { ...process.env, ...plan.env },
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
        })
      } catch (error) {
        st.server.state = 'error'
        st.server.error = String((error && error.message) || error)
        return { ok: false, error: st.server.error }
      }
      st.server.child = child
      st.server.port = plan.port
      st.server.host = plan.host
      st.server.model = plan.model
      st.server.apiKey = sessionApiKey
      st.server.log = stoppedOthers.length ? `[companion] 已先停止其它本地语音服务（${stoppedOthers.join(', ')}）以释放内存/显存\n` : ''
      st.server.error = ''
      st.server.health = null
      st.server.state = 'starting'
      st.server.startedAt = new Date().toISOString()

      const watchText = (c) => {
        if (st.server.child !== child) return
        tailPush(st.server, c)
        const s = c.toString('utf8')
        if (/就绪：|Uvicorn running on|Application startup complete|Running on http|Server started/i.test(s)) {
          st.server.state = 'ready'
        } else if (/开始加载模型|ModelScope 下载|加载 |Loading checkpoint|Downloading/i.test(s) && st.server.state !== 'ready') {
          st.server.state = 'loading'
        }
      }
      child.stdout?.on('data', watchText)
      child.stderr?.on('data', watchText)
      child.on('error', (error) => {
        if (st.server.child !== child) return
        st.server.child = null
        st.server.state = 'error'
        st.server.error = String((error && error.message) || error)
      })
      child.on('close', (code) => {
        if (st.server.child !== child) return
        st.server.child = null
        if (st.server.state !== 'stopping') {
          st.server.state = code === 0 ? 'stopped' : 'error'
          if (code !== 0) {
            st.server.error = code === 3
              ? '模型加载失败（请看日志，检查显存或磁盘）'
              : code === 4
                ? `端口 ${plan.port} 被占用，换一个端口`
                : `服务退出了（退出码 ${code}，请展开日志查看原因）`
          }
        } else {
          st.server.state = 'stopped'
        }
      })
      return { ok: true, stoppedOthers, baseUrl: engineBaseUrl(id, plan.port) }
    } finally {
      if (st.server.startSeq === seq) st.server.starting = false
    }
  }

  async function statusOne(id) {
    const spec = LOCAL_ENGINE_SPECS[id]
    if (!spec) throw Object.assign(new Error('不支持的本地语音引擎：' + String(id || '')), { status: 400 })
    const st = states.get(id)
    if (st.server.child && st.server.port) {
      const health = await probeEngineHealth(id, st.server.port)
      if (health) {
        st.server.health = health.raw || health
        if (health.ok) st.server.state = 'ready'
        else if (health.loading && st.server.state === 'starting') st.server.state = 'loading'
      }
    }
    const root = engineRoot(home, id)
    return {
      id,
      name: spec.name,
      shortName: spec.shortName,
      description: spec.description,
      defaultPort: spec.defaultPort,
      apiSuffix: spec.apiSuffix,
      supportsClone: spec.supportsClone,
      installed: isInstalled(id),
      root,
      venv: join(root, '.venv'),
      install: {
        state: st.install.state,
        step: st.install.step,
        log: st.install.log,
        startedAt: st.install.startedAt,
        endedAt: st.install.endedAt,
        torchTag: st.install.torchTag,
      },
      server: {
        state: st.server.state,
        port: st.server.port,
        host: st.server.host,
        model: st.server.model,
        baseUrl: engineBaseUrl(id, st.server.port),
        error: st.server.error,
        log: st.server.log,
        health: st.server.health,
        startedAt: st.server.startedAt,
      },
      models: spec.models,
      speakers: spec.speakers,
    }
  }

  async function statusAll({ forceHardware = false } = {}) {
    const hardware = await probeHardware({ home, runProcess, force: forceHardware })
    const engines = {}
    for (const id of LOCAL_ENGINE_IDS) {
      const s = await statusOne(id)
      const suit = hardware.engines && hardware.engines[id]
      engines[id] = { ...s, suitability: suit || null }
    }
    return { hardware, engines, order: LOCAL_ENGINE_IDS }
  }

  function isRunning(id) {
    const st = states.get(id)
    return Boolean(st && st.server.child)
  }

  function runningEngineId() {
    for (const [id, st] of states.entries()) {
      if (st.server.child) return id
    }
    return ''
  }

  function getApiKey(id) {
    const st = states.get(id)
    return (st && st.server && st.server.child && st.server.apiKey) ? st.server.apiKey : ''
  }

  function dispose() {
    disposed = true
    for (const id of LOCAL_ENGINE_IDS) {
      cancelInstall(id)
      stop(id)
    }
  }

  return {
    startInstall,
    cancelInstall,
    start,
    stop,
    statusOne,
    statusAll,
    isInstalled,
    isRunning,
    runningEngineId,
    getApiKey,
    hardware: (force = false) => probeHardware({ home, runProcess, force }),
    dispose,
  }
}
