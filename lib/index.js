/**
 * dsh-chat-comprehension —— 宿主半：一个入口背后的聚合层。
 *
 * 三个引擎（dsh-agent-md / dsh-bili-scroll / dsh-world）各自跑在自己的行上；
 * 这里只做浏览器半侧需要、但那些引擎没直接给的东西：
 *   - 读取 QQ 专属记忆的镜像与会话清单；
 *   - 读取 B站 值班的配置/状态/日志/报告（给总览页与 B站 页用）；
 *   - QQ 发图通道状态（companionQq 服务，dsh-meme 消费它把图发到 QQ）；
 *   - 文字转语音（TTS）的配置与调用：先做阿里云百炼 Qwen-TTS 预设，
 *     另留一个 OpenAI 兼容的 /audio/speech 适配器。
 *
 * 所有动作（保存人格、绑定 QQ、跑一轮、登录、斗图开关）仍然走各引擎自己的
 * HTTP 接口 —— 不重复实现、不改它们的数据。
 */
import { spawn } from 'node:child_process'
import { ensureQqbotPatched } from './qqbot-patch.mjs'
import { listModelCapabilities, setModelInput } from './models.mjs'
import { expandCards } from './qq-cards.mjs'
import { silkAvailable, wavToSilk } from './silk.mjs'
import { cosyVoiceTts, customHttpTts, findFfmpeg, fishSpeechTts, gptSovitsTts, openaiLikeTts, probeService, toWav } from './tts-local.mjs'
import { createQwen3Local, QWEN3_MODELS, QWEN3_SPEAKERS } from './qwen3-local.mjs'
import { createVideoHelper } from './video.mjs'
import { mountVendoredEngines, repairVendoredEngines } from './engines.mjs'
import { isSetupRunning, runSetup, setupPlan, setupStatus } from './setup.mjs'
import { createVoiceStore } from './voices.mjs'
import { chmodSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'companion'
export const inject = []

const API = '/api/companion'
// 本插件自己的版本号（「关于」页显示；只有读不出来时才留空）
const PLUGIN_VERSION = (() => {
  try { return String(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '') } catch { return '' }
})()

function dshHome() {
  const fromEnv = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  return fromEnv !== '' ? fromEnv : join(homedir(), '.dsh')
}

/** 只读文件末尾（日志 / 镜像可能越写越大，轮询时不整份读）。chars 是要保留的字符数。 */
function readTail(file, chars) {
  let fd = null
  try {
    fd = openSync(file, 'r')
    const size = fstatSync(fd).size
    const want = Math.min(size, chars * 4)
    if (want <= 0) return ''
    const buf = Buffer.alloc(want)
    readSync(fd, buf, 0, want, size - want)
    let text = buf.toString('utf8')
    // 从中间截断时开头可能是半个多字节字符
    if (want < size) text = text.replace(/^�+/, '')
    return text.slice(-chars)
  } catch {
    return ''
  } finally {
    if (fd !== null) { try { closeSync(fd) } catch { /* ignore */ } }
  }
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function fileInfo(file) {
  try {
    const st = statSync(file)
    return { exists: true, bytes: st.size, updatedAt: new Date(st.mtimeMs).toISOString() }
  } catch {
    return { exists: false, bytes: 0, updatedAt: null }
  }
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(text)
}

/**
 * 这些接口能改模型/语音配置、能触发安装脚本、能读聊天记忆，必须只给本页面用。
 * 浏览器发起的跨站请求一定带 Origin（或 Sec-Fetch-Site），这里核对来源；
 * 没有来源头的本地调用（curl、自己的进程）照旧放行。
 */
export function sameOrigin(req) {
  const headers = (req && req.headers) || {}
  // 本页面自己的请求带这个头；别的网页发不出来（带自定义头的跨站请求要先过 CORS 预检）。
  if (String(headers['x-companion-client'] || '') === '1') return true
  const origin = String(headers.origin || '').trim()
  const host = String(headers.host || '').trim()
  if (origin !== '') {
    let parsed = null
    try { parsed = new URL(origin) } catch { return false }
    if (!/^https?:$/.test(parsed.protocol)) return false
    if (host === '' || parsed.host !== host) return false
  }
  const site = String(headers['sec-fetch-site'] || '').trim().toLowerCase()
  if (site !== '' && site !== 'same-origin' && site !== 'same-site' && site !== 'none') return false
  return true
}

/** 调用方写错了（参数不对 / 太长）用 400，别跟上游失败的 502 混在一起。 */
function badRequest(message) {
  const error = new Error(message)
  error.status = 400
  return error
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    const fail = (error) => { if (!done) { done = true; reject(error) } }
    req.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > limit) { fail(badRequest('请求体过大')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') { resolve({}); return }
      let body
      try { body = JSON.parse(text) } catch { reject(badRequest('请求体不是有效 JSON')); return }
      if (!body || typeof body !== 'object' || Array.isArray(body)) { reject(badRequest('请求体必须是 JSON 对象')); return }
      resolve(body)
    })
    req.on('error', fail)
  })
}

/**
 * 异步跑一个子进程：不阻塞宿主事件循环，带超时（先 SIGTERM，2 秒后 SIGKILL），
 * 输出有上限，stdin 断开也不会变成未捕获异常。永远 resolve，不 reject。
 */
function runProcess(cmd, args, options = {}) {
  const { timeout = 15_000, input, env, maxBytes = 1024 * 1024, binary = false } = options
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(cmd, args, { env: env || process.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    } catch (error) {
      resolve({ status: null, stdout: binary ? Buffer.alloc(0) : '', stderr: '', error, timedOut: false, overflow: false })
      return
    }
    const out = []
    const err = []
    let outBytes = 0
    let errBytes = 0
    let timedOut = false
    let overflow = false
    let settled = false
    let killTimer = null
    const kill = () => {
      try { child.kill() } catch { /* ignore */ }
      if (!killTimer) killTimer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* ignore */ } }, 2000)
    }
    const timer = setTimeout(() => { timedOut = true; kill() }, timeout)
    const finish = (status, error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      const stdout = Buffer.concat(out)
      resolve({
        status,
        stdout: binary ? stdout : stdout.toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        error: error || null,
        timedOut,
        overflow,
      })
    }
    child.stdout.on('data', (chunk) => {
      if (overflow) return
      if (outBytes + chunk.length > maxBytes) { overflow = true; kill(); return }
      outBytes += chunk.length
      out.push(chunk)
    })
    child.stderr.on('data', (chunk) => {
      if (errBytes > 64 * 1024) return
      errBytes += chunk.length
      err.push(chunk)
    })
    // 子进程起不来 / 提前退出时写 stdin 会 EPIPE；不接住会把宿主整个带走。
    child.stdin.on('error', () => { /* ignore */ })
    child.stdout.on('error', () => { /* ignore */ })
    child.stderr.on('error', () => { /* ignore */ })
    child.on('error', (error) => finish(null, error))
    child.on('close', (code) => finish(code, null))
    try {
      if (Buffer.isBuffer(input)) child.stdin.end(input)
      else if (input !== undefined) child.stdin.end(input, 'utf8')
      else child.stdin.end()
    } catch { /* ignore */ }
  })
}

/** 错误信息里不能带出 API Key。 */
function redact(message, secrets) {
  let text = String(message || '')
  for (const secret of secrets || []) {
    const s = String(secret || '')
    if (s.length >= 6) text = text.split(s).join('••••')
  }
  return text
}

/* ───────────────────────────── TTS ───────────────────────────── */

const TTS_FILE = join(dshHome(), 'agents', 'companion-tts.json')
const TTS_DEFAULTS = {
  provider: 'dashscope',
  apiKey: '',
  baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
  model: 'qwen3-tts-flash',
  voice: 'Cherry',
  language: 'Chinese',
  workspace: '',
  autoRead: false,
  // 本地 / 自建模型用到的字段（云端预设忽略它们）
  instructions: '',
  refAudio: '',
  refText: '',
  refLanguage: '',
  speed: 1,
  sampleRate: 0,
  timeoutSec: 180,
  customBody: '',
  customAudioField: 'audio',
  qwenModel: 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice',
  qwenSource: 'modelscope',
  qwenDevice: 'auto',
  qwenPort: 8077,
  qwenHost: '127.0.0.1',
  qwenAutoStart: false,
  pipIndex: '',
}
// 云端服务要 Key；本地 / 自建服务大多不要
const CLOUD_PROVIDERS = new Set(['dashscope', 'dashscope-sambert', 'openai', 'deepseek'])
// DeepSeek 官方 TTS 和 DSH 的大模型共用一个 Key：从宿主 credentials 服务（或环境变量）里读，不复制到插件配置里。
let pluginCtx = null
const sharedDeepseek = { key: '', at: 0 }
const SHARED_KEY_TTL_MS = 60_000

/** 兜底：直接从 DSH 的 .credentials.yaml 里找 DEEPSEEK_API_KEY（credentials 服务拿不到时的最后一招）。 */
function deepseekKeyFromDisk() {
  try {
    const raw = readFileSync(join(dshHome(), '.credentials.yaml'), 'utf8')
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s{2}(DEEPSEEK_API_KEY):\s*(\S+)\s*$/)
      if (!m) continue
      const value = m[2].replace(/^['"]|['"]$/g, '')
      if (value !== '') return value
    }
  } catch { /* 没有这个文件或者没权限，就当没配 */ }
  return ''
}

/** 读 DSH 里已经配好的 DeepSeek Key（credential 引用 / 环境变量 / 凭据文件都会试）。 */
export async function resolveSharedDeepseekKey(force = false) {
  const now = Date.now()
  if (!force && sharedDeepseek.key !== '' && now - sharedDeepseek.at < SHARED_KEY_TTL_MS) return sharedDeepseek.key
  const refs = ['DEEPSEEK_API_KEY']
  try {
    const llm = pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('llm') : null
    const list = llm && typeof llm.listConfigurableProviders === 'function' ? llm.listConfigurableProviders() : []
    for (const entry of Array.isArray(list) ? list : []) {
      if (!/deepseek/i.test(String((entry && entry.provider) || ''))) continue
      const envs = entry && entry.nativeAuth && Array.isArray(entry.nativeAuth.env) ? entry.nativeAuth.env : []
      for (const name of envs) if (typeof name === 'string' && name !== '') refs.push(name)
    }
  } catch { /* 老宿主没有 configureable-provider 目录 */ }
  let creds = null
  try { creds = pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('credentials') : null } catch { creds = null }
  for (const ref of [...new Set(refs)]) {
    try {
      const found = creds && typeof creds.resolve === 'function' ? await creds.resolve(ref) : null
      if (found && typeof found.value === 'string' && found.value !== '') {
        sharedDeepseek.key = found.value
        sharedDeepseek.at = now
        return found.value
      }
    } catch { /* 这个引用没配置就试下一个 */ }
    if (String(process.env[ref] || '') !== '') {
      sharedDeepseek.key = String(process.env[ref])
      sharedDeepseek.at = now
      return sharedDeepseek.key
    }
  }
  const fromDisk = deepseekKeyFromDisk()
  sharedDeepseek.key = fromDisk
  sharedDeepseek.at = now
  return fromDisk
}
const LOCAL_PROVIDERS = new Set(['qwen3-local', 'qwen3-vllm', 'openai-local', 'gpt-sovits', 'cosyvoice', 'fish-speech', 'custom-http'])
const TTS_PRESETS = [
  {
    id: 'off',
    name: '不启用（QQ 只发文字）',
    baseUrl: '',
    model: '',
    voice: '',
    language: 'Auto',
    note: '留空/选这个就不合成语音：QQ 回复照常发文字。Key 可以留着，不会调用。',
  },
  {
    id: 'dashscope',
    name: '阿里云百炼（Qwen-TTS）',
    baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    model: 'qwen3-tts-flash',
    voice: 'Cherry',
    language: 'Chinese',
    note: '百炼控制台创建 API Key；北京地域用 dashscope.aliyuncs.com，新加坡用 dashscope-intl.aliyuncs.com。',
  },
  {
    id: 'dashscope-sambert',
    name: '阿里云百炼（Sambert 语音模型）',
    baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    model: 'sambert-zhida-v1',
    voice: '',
    language: 'Chinese',
    note: '用百炼的 Sambert 语音模型（模型名就是音色）；要先在百炼控制台把该模型「开启」，免费额度按字符。工作空间可留空，报 workspace 相关错误时再填。',
  },
  {
    id: 'deepseek',
    name: 'DeepSeek 官方语音（共用 DSH 里的 DeepSeek Key）',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-tts',
    voice: 'stella',
    language: 'Auto',
    note: '不用再填 Key：直接复用 DSH 里已经配好的 DeepSeek API Key（设置 → 模型 里那份）。音色只有 stella（女声）和 tide（男声）；语种自动识别（普通话 / 粤语 / 英日韩等）。一次最多 1 万字。',
  },
  {
    id: 'openai',
    name: 'OpenAI 兼容（/audio/speech）',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini-tts',
    voice: 'alloy',
    language: 'Auto',
    note: '任何兼容 OpenAI /audio/speech 的服务：填 baseUrl、模型、声音即可。',
  },
  {
    id: 'qwen3-local',
    group: 'local',
    name: '本地 Qwen3-TTS（插件自带小服务，Win / Mac / Linux）',
    baseUrl: 'http://127.0.0.1:8077/v1',
    model: 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice',
    voice: 'Vivian',
    language: 'Chinese',
    note: '用通义官方 qwen-tts 包在本机跑：有 NVIDIA 显卡用 CUDA，苹果芯片用 MPS，都没有用 CPU（0.6B 在 CPU 上也能跑，只是慢）。在下面「本地 Qwen3-TTS」卡片里装环境、选模型、启动；模型默认从 ModelScope 下载。',
  },
  {
    id: 'qwen3-vllm',
    group: 'local',
    name: '本地 Qwen3-TTS（vLLM-Omni 服务，Linux + NVIDIA）',
    baseUrl: 'http://127.0.0.1:8000/v1',
    model: 'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice',
    voice: 'vivian',
    language: 'Chinese',
    note: '先在那台机器上跑：vllm serve Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice --omni --port 8000。虚拟机 / 另一台电脑就把 127.0.0.1 换成它的局域网地址。VoiceDesign 模型在「风格」里写音色描述，Base 模型填参考音频。',
  },
  {
    id: 'openai-local',
    group: 'local',
    name: '本地 OpenAI 兼容服务（mlx-audio / Kokoro / LocalAI 等）',
    baseUrl: 'http://127.0.0.1:8880/v1',
    model: '',
    voice: '',
    language: 'Auto',
    note: '任何实现了 POST /v1/audio/speech 的本地服务。Key 不需要可以留空；模型和声音按那个服务的说明填。',
  },
  {
    id: 'gpt-sovits',
    group: 'local',
    name: 'GPT-SoVITS（api_v2）',
    baseUrl: 'http://127.0.0.1:9880',
    model: 'gpt-sovits',
    voice: '',
    language: 'Chinese',
    note: '先在 GPT-SoVITS 目录里跑 python api_v2.py -a 127.0.0.1 -p 9880。「参考音频」填那台机器上的文件路径，「参考文本」填那段音频说的话。',
  },
  {
    id: 'cosyvoice',
    group: 'local',
    name: 'CosyVoice（自带 FastAPI 服务）',
    baseUrl: 'http://127.0.0.1:50000',
    model: 'cosyvoice',
    voice: '中文女',
    language: 'Chinese',
    note: '跑 CosyVoice 的 runtime/python/fastapi/server.py。「声音」填 spk_id（如 中文女）；它回裸 PCM，采样率 CosyVoice 1 是 22050、CosyVoice 2/3 是 24000。',
  },
  {
    id: 'fish-speech',
    group: 'local',
    name: 'Fish-Speech（api_server）',
    baseUrl: 'http://127.0.0.1:8080',
    model: 'fish-speech',
    voice: '',
    language: 'Auto',
    note: '跑 Fish-Speech 的 API 服务（tools/api_server.py）。「声音」可填 reference_id（服务端存好的参考音色），留空用默认。',
  },
  {
    id: 'custom-http',
    group: 'local',
    name: '自定义 HTTP 接口',
    baseUrl: 'http://127.0.0.1:9000/tts',
    model: 'custom',
    voice: '',
    language: 'Chinese',
    note: '填完整地址和 JSON 请求模板，模板里用 {{text}} {{voice}} {{lang}} {{instructions}} 占位。服务直接回音频就行；回 JSON 的话填音频字段名（base64 或音频网址）。',
  },
]

function readTts() {
  const saved = readJson(TTS_FILE, {}) || {}
  const out = { ...TTS_DEFAULTS }
  for (const key of Object.keys(TTS_DEFAULTS)) {
    if (saved[key] !== undefined && saved[key] !== null) out[key] = saved[key]
  }
  if (typeof out.apiKey !== 'string') out.apiKey = ''
  return out
}

/** 这套配置能不能真的合成（QQ 网关、页面、体检都用这一个判断）。 */
function ttsEnabled(cfg) {
  if (!cfg || cfg.provider === 'off') return false
  if (cfg.provider === 'deepseek') {
    return String(cfg.model || '').trim() !== '' && sharedDeepseek.key !== ''
  }
  if (CLOUD_PROVIDERS.has(cfg.provider)) return String(cfg.apiKey || '') !== '' && String(cfg.model || '').trim() !== ''
  if (cfg.provider === 'qwen3-local') return true
  if (LOCAL_PROVIDERS.has(cfg.provider)) return /^https?:\/\//i.test(String(cfg.baseUrl || '').trim())
  return false
}

/** 自带 Qwen3 小服务的地址跟着端口走，不用用户自己拼。 */
function effectiveCfg(cfg) {
  if (cfg.provider !== 'qwen3-local') return cfg
  const port = Math.max(1024, Math.min(65535, Number(cfg.qwenPort) || 8077))
  return { ...cfg, baseUrl: 'http://127.0.0.1:' + port + '/v1', model: cfg.qwenModel || cfg.model }
}

function writeTts(patch) {
  const next = { ...readTts(), ...(patch || {}) }
  const clean = {
    provider: String(next.provider || 'dashscope'),
    // 已有的 Key 保留（切回别的预设还要用）；DeepSeek 预设合成时会强制用 DSH 那份，不会误用这个
    apiKey: String(next.apiKey || ''),
    baseUrl: String(next.baseUrl || '').trim(),
    model: String(next.model || '').trim(),
    voice: String(next.voice || '').trim(),
    language: String(next.language || 'Auto').trim() || 'Auto',
    workspace: String(next.workspace || '').trim(),
    autoRead: next.autoRead === true,
    instructions: String(next.instructions || '').slice(0, 1000),
    refAudio: String(next.refAudio || '').trim().slice(0, 1000),
    refText: String(next.refText || '').slice(0, 1000),
    refLanguage: String(next.refLanguage || '').trim().slice(0, 40),
    speed: Math.max(0.25, Math.min(4, Number(next.speed) || 1)),
    sampleRate: [0, 8000, 16000, 22050, 24000, 32000, 44100, 48000].includes(Number(next.sampleRate)) ? Number(next.sampleRate) : 0,
    timeoutSec: Math.max(10, Math.min(900, Number(next.timeoutSec) || 180)),
    customBody: String(next.customBody || '').slice(0, 4000),
    customAudioField: String(next.customAudioField || 'audio').trim().slice(0, 120) || 'audio',
    qwenModel: QWEN3_MODELS.some((m) => m.id === next.qwenModel) || /[\\/]/.test(String(next.qwenModel || '')) ? String(next.qwenModel) : TTS_DEFAULTS.qwenModel,
    qwenSource: ['modelscope', 'huggingface', 'hf-mirror'].includes(next.qwenSource) ? next.qwenSource : 'modelscope',
    qwenDevice: ['auto', 'cpu', 'cuda', 'mps'].includes(next.qwenDevice) ? next.qwenDevice : 'auto',
    qwenPort: Math.max(1024, Math.min(65535, Number(next.qwenPort) || 8077)),
    qwenHost: next.qwenHost === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1',
    qwenAutoStart: next.qwenAutoStart === true,
    pipIndex: /^https?:\/\//i.test(String(next.pipIndex || '').trim()) ? String(next.pipIndex).trim() : '',
  }
  try {
    mkdirSync(join(dshHome(), 'agents'), { recursive: true })
    writeFileSync(TTS_FILE, JSON.stringify(clean, null, 2), { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(TTS_FILE, 0o600) } catch { /* Windows 忽略 */ }
  } catch {
    return { saved: false, config: clean }
  }
  return { saved: true, config: clean }
}

function ttsView() {
  const cfg = readTts()
  const key = String(cfg.apiKey || '')
  return {
    provider: cfg.provider,
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    voice: cfg.voice,
    language: cfg.language,
    workspace: cfg.workspace,
    autoRead: cfg.autoRead === true,
    instructions: cfg.instructions,
    refAudio: cfg.refAudio,
    refText: cfg.refText,
    refLanguage: cfg.refLanguage,
    speed: cfg.speed,
    sampleRate: cfg.sampleRate,
    timeoutSec: cfg.timeoutSec,
    customBody: cfg.customBody,
    customAudioField: cfg.customAudioField,
    qwenModel: cfg.qwenModel,
    qwenSource: cfg.qwenSource,
    qwenDevice: cfg.qwenDevice,
    qwenPort: cfg.qwenPort,
    qwenHost: cfg.qwenHost,
    qwenAutoStart: cfg.qwenAutoStart === true,
    pipIndex: cfg.pipIndex,
    enabled: ttsEnabled(cfg),
    needsKey: CLOUD_PROVIDERS.has(cfg.provider) && cfg.provider !== 'deepseek',
    local: LOCAL_PROVIDERS.has(cfg.provider),
    // DeepSeek 官方语音：共用 DSH 里那份 Key，不在这里单独存
    sharedKey: cfg.provider === 'deepseek',
    sharedKeyReady: sharedDeepseek.key !== '',
    deepseekKeyReady: sharedDeepseek.key !== '',
    hasKey: cfg.provider === 'deepseek' ? sharedDeepseek.key !== '' : key !== '',
    keyHint: cfg.provider === 'deepseek'
      ? (sharedDeepseek.key !== '' ? 'DSH 的 DeepSeek Key' : '')
      : (key === '' ? '' : '••••' + key.slice(-4)),
    presets: TTS_PRESETS,
    qwen3Models: QWEN3_MODELS,
    qwen3Speakers: QWEN3_SPEAKERS,
    file: TTS_FILE,
  }
}

/** DeepSeek 官方整段语音：POST /v1/tools/tts，响应体直接是音频流（默认 WAV）。 */
export async function deepseekTts(cfg, text) {
  const base = String(cfg.baseUrl || 'https://api.deepseek.com').trim().replace(/\/+$/, '')
  const endpoint = /\/tools\/tts$/i.test(base)
    ? base
    : (/\/v1$/i.test(base) ? base + '/tools/tts' : base + '/v1/tools/tts')
  const voice = /^tide$/i.test(String(cfg.voice || '').trim()) ? 'tide' : 'stella'
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + String(cfg.apiKey || ''), 'content-type': 'application/json' },
    body: JSON.stringify({ text, voice_id: voice, format: 'wav', filter_markdown: true }),
    signal: AbortSignal.timeout(Math.max(20, Math.min(600, Number(cfg.timeoutSec) || 120)) * 1000),
  })
  const type = String(res.headers.get('content-type') || '')
  if (!res.ok) {
    let detail = ''
    try { detail = (await res.text()).slice(0, 500) } catch { /* ignore */ }
    throw new Error('DeepSeek 语音合成失败（HTTP ' + res.status + '）' + (detail ? '：' + detail : ''))
  }
  const buffer = Buffer.from(await res.arrayBuffer())
  if (buffer.length === 0) throw new Error('DeepSeek 语音合成返回了空音频')
  return { provider: 'deepseek', model: 'deepseek-tts', voice, chars: text.length, contentType: type.startsWith('audio/') ? type : 'audio/wav', buffer }
}

async function dashscopeTts(cfg, text) {
  const base = String(cfg.baseUrl || TTS_DEFAULTS.baseUrl).replace(/\/+$/, '')
  const endpoint = base + '/services/aigc/multimodal-generation/generation'
  const body = {
    model: cfg.model || 'qwen3-tts-flash',
    input: {
      text,
      voice: cfg.voice || 'Cherry',
      language_type: cfg.language || 'Auto',
    },
  }
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + cfg.apiKey, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45_000),
  })
  const raw = await res.text()
  let data = null
  try { data = raw === '' ? null : JSON.parse(raw) } catch { data = null }
  if (!res.ok || (data && (data.code || Number(data.status_code) >= 400))) {
    const message = (data && (data.message || data.code)) || raw.slice(0, 300) || ('HTTP ' + res.status)
    throw new Error('百炼 TTS 调用失败：' + message)
  }
  const url = data && data.output && data.output.audio ? data.output.audio.url : ''
  if (!url) throw new Error('百炼 TTS 没有返回音频地址')
  const audio = await fetch(url, { signal: AbortSignal.timeout(60_000) })
  if (!audio.ok) throw new Error('下载百炼音频失败：HTTP ' + audio.status)
  const buffer = Buffer.from(await audio.arrayBuffer())
  const contentType = audio.headers.get('content-type') || 'audio/wav'
  return { buffer, contentType, provider: 'dashscope', model: body.model, voice: body.input.voice, chars: text.length }
}

/**
 * Sambert（百炼语音模型）走 DashScope Python SDK（WebSocket），Node 侧没有同款 HTTP 接口。
 * 用本机已有的 bili-duty venv（里面装了 dashscope）跑一个小脚本，音频从 stdout 回来。
 */
const sambertScript = join(dirname(fileURLToPath(import.meta.url)), 'tts_sambert.py')
function biliVenvPython() {
  const win = process.platform === 'win32'
  return join(dshHome(), 'bili-duty', '.venv', ...(win ? ['Scripts', 'python.exe'] : ['bin', 'python']))
}
function sambertPython() {
  const fromEnv = String(process.env.COMPANION_TTS_PYTHON || '').trim()
  if (fromEnv !== '') return { cmd: fromEnv, args: [], source: 'env' }
  const venv = biliVenvPython()
  if (existsSync(venv)) return { cmd: venv, args: [], source: 'venv' }
  return process.platform === 'win32' ? { cmd: 'py', args: ['-3'], source: 'system' } : { cmd: 'python3', args: [], source: 'system' }
}
async function sambertTts(cfg, text) {
  const model = String(cfg.model || 'sambert-zhida-v1')
  const env = {
    ...process.env,
    DASHSCOPE_API_KEY: String(cfg.apiKey || ''),
    TTS_MODEL: model,
    TTS_WORKSPACE: String(cfg.workspace || ''),
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
  }
  const py = sambertPython()
  const r = await runProcess(py.cmd, [...py.args, sambertScript], { env, input: text, timeout: 90_000, maxBytes: 64 * 1024 * 1024, binary: true })
  if (r.error) throw new Error('启动 Sambert Python 失败：' + String(r.error.message || r.error))
  if (r.timedOut) throw new Error('Sambert 合成超时（90 秒）')
  if (r.overflow) throw new Error('Sambert 返回的音频太大（超过 64 MB）')
  if (r.status === 0 && r.stdout.length > 0) {
    return { buffer: r.stdout, contentType: 'audio/wav', provider: 'dashscope-sambert', model, voice: model, chars: text.length }
  }
  const detail = String(r.stderr || '').trim().slice(-800) || ('Python exit ' + r.status)
  throw new Error('Sambert 失败：' + detail)
}

async function openaiTts(cfg, text) {
  const base = String(cfg.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '')
  const endpoint = base + '/audio/speech'
  const body = {
    model: cfg.model || 'gpt-4o-mini-tts',
    input: text,
    voice: cfg.voice || 'alloy',
    response_format: 'wav',
  }
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + cfg.apiKey, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  })
  if (!res.ok) {
    const raw = await res.text().catch(() => '')
    throw new Error('TTS 调用失败：HTTP ' + res.status + ' ' + raw.slice(0, 300))
  }
  const buffer = Buffer.from(await res.arrayBuffer())
  return { buffer, contentType: res.headers.get('content-type') || 'audio/wav', provider: 'openai', model: body.model, voice: body.voice, chars: text.length }
}

function ttsError(message, code) {
  const error = new Error(message)
  error.code = code
  return error
}

function assertTtsModel(cfg) {
  if (cfg.provider === 'off') return
  const model = String(cfg.model || '').trim()
  if (/^(paraformer|funasr|qwen3?-asr|qwen-audio-asr|whisper|sensevoice)/i.test(model)) {
    throw ttsError('「' + model + '」是语音识别（ASR）模型，不能做 TTS；请填 sambert-zhida-v1 这类语音合成模型', 'tts-config')
  }
  if (cfg.provider === 'openai' || cfg.provider === 'deepseek' || LOCAL_PROVIDERS.has(cfg.provider)) return
  if (cfg.provider === 'dashscope-sambert') {
    if (!/^sambert/i.test(model)) throw ttsError('Sambert 预设需要 sambert-* 模型；当前是 ' + model, 'tts-config')
    return
  }
  if (cfg.provider === 'dashscope') {
    if (!/^(qwen3?-tts|qwen-tts|qwen-audio-tts|sambert)/i.test(model)) {
      throw ttsError('百炼预设只认 qwen*-tts 或 sambert-* 模型；当前是 ' + model, 'tts-config')
    }
    return
  }
  throw ttsError('不认识的 TTS 服务：' + cfg.provider, 'tts-config')
}

/**
 * 流式 TTS（Sambert 的 WebSocket 接口）给的 WAV 头里，RIFF / data 长度是占位值（约 2 GB），
 * 真实长度没回填。浏览器能凑合播，但 QQ 按头算时长会出错。这里按实际字节数改回来。
 * 返回 { buffer, seconds }；不是 PCM WAV 时 seconds 为 null，buffer 原样返回。
 */
function normalizeWav(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 44) return { buffer, seconds: null }
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') return { buffer, seconds: null }
  let byteRate = 0
  let offset = 12
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    if (id === 'fmt ' && offset + 24 <= buffer.length) byteRate = buffer.readUInt32LE(offset + 16)
    if (id === 'data') {
      const actual = buffer.length - offset - 8
      const out = Buffer.from(buffer)
      if (size !== actual) out.writeUInt32LE(actual, offset + 4)
      out.writeUInt32LE(out.length - 8, 4)
      return { buffer: out, seconds: byteRate > 0 ? actual / byteRate : null }
    }
    if (size > buffer.length) break
    offset += 8 + size + (size % 2)
  }
  return { buffer, seconds: null }
}

/**
 * 合成结果几乎是空白时（比如 sambert-eva-v1 这种英文音色读中文，只回一个 WAV 头），
 * 别把它当语音发出去 —— QQ 会显示成一条「1 秒」的空语音。抛错让网关退回发文字。
 */
function assertAudible(seconds, text, model) {
  if (seconds === null) return
  const chars = String(text || '').replace(/\s+/g, '').length
  const floor = Math.min(0.4, 0.04 * chars)
  if (seconds >= floor && seconds >= 0.05) return
  const cjk = /[㐀-鿿]/.test(String(text || ''))
  throw ttsError('合成出来几乎没有声音（' + seconds.toFixed(2) + ' 秒）'
    + (cjk ? '；「' + model + '」可能不会读中文（例如 sambert-eva-v1 是英文音色），请换中文音色如 sambert-zhida-v1' : '；请换一个模型或音色再试'), 'tts-empty')
}

async function synthesize(rawCfg, text) {
  let cfg = effectiveCfg(rawCfg)
  if (cfg.provider === 'deepseek') {
    // DeepSeek 官方语音只用 DSH 里那份 Key；配置里可能留着别的服务的 Key，不能误用
    const shared = await resolveSharedDeepseekKey(true)
    cfg = { ...cfg, apiKey: shared }
  }
  if (cfg.provider === 'off') throw ttsError('语音已停用（只发文字）', 'tts-off')
  if (CLOUD_PROVIDERS.has(cfg.provider)) {
    if (!cfg.apiKey && cfg.provider === 'deepseek') throw ttsError('DSH 里还没有可用的 DeepSeek API Key：到 DSH 设置 → 模型里填一次，这里会自动共用', 'tts-off')
    if (!cfg.apiKey) throw ttsError('还没有填 API Key（语音未启用，只发文字）', 'tts-off')
    if (String(cfg.model || '').trim() === '') throw ttsError('还没有填 TTS 模型名（语音未启用，只发文字）', 'tts-off')
  } else if (!ttsEnabled(cfg)) {
    throw ttsError('还没有填本地服务地址（语音未启用，只发文字）', 'tts-off')
  }
  assertTtsModel(cfg)
  const trimmed = typeof text === 'string' ? text.trim() : ''
  if (trimmed === '') throw badRequest('要读的文字是空的')
  const result = await synthesizeRaw(cfg, trimmed)
  // 本地服务可能回 mp3 / flac / 裸 PCM：统一成 WAV 才能判空、算时长、转 SILK
  const unified = await toWav(result.buffer, { run: runProcess, pcmRate: result.pcmRate || cfg.sampleRate || 24000, expect: result.expect || '' })
  if (unified.format !== 'wav') return { ...result, buffer: unified.buffer, contentType: unified.contentType, seconds: null, format: unified.format }
  const wav = normalizeWav(unified.buffer)
  assertAudible(wav.seconds, trimmed, result.model)
  return { ...result, buffer: wav.buffer, contentType: 'audio/wav', seconds: wav.seconds, format: 'wav' }
}

/** 给 QQ 用：能转 SILK 就转（QQ 语音原生格式），转不了就原样（WAV / mp3）。 */
async function forQq(result) {
  if (result.format === 'wav') {
    const silk = await wavToSilk(result.buffer)
    if (silk) return { buffer: silk.buffer, ext: 'silk', contentType: 'audio/silk', seconds: silk.seconds }
    return { buffer: result.buffer, ext: 'wav', contentType: 'audio/wav', seconds: result.seconds }
  }
  return { buffer: result.buffer, ext: result.format === 'mp3' ? 'mp3' : 'wav', contentType: result.contentType, seconds: result.seconds }
}

async function synthesizeRaw(cfg, trimmed) {
  try {
    if (cfg.provider === 'dashscope-sambert' || (cfg.provider === 'dashscope' && /^sambert/i.test(String(cfg.model || '')))) {
      if (trimmed.length > 10000) throw badRequest('Sambert 一次最多 1 万字（这段 ' + trimmed.length + ' 字）')
      return await sambertTts(cfg, trimmed)
    }
    if (cfg.provider === 'dashscope') {
      if (trimmed.length > 600) throw badRequest('百炼 Qwen-TTS 一次最多 600 字（这段 ' + trimmed.length + ' 字）')
      return await dashscopeTts(cfg, trimmed)
    }
    if (cfg.provider === 'openai') {
      if (trimmed.length > 4096) throw badRequest('OpenAI 兼容 TTS 一次最多 4096 字（这段 ' + trimmed.length + ' 字）')
      return await openaiTts(cfg, trimmed)
    }
    if (cfg.provider === 'deepseek') {
      // DeepSeek 按「计费字符」限 1 万：汉字算 2、其它算 1
      let billed = 0
      for (const ch of trimmed) billed += /[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch) ? 2 : 1
      if (billed > 10000) throw badRequest('DeepSeek 语音一次最多 1 万计费字符（中文按 2 个算，这段约 ' + billed + '）')
      return await deepseekTts(cfg, trimmed)
    }
    if (LOCAL_PROVIDERS.has(cfg.provider)) {
      if (trimmed.length > 2000) throw badRequest('本地语音一次最多 2000 字（这段 ' + trimmed.length + ' 字）')
      const meta = { provider: cfg.provider, model: cfg.model || cfg.provider, voice: cfg.voice || '', chars: trimmed.length, contentType: 'audio/wav' }
      if (cfg.provider === 'qwen3-local' || cfg.provider === 'qwen3-vllm') {
        if (cfg.provider === 'qwen3-local' && qwen3 && !qwen3.isRunning()) {
          throw ttsError('本地 Qwen3-TTS 服务没在跑；到「语音」页点「启动」', 'tts-local-down')
        }
        let use = cfg
        if (String(cfg.voice || '').startsWith(CLONE_PREFIX)) {
          // 角色声音：本机服务直接读文件；vLLM-Omni 可能在别的机器上，音频内联成 data URI
          const ref = voices ? voices.refFor(String(cfg.voice).slice(CLONE_PREFIX.length), { asDataUri: cfg.provider === 'qwen3-vllm' }) : null
          if (!ref) throw ttsError('选中的角色声音不见了；到「语音」页重新选一个', 'tts-config')
          use = { ...cfg, voice: '', refAudio: ref.refAudio, refText: ref.refText, instructions: '' }
          meta.voice = ref.name
        }
        return { ...meta, buffer: await openaiLikeTts(use, trimmed, { qwen: true }) }
      }
      if (cfg.provider === 'openai-local') return { ...meta, buffer: await openaiLikeTts(cfg, trimmed) }
      if (cfg.provider === 'gpt-sovits') return { ...meta, buffer: await gptSovitsTts(cfg, trimmed) }
      if (cfg.provider === 'cosyvoice') return { ...meta, buffer: await cosyVoiceTts(cfg, trimmed), expect: 'pcm', pcmRate: cfg.sampleRate || 22050 }
      if (cfg.provider === 'fish-speech') return { ...meta, buffer: await fishSpeechTts(cfg, trimmed) }
      if (cfg.provider === 'custom-http') return { ...meta, buffer: await customHttpTts(cfg, trimmed), expect: cfg.sampleRate ? 'pcm' : '', pcmRate: cfg.sampleRate || 24000 }
    }
  } catch (error) {
    // 上游报错原样带回页面，但先把 Key 抹掉
    if (error && typeof error.message === 'string') error.message = redact(error.message, [cfg.apiKey])
    throw error
  }
  throw new Error('不认识的 TTS 服务：' + cfg.provider)
}

/* ───────────────────────────── 环境体检 / 安装 ───────────────────────────── */

async function whichUv() {
  const candidates = process.platform === 'win32'
    ? [join(homedir(), '.local', 'bin', 'uv.exe'), 'uv.exe', 'uv']
    : [join(homedir(), '.local', 'bin', 'uv'), 'uv']
  for (const cmd of candidates) {
    if (isAbsolute(cmd) && !existsSync(cmd)) continue
    const r = await runProcess(cmd, ['--version'], { timeout: 5000 })
    if (r.status === 0) return { cmd, version: String(r.stdout || '').trim() }
  }
  return null
}

/** 把 `py -3` 这种启动器换成真正的解释器路径（uv --python 只认路径或版本号）。 */
async function resolvePythonPath(py) {
  if (py.args.length === 0) return py.cmd
  const r = await runProcess(py.cmd, [...py.args, '-c', 'import sys; print(sys.executable)'], { timeout: 10_000 })
  const exe = r.status === 0 ? String(r.stdout || '').trim().split(/\r?\n/).pop() : ''
  return exe || ''
}

async function doctor(ctx) {
  const checks = []
  const add = (id, label, ok, detail, hint, command) => checks.push({ id, label, ok: Boolean(ok), detail: String(detail || ''), hint: String(hint || ''), command: String(command || '') })

  const nodeMajor = Number(process.versions.node.split('.')[0])
  add('node', 'Node.js', nodeMajor >= 22, process.version, 'dsh-meme 的 node:sqlite 需要 Node 22+', '')
  add('platform', '系统', true, `${process.platform} ${process.arch}`, '支持 macOS / Windows / Linux', '')

  const py = sambertPython()
  const pyLabel = py.cmd + (py.args.length ? ' ' + py.args.join(' ') : '')
  const quoted = /\s/.test(py.cmd) ? '"' + py.cmd + '"' : py.cmd
  // Python 与 uv 的探测并行跑，都是异步子进程，不卡宿主
  const [r, uv] = await Promise.all([
    runProcess(py.cmd, [...py.args, '-c', 'import sys, dashscope; print(sys.version.split()[0] + " / dashscope " + dashscope.__version__)'], { timeout: 15_000 }),
    whichUv(),
  ])
  const pyOk = r.status === 0
  let pyDetail = String(r.stdout || r.stderr || '').trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 300)
  if (r.timedOut) pyDetail = '检测超时（15 秒）'
  else if (!pyDetail && r.error) pyDetail = String(r.error.message || r.error)
  add('python', 'Python + dashscope（Sambert）', pyOk, pyDetail || pyLabel,
    py.source === 'system' ? '没找到 B站 venv，用的是系统 Python；系统 Python 可能拒绝安装，先让 B站 值班建好 venv 更稳' : '语音页选 Sambert 时需要；点下面的一键安装',
    pyOk ? '' : `uv pip install --python ${py.args.length ? '<python 路径>' : quoted} dashscope`)

  add('uv', 'uv（Python 环境工具）', Boolean(uv), uv ? uv.version : '没找到 uv', '安装 uv 后可以一键装 dashscope', uv ? '' : (process.platform === 'win32' ? 'powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"' : 'curl -LsSf https://astral.sh/uv/install.sh | sh'))
  const venvDir = join(dshHome(), 'bili-duty', '.venv')
  add('venv', 'B站 Python 环境', existsSync(biliVenvPython()), existsSync(biliVenvPython()) ? venvDir : (existsSync(venvDir) ? '目录在，但里面没有 Python' : '还没建'), 'B站 值班/转写/Sambert 共用一个 venv', '')

  const tts = readTts()
  add('tts', '语音配置', ttsEnabled(tts),
    CLOUD_PROVIDERS.has(tts.provider) ? `${tts.provider} / ${tts.model || '（没填）'} / ${tts.apiKey ? 'Key 已填' : '没 Key'}` : `${tts.provider} / ${effectiveCfg(tts).baseUrl || '（没填地址）'}`,
    '在「语音」页选预设；不启用就发文字', '')
  const silkOk = await silkAvailable()
  add('silk', 'QQ 语音 SILK 编码（silk-wasm）', silkOk, silkOk ? '可用：发到 QQ 的语音会先转成 SILK' : '没装：QQ 语音照旧发 WAV',
    '随插件一起装；缺了就在插件目录装一下', silkOk ? '' : 'npm install --prefix "' + join(dirname(fileURLToPath(import.meta.url)), '..') + '" silk-wasm@3')
  const ffmpeg = findFfmpeg(dshHome())
  add('ffmpeg', 'ffmpeg', Boolean(ffmpeg), ffmpeg || '没找到', '视频分镜必需；本地语音回 mp3 时也靠它转 WAV',
    ffmpeg ? '' : (process.platform === 'win32' ? 'winget install Gyan.FFmpeg' : process.platform === 'darwin' ? 'brew install ffmpeg' : 'sudo apt install ffmpeg'))
  const sb = video ? video.storyboard() : { installed: false, version: '' }
  add('storyboard', '视频分镜（dsh-video-storyboard）', sb.installed, sb.installed ? 'v' + sb.version : '没装',
    'QQ 里分享的 B站 视频要靠它看画面', sb.installed ? '' : 'dsh plugin --profile web add github:SAOS-3624/dsh-video-storyboard')
  const yt = video ? await video.ytdlp() : { found: false }
  add('yt-dlp', 'yt-dlp（拉 B站 视频）', yt.found, yt.found ? yt.version + ' · ' + yt.bin : '没找到', '分镜插件打开 B站 链接时要用；点下面的一键安装',
    yt.found ? '' : (uv ? 'uv tool install yt-dlp' : 'pip install --user -U yt-dlp'))

  let qq = null
  try { qq = ctx && typeof ctx.get === 'function' ? ctx.get('companionQq') : null } catch { qq = null }
  add('qq', 'QQ 网关 companionQq', Boolean(qq && typeof qq.sendImage === 'function'),
    qq ? `online=${typeof qq.isOnline === 'function' ? qq.isOnline() : '?'}` : '服务没提供',
    '需要 @tencent-connect/dsh-qqbot 0.5.3 + 本地补丁，并重启一次 DSH', '')

  const qp = qqbotPatchState || ensureQqbotPatched()
  const qpDetail = !qp || !qp.found
    ? '没装 QQ 网关'
    : (qp.patched ? '已打补丁（' + (qp.version || '0.5.3') + '）' + (qp.changed ? '，重启后生效' : '') : (qp.error || '未打补丁'))
  add('qqbot-patch', 'QQ 网关 companion 补丁', Boolean(qp && qp.found && qp.patched), qpDetail,
    '装好 QQ 网关后插件会自动识别并打；打完需要重启一次 DSH', qp && qp.found ? '' : 'dsh plugin --profile web add @tencent-connect/dsh-qqbot@latest')

  const mounts = Array.isArray(engineMounts) ? engineMounts : []
  const enginesOk = mounts.length > 0 && mounts.every((e) => e.installed || e.mounted)
  add('engines', '内置引擎（人格/B站/记忆/表情包/分镜）', enginesOk,
    mounts.length ? mounts.map((e) => e.pkg + (e.installed ? '（已单独装）' : e.mounted ? '（内置）' : '（挂载失败）')).join(' / ') : '还没挂载',
    '没单独安装的引擎会从本包 vendor/ 自动挂载；挂载失败看 DSH 日志', '')

  try {
    const plan = await setupPlan()
    const missing = plan.filter((p) => !p.ok && p.required)
    add('setup', '一键安装（依赖总览）', missing.length === 0,
      plan.map((p) => p.label.split('（')[0] + (p.ok ? ' ✓' : (p.required ? ' ✗' : ' ·'))).join(' / '),
      '到「环境」页点「一键安装全部依赖」，按顺序自动装；每步进度会显示在下面', '')
  } catch { /* 拿不到就不显示这一行 */ }

  try {
    const cap = readJson(CARD_CAPTURE, null)
    const lv = Number((qp || {}).level || 0)
    add('qq-cards', 'QQ 分享卡片（小程序 → 视频链接）', lv >= 2,
      lv >= 2
        ? ('网关补丁 v' + lv + ' 已打' + (cap ? ' · 最近一张卡片：' + String(cap.at || '').slice(0, 19).replace('T', ' ') + (cap.results && cap.results[0] && cap.results[0].url ? ' · ' + cap.results[0].url : '') : ' · 还没收到过卡片'))
        : '网关补丁没打到 v2（卡片补不上链接）；重启一次 DSH 再试',
      '收到 QQ 小程序卡片时会自动补上 B站 视频链接；补丁要重启后生效', '')
  } catch { /* 拿不到就不显示 */ }

  try {
    const sb = video ? video.storyboard() : { installed: false }
    const yt = video ? await video.ytdlp() : { found: false }
    const vv = video ? video.view() : null
    add('video-tools', '看视频工具链（ffmpeg / yt-dlp / 嗅探浏览器）',
      Boolean(sb.installed && yt.found),
      (sb.installed ? '分镜 ' + (sb.version || '?') + (sb.bundled ? '（内置）' : '') : '分镜没装')
      + ' · yt-dlp ' + (yt.found ? yt.bin : '没找到')
      + ' · ffmpeg ' + (findFfmpeg(dshHome()) || '没找到')
      + ' · 嗅探 ' + (vv && vv.browser ? '可用' : '无浏览器（仍可用 yt-dlp）'),
      '看视频要 ffmpeg / yt-dlp；网页嗅探额外需要 Edge/Chrome。点「一键安装全部依赖」会装前两个', '')
  } catch { /* 拿不到就不显示 */ }

  const ttsScript = join(dirname(fileURLToPath(import.meta.url)), 'tts_sambert.py')
  add('tts-script', 'Sambert 脚本', existsSync(ttsScript), existsSync(ttsScript) ? ttsScript : '缺失', '插件文件不完整，重装插件', '')

  return {
    ok: checks.every((c) => c.ok || ['uv', 'venv', 'python', 'silk', 'storyboard', 'yt-dlp', 'tts-script'].includes(c.id)),
    checks,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    dshHome: dshHome(),
  }
}

async function installDashscope() {
  const py = sambertPython()
  const uv = await whichUv()
  if (!uv) return { ok: false, error: '没找到 uv；先安装 uv' }
  const target = await resolvePythonPath(py)
  if (!target) return { ok: false, error: '找不到可用的 Python（' + py.cmd + (py.args.length ? ' ' + py.args.join(' ') : '') + '）' }
  const r = await runProcess(uv.cmd, ['pip', 'install', '--python', target, 'dashscope'], { timeout: 180_000 })
  const output = String((r.stdout || '') + (r.stderr || '')).slice(-3000)
  if (r.timedOut) return { ok: false, error: '安装超时（3 分钟）', output }
  if (r.error) return { ok: false, error: String(r.error.message || r.error), output }
  if (r.status !== 0 && py.source === 'system' && /externally.managed|EXTERNALLY-MANAGED/i.test(output)) {
    return { ok: false, error: '系统 Python 不允许直接装包；先让 B站 值班建好它的 venv，再点一次安装', output }
  }
  return { ok: r.status === 0, output }
}

// 同一时间只跑一次体检 / 一次安装；重复点击拿到的是同一个结果。
let doctorInFlight = null
let installInFlight = null
function doctorOnce(ctx) {
  if (!doctorInFlight) doctorInFlight = doctor(ctx).finally(() => { doctorInFlight = null })
  return doctorInFlight
}
function installOnce() {
  if (!installInFlight) installInFlight = installDashscope().finally(() => { installInFlight = null })
  return installInFlight
}
let ytdlpInFlight = null
function installYtdlpOnce() {
  if (!ytdlpInFlight) {
    ytdlpInFlight = (async () => {
      const uv = await whichUv()
      return video ? video.installYtdlp(uv ? uv.cmd : '') : { ok: false, error: '插件还没初始化完' }
    })().finally(() => { ytdlpInFlight = null })
  }
  return ytdlpInFlight
}

/* ───────────────────────────── 全局默认模型 ───────────────────────────── */

const COMPANION_MODEL_FILE = () => join(dshHome(), 'agents', 'companion-model.json')

function readCompanionModel() {
  const cfg = readJson(COMPANION_MODEL_FILE(), {}) || {}
  return {
    provider: String(cfg.provider || '').trim(),
    model: String(cfg.model || '').trim(),
    reasoningEffort: String(cfg.reasoningEffort || '').trim(),
    updatedAt: cfg.updatedAt || null,
  }
}

function writeCompanionModel(next) {
  const file = COMPANION_MODEL_FILE()
  try { mkdirSync(dirname(file), { recursive: true }) } catch { /* ignore */ }
  const body = { ...next, updatedAt: new Date().toISOString() }
  writeFileSync(file, JSON.stringify(body, null, 2), 'utf8')
  return body
}

/* ── 表情包图库文件夹：批量导入时直接开系统文件管理器 ── */
function memeFolderInfo() {
  const base = String(process.env.DSH_MEME_HOME || '').trim() || homedir()
  const settings = readJson(join(base, '.dsh', 'dsh-expression.json'), {}) || {}
  const packsDir = typeof settings.packsDir === 'string' && settings.packsDir.trim() !== ''
    ? settings.packsDir.trim()
    : join(base, '.dsh', 'meme-packs')
  const userPack = join(packsDir, 'dsh-meme-user')
  return {
    packsDir,
    userPack,
    packsDirExists: existsSync(packsDir),
    userPackExists: existsSync(userPack),
  }
}

/** 用系统文件管理器打开一个目录；没有 xdg-open / open / explorer 时把路径原样带回，页面可以复制。 */
function openFolderInOs(dir) {
  return new Promise((resolve) => {
    if (!dir) { resolve({ ok: false, error: '没有文件夹路径' }); return }
    try { mkdirSync(dir, { recursive: true }) } catch (error) {
      resolve({ ok: false, error: '建不了文件夹：' + String((error && error.message) || error) })
      return
    }
    const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open'
    let child = null
    try {
      child = spawn(cmd, [dir], { detached: true, stdio: 'ignore', windowsHide: true })
    } catch (error) {
      resolve({ ok: false, cmd, error: String((error && error.message) || error) })
      return
    }
    let settled = false
    const done = (ok, error) => {
      if (settled) return
      settled = true
      try { child.unref() } catch { /* ignore */ }
      resolve({ ok, cmd, error: error || '' })
    }
    child.once('error', (error) => done(false, String((error && error.message) || error)))
    child.once('spawn', () => done(true, ''))
    // 有些 Linux 桌面 / explorer 不保证触发 spawn 事件，等一小会儿也当成功
    setTimeout(() => done(true, ''), 1200)
  })
}

/* ───────────────────────────── 快照 ───────────────────────────── */

// 启动时自动识别并给 QQ 网关打补丁；状态给页面/体检用。
let qqbotPatchState = null
// 内置引擎挂载状态（已单独安装的引擎会跳过）。
let engineMounts = []
// 本地 Qwen3-TTS 小服务、视频分镜辅助（apply 时创建，卸载时清掉）
let qwen3 = null
let video = null
let voices = null
const CLONE_PREFIX = 'clone:'
const CARD_CAPTURE = join(dshHome(), 'agents', 'qq-last-card.json')

/** 群聊的记忆镜像文件名：和 dsh-world 写的时候用同一套规则（群号后 8 位字母数字）。 */
function groupMirrorPath(mainMirror, peerId) {
  const suffix = String(peerId || '').replace(/[^A-Za-z0-9]/g, '').slice(-8)
  return String(mainMirror).replace(/\.md$/i, '') + '-group-' + suffix + '.md'
}

/**
 * 把 qq-memory.json 读成页面要用的形状。
 *
 * v2（2026-11-08 起）：`{ version: 2, peers: { <peerKey>: { current, sessions } } }`，
 * 私聊和每个群各一组，各有一份镜像（群是 qq-memory-group-<后8位>.md）。
 * v1 老文件（`{ current, sessions }`）照旧能显示。
 * 纯函数（只读文件），便于测试。
 */
export function qqMemoryView(home, { tail = 12000 } = {}) {
  const agents = join(home, 'agents')
  const memFile = join(agents, 'qq-memory.json')
  const mainMirror = join(agents, 'qq-memory.md')
  const mem = readJson(memFile, {}) || {}
  const all = []
  const rows = []
  const addSessions = (list) => {
    for (const id of Array.isArray(list) ? list : []) {
      if (typeof id === 'string' && id !== '' && !all.includes(id)) all.push(id)
    }
  }
  if (mem.peers && typeof mem.peers === 'object') {
    for (const [peerKey, row] of Object.entries(mem.peers)) {
      if (!row || typeof row !== 'object') continue
      const parts = String(peerKey).split(':')
      const scope = parts[2] === 'group' ? 'group' : 'c2c'
      const peerId = parts.slice(3).join(':')
      const sessions = Array.isArray(row.sessions) ? row.sessions.filter((id) => typeof id === 'string' && id !== '') : []
      addSessions(sessions)
      const mirrorPath = scope === 'group' ? groupMirrorPath(mainMirror, peerId) : mainMirror
      rows.push({
        peerKey, scope, peerId,
        current: typeof row.current === 'string' ? row.current : '',
        sessions: sessions.length,
        mirrorPath,
        mirrorInfo: fileInfo(mirrorPath),
        updatedAt: row.updatedAt || null,
      })
    }
  } else {
    const sessions = Array.isArray(mem.sessions) ? mem.sessions.filter((id) => typeof id === 'string' && id !== '') : []
    addSessions(sessions)
    if (sessions.length > 0 || typeof mem.current === 'string') {
      rows.push({
        peerKey: 'legacy', scope: 'c2c', peerId: '',
        current: typeof mem.current === 'string' ? mem.current : '',
        sessions: sessions.length,
        mirrorPath: mainMirror,
        mirrorInfo: fileInfo(mainMirror),
        updatedAt: null,
      })
    }
  }
  // 只读一份镜像内容：挑最近更新的那份（私聊那份最常更新时就是它）
  const shown = rows
    .filter((r) => r.mirrorInfo.exists)
    .sort((a, b) => String(b.mirrorInfo.updatedAt || '').localeCompare(String(a.mirrorInfo.updatedAt || '')))[0] || null
  return {
    path: memFile,
    version: mem.peers && typeof mem.peers === 'object' ? 2 : 1,
    current: (rows.find((r) => r.scope === 'c2c' && r.current) || rows.find((r) => r.current) || {}).current || '',
    sessions: all,
    peers: rows,
    updatedAt: mem.updatedAt || null,
    mirror: shown ? readTail(shown.mirrorPath, tail) : '',
    mirrorPath: shown ? shown.mirrorPath : mainMirror,
    mirrorInfo: shown ? shown.mirrorInfo : fileInfo(mainMirror),
  }
}

function snapshot(ctx) {
  const home = dshHome()
  const bili = join(home, 'bili-duty')
  const world = join(home, 'worlds', 'default')
  const memory = qqMemoryView(home)
  const biliCfg = readJson(join(bili, 'config.json'), {}) || {}
  const biliState = readJson(join(bili, 'state.json'), {}) || {}
  const worldRun = readJson(join(world, 'world.json'), {}) || {}
  const log = readTail(join(bili, 'duty.log'), 6000)
  const tts = readTts()
  const day = new Date().toLocaleDateString('sv-SE')
  let qqService = { available: false, online: false, hasTarget: false }
  try {
    const svc = ctx && typeof ctx.get === 'function' ? ctx.get('companionQq') : null
    if (svc && typeof svc.sendImage === 'function') {
      qqService = {
        available: true,
        online: typeof svc.isOnline === 'function' ? Boolean(svc.isOnline()) : false,
        hasTarget: Boolean(svc.lastChatTarget),
      }
    }
  } catch { /* 服务还没挂上 */ }
  return {
    ok: true,
    version: PLUGIN_VERSION,
    home,
    memory,
    bili: {
      home: bili,
      config: biliCfg,
      state: biliState,
      loggedIn: existsSync(join(bili, 'bili_credential.json')),
      reportPath: join(bili, 'out', `${day}.md`),
      logTail: log,
      venvReady: existsSync(biliVenvPython()),
    },
    world: {
      home: world,
      running: worldRun.running === true,
    },
    qqService,
    qqbotPatch: qqbotPatchState,
    setup: setupStatus(),
    defaultModel: readCompanionModel(),
    engines: engineMounts,
    video: video ? video.view() : null,
    lastCard: (() => {
      const c = readJson(CARD_CAPTURE, null)
      return c ? { at: c.at || null, results: Array.isArray(c.results) ? c.results : [] } : null
    })(),
    tts: {
      provider: tts.provider,
      model: tts.model,
      voice: tts.voice,
      hasKey: String(tts.apiKey || '') !== '' || (tts.provider === 'deepseek' && sharedDeepseek.key !== ''),
      sharedKeyReady: sharedDeepseek.key !== '',
    },
  }
}

/* ───────────────────────────── 路由 ───────────────────────────── */

export async function apply(ctx) {
  pluginCtx = ctx
  // DeepSeek 官方语音共用 DSH 的大模型 Key：启动时先解析一次，之后每分钟刷新
  try { await resolveSharedDeepseekKey(true) } catch { /* Key 还没配也不影响插件加载 */ }
  ctx.effect(() => {
    const timer = setInterval(() => { void resolveSharedDeepseekKey(true) }, 60_000)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  }, 'companion.deepseek-key')
  // 自动识别已安装的 QQ 网关并打 companion 补丁（补丁被重装覆盖后，下次启动会自己补回来）。
  try {
    qqbotPatchState = ensureQqbotPatched()
    if (qqbotPatchState && qqbotPatchState.found && !qqbotPatchState.patched) {
      console.log('[companion] QQ 网关补丁未打：' + (qqbotPatchState.error || '未知原因'))
    } else if (qqbotPatchState && qqbotPatchState.changed) {
      console.log('[companion] 已给 QQ 网关打上 companion 补丁；重启 DSH 后生效')
    } else if (qqbotPatchState && qqbotPatchState.found && qqbotPatchState.patched) {
      console.log('[companion] QQ 网关补丁已就绪（' + (qqbotPatchState.version || '0.5.3') + '）')
    } else {
      console.log('[companion] 没检测到 QQ 网关；安装后重启会自动打补丁')
    }
  } catch (error) {
    qqbotPatchState = { found: false, patched: false, changed: false, supported: false, version: '', paths: [], error: String((error && error.message) || error) }
    console.log('[companion] QQ 网关补丁检测失败：' + qqbotPatchState.error)
  }
  qwen3 = createQwen3Local({ home: dshHome(), runProcess })
  video = createVideoHelper({ home: dshHome(), runProcess, bundledStoryboard: join(dirname(fileURLToPath(import.meta.url)), '..', 'vendor', 'dsh-video-storyboard') })
  voices = createVoiceStore({ home: dshHome(), runProcess })
  // 视频分镜 / 转码要靠 ffmpeg / yt-dlp：先把找到的目录补进 PATH（Windows 桌面版 PATH 常常缺）
  try {
    const added = typeof video.ensureToolPath === 'function' ? video.ensureToolPath() : []
    if (added.length) console.log('[companion] 已把工具目录补进 PATH：' + added.join(' ; '))
  } catch { /* 补不了也不影响别的 */ }
  video.sync()
  ctx.effect(() => () => {
    try { if (qwen3) qwen3.dispose() } catch { /* ignore */ }
    qwen3 = null
    video = null
    voices = null
    pluginCtx = null
  }, 'companion.local-services')
  try {
    const cfg = readTts()
    if (cfg.provider === 'qwen3-local' && cfg.qwenAutoStart) {
      const r = qwen3.start({ model: cfg.qwenModel, source: cfg.qwenSource, device: cfg.qwenDevice, port: cfg.qwenPort, host: cfg.qwenHost })
      console.log('[companion] 本地 Qwen3-TTS 自动启动：' + (r.ok ? '已开始加载' : r.error))
    }
  } catch { /* 自动启动失败不影响插件 */ }

  // QQ 小程序卡片（B站 分享等）→ 补上视频链接。网关补丁 v2 在访问控制之后调用它。
  if (typeof ctx.provide === 'function') {
    try {
      const disposeCards = ctx.provide('companionCards', {
        expand: (message) => expandCards(message, {
          storyboard: Boolean(video && video.storyboard().installed),
          captureFile: CARD_CAPTURE,
        }),
      })
      ctx.effect(() => () => { try { if (typeof disposeCards === 'function') disposeCards() } catch { /* ignore */ } }, 'companion.cards')
    } catch (error) {
      ctx.logger?.warn?.('companionCards 服务注册失败：' + String((error && error.message) || error))
    }
  }

  // 给 QQ 网关用的 TTS 服务：网关在发送 assistant 消息时调用它，把文字换成语音。
  if (typeof ctx.provide === 'function') {
    try {
      const disposeTts = ctx.provide('companionTts', {
        status: () => {
          const cfg = readTts()
          return {
            enabled: ttsEnabled(cfg),
            provider: cfg.provider,
            model: cfg.model,
            hasKey: String(cfg.apiKey || '') !== '',
          }
        },
        view: () => ttsView(),
        synthesize: async (text) => {
          const cfg = readTts()
          const result = await synthesize(cfg, text)
          // 补丁 v2 的网关按 ext 起文件名：.silk 走 QQ 原生语音；旧网关只认 .wav，照样能发
          const out = await forQq(result)
          return { buffer: out.buffer, ext: out.ext, contentType: out.contentType, provider: result.provider, model: result.model, voice: result.voice, chars: result.chars, seconds: out.seconds }
        },
      })
      ctx.effect(() => () => { try { if (typeof disposeTts === 'function') disposeTts() } catch { /* ignore */ } }, 'companion.tts')
    } catch (error) {
      ctx.logger?.warn?.('companionTts 服务注册失败：' + String((error && error.message) || error))
    }
  }

  const route = {
    kind: 'prefix',
    path: API,
    handler: async (req, res) => {
      try {
        if (!sameOrigin(req)) return sendJson(res, 403, { ok: false, error: '跨站请求被拒绝' })
        const url = new URL(req.url || '/', 'http://x')
        const path = url.pathname.slice(API.length) || '/'
        if (req.method === 'GET' && (path === '/' || path === '/state')) {
          return sendJson(res, 200, snapshot(ctx))
        }
        if (req.method === 'GET' && path === '/doctor') {
          return sendJson(res, 200, await doctorOnce(ctx))
        }
        if (req.method === 'POST' && path === '/qqbot/patch') {
          qqbotPatchState = ensureQqbotPatched()
          return sendJson(res, 200, { ok: Boolean(qqbotPatchState && qqbotPatchState.patched), ...qqbotPatchState })
        }
        if (req.method === 'POST' && path === '/engines/repair') {
          engineMounts = await repairVendoredEngines(ctx)
          return sendJson(res, 200, { ok: engineMounts.every((e) => e.installed || e.mounted), engines: engineMounts })
        }
        if (req.method === 'GET' && path === '/models') {
          const out = { providers: [], models: {} }
          try {
            const llm = ctx.get('llm')
            const list = llm && typeof llm.listProviders === 'function' ? llm.listProviders() : []
            out.providers = (Array.isArray(list) ? list : []).map((p) => ({ id: p.id || p.provider || p.name || '', label: p.label || p.name || p.id || '' })).filter((p) => p.id !== '')
            for (const p of out.providers) {
              try {
                const models = llm && typeof llm.listModels === 'function' ? await llm.listModels(p.id) : []
                out.models[p.id] = (Array.isArray(models) ? models : []).map((m) => ({ id: m.id || m.model || '', label: m.label || m.name || m.id || '' })).filter((m) => m.id !== '')
              } catch { out.models[p.id] = [] }
            }
          } catch { /* 拿不到就返回空表，页面会提示 */ }
          return sendJson(res, 200, out)
        }
        if (req.method === 'GET' && path === '/models/capabilities') {
          return sendJson(res, 200, { ok: true, ...(await listModelCapabilities(ctx)) })
        }
        if (req.method === 'POST' && path === '/models/input') {
          const body = await readBody(req)
          const provider = String(body.provider || '').trim()
          const model = String(body.model || '').trim()
          if (!provider || !model) throw badRequest('provider 和 model 都要传')
          const input = Array.isArray(body.input) ? body.input.map(String) : []
          return sendJson(res, 200, await setModelInput(ctx, { provider, model, input, reset: body.reset === true }))
        }
        if (req.method === 'GET' && path === '/model') {
          let live = null
          try {
            const sel = ctx.get('agentDefaultModel')
            live = sel && typeof sel.currentSelection === 'function' ? sel.currentSelection() : null
          } catch { live = null }
          return sendJson(res, 200, { ok: true, saved: readCompanionModel(), live })
        }
        if (req.method === 'POST' && path === '/model') {
          const body = await readBody(req)
          const provider = String(body.provider || '').trim()
          const model = String(body.model || '').trim()
          if (provider === '' || model === '') return sendJson(res, 400, { ok: false, error: 'provider 和 model 都要选' })
          const reasoningEffort = String(body.reasoningEffort || '').trim()
          const saved = writeCompanionModel({ provider, model, ...(reasoningEffort !== '' ? { reasoningEffort } : {}) })
          // 只写自己的「QQ 默认模型」文件：QQ 网关建的会话会读它（补丁 v6），B站 值班也会读它。
          // 绝不能再去改 DSH 的全局默认模型 —— 那会把网页里别的对话一起换掉（用户明确要求过）。
          let applied = null
          try {
            const qq = typeof ctx.get === 'function' ? ctx.get('companionQq') : null
            if (qq && typeof qq.applyDefaultModel === 'function') applied = await qq.applyDefaultModel()
          } catch { applied = null }
          return sendJson(res, 200, { ok: true, saved, applied })
        }
        if (req.method === 'POST' && path === '/model/clear') {
          const file = COMPANION_MODEL_FILE()
          try { if (existsSync(file)) unlinkSync(file) } catch { /* ignore */ }
          return sendJson(res, 200, { ok: true })
        }
        if (req.method === 'GET' && path === '/meme/folders') {
          return sendJson(res, 200, { ok: true, ...memeFolderInfo() })
        }
        if (req.method === 'POST' && path === '/meme/open-folder') {
          const body = await readBody(req)
          const which = body.which === 'packs' ? 'packs' : 'user'
          const before = memeFolderInfo()
          const dir = which === 'packs' ? before.packsDir : before.userPack
          const opened = await openFolderInOs(dir)
          // 打开失败也把路径带回去：页面可以显示 / 复制，让用户自己开
          return sendJson(res, 200, { ...opened, ...memeFolderInfo(), which, path: dir })
        }
        if (req.method === 'GET' && path === '/setup/plan') {
          return sendJson(res, 200, { ok: true, steps: await setupPlan() })
        }
        if (req.method === 'GET' && path === '/setup/status') {
          return sendJson(res, 200, { ok: true, ...setupStatus() })
        }
        if (req.method === 'POST' && path === '/setup/run') {
          const body = await readBody(req)
          const only = Array.isArray(body.only) ? body.only.map((x) => String(x)) : []
          return sendJson(res, 200, runSetup({ only }))
        }
        if (req.method === 'POST' && path === '/bili/setup') {
          const biliSetup = ctx.get('biliVenvSetup')
          if (!biliSetup || typeof biliSetup.runInstall !== 'function') throw badRequest('B站 内置引擎没有提供安装入口（可能用的是外部已装版本）')
          const r = biliSetup.runInstall()
          return sendJson(res, 200, { ok: true, ready: typeof biliSetup.venvReady === 'function' ? biliSetup.venvReady() : false, ...r })
        }
        if (req.method === 'POST' && path === '/doctor/install') {
          const body = await readBody(req)
          const what = String(body.what || '')
          if (what === 'yt-dlp') return sendJson(res, 200, await installYtdlpOnce())
          if (what !== 'dashscope') throw badRequest('只支持安装 dashscope / yt-dlp')
          return sendJson(res, 200, await installOnce())
        }
        if (req.method === 'GET' && path === '/tts') {
          return sendJson(res, 200, { ok: true, config: ttsView() })
        }
        if (req.method === 'POST' && path === '/tts/config') {
          const body = await readBody(req)
          const patch = {}
          for (const key of ['provider', 'baseUrl', 'model', 'voice', 'language', 'workspace', 'refAudio', 'refLanguage', 'customAudioField', 'qwenModel', 'qwenSource', 'qwenDevice', 'qwenHost', 'pipIndex']) {
            if (typeof body[key] === 'string') patch[key] = body[key].slice(0, 1000)
          }
          for (const key of ['instructions', 'refText', 'customBody']) {
            if (typeof body[key] === 'string') patch[key] = body[key].slice(0, 4000)
          }
          for (const key of ['speed', 'sampleRate', 'timeoutSec', 'qwenPort']) {
            if (body[key] !== undefined && body[key] !== '' && Number.isFinite(Number(body[key]))) patch[key] = Number(body[key])
          }
          if (typeof body.qwenAutoStart === 'boolean') patch.qwenAutoStart = body.qwenAutoStart
          if (typeof patch.customBody === 'string' && patch.customBody.trim() !== '') {
            try { JSON.parse(patch.customBody.replace(/\{\{\s*[a-z_]+\s*\}\}/gi, 'x')) } catch {
              return sendJson(res, 400, { ok: false, error: '自定义请求模板不是合法 JSON（占位符要写在引号里，例如 "text": "{{text}}"）' })
            }
          }
          if (patch.baseUrl !== undefined && patch.baseUrl.trim() !== '' && !/^https?:\/\//i.test(patch.baseUrl.trim())) {
            return sendJson(res, 400, { ok: false, error: 'Base URL 要以 http:// 或 https:// 开头' })
          }
          if (typeof body.apiKey === 'string' && body.apiKey.trim() !== '') patch.apiKey = body.apiKey.trim()
          if (body.clearKey === true) patch.apiKey = ''
          if (typeof body.autoRead === 'boolean') patch.autoRead = body.autoRead
          if (patch.provider && !TTS_PRESETS.some((p) => p.id === patch.provider)) {
            return sendJson(res, 400, { ok: false, error: '不认识的 TTS 服务：' + patch.provider })
          }
          if (patch.model !== undefined || patch.provider !== undefined) {
            const merged = { ...readTts(), ...patch }
            if (merged.provider !== 'off' && String(merged.model || '').trim() !== '') {
              try {
                assertTtsModel(merged)
              } catch (error) {
                return sendJson(res, 400, { ok: false, error: String((error && error.message) || error) })
              }
            }
          }
          if (!writeTts(patch).saved) return sendJson(res, 500, { ok: false, error: '语音设置写不进 ' + TTS_FILE + '（检查目录权限）' })
          return sendJson(res, 200, { ok: true, config: ttsView() })
        }
        if (req.method === 'POST' && path === '/tts') {
          const body = await readBody(req)
          const cfg = readTts()
          const result = await synthesize(cfg, body.text)
          res.writeHead(200, {
            'content-type': result.contentType,
            'content-length': result.buffer.length,
            'cache-control': 'no-store',
            // 头里只能放 ASCII；音色名可能是中文
            'x-companion-tts': encodeURIComponent(result.provider + '/' + result.model + '/' + result.voice),
            ...(result.seconds != null ? { 'x-companion-tts-seconds': result.seconds.toFixed(2) } : {}),
          })
          res.end(result.buffer)
          return
        }
        if (req.method === 'POST' && path === '/tts/qq') {
          const body = await readBody(req)
          // 先确认通道在，再花合成的钱
          let svc = null
          try { svc = typeof ctx.get === 'function' ? ctx.get('companionQq') : null } catch { svc = null }
          if (!svc || typeof svc.sendVoice !== 'function') throw new Error('QQ 语音通道没接上（companionQq.sendVoice 不可用）')
          const cfg = readTts()
          const result = await synthesize(cfg, body.text)
          const out = await forQq(result)
          const dir = join(dshHome(), 'agents', 'tts-out')
          mkdirSync(dir, { recursive: true })
          const file = join(dir, 'qq-' + Date.now() + '-' + Math.random().toString(16).slice(2) + '.' + out.ext)
          writeFileSync(file, out.buffer)
          try {
            // 网关补丁 v4 起 sendVoice 永远 resolve：失败时返回 { ok:false, error }，要当真检查
            const sent = await svc.sendVoice(file)
            if (sent && sent.ok === false) throw new Error('QQ 语音没发出去：' + (sent.error || '未知原因'))
          } finally {
            try { unlinkSync(file) } catch { /* ignore */ }
          }
          return sendJson(res, 200, { ok: true, bytes: out.buffer.length, seconds: out.seconds, format: out.ext, model: result.model, provider: result.provider })
        }
        if (req.method === 'POST' && path === '/tts/test') {
          const body = await readBody(req)
          const merged = effectiveCfg({ ...readTts(), ...(typeof body.provider === 'string' ? { provider: body.provider } : {}), ...(typeof body.baseUrl === 'string' ? { baseUrl: body.baseUrl.trim() } : {}), ...(typeof body.qwenPort !== 'undefined' ? { qwenPort: Number(body.qwenPort) } : {}) })
          if (CLOUD_PROVIDERS.has(merged.provider)) return sendJson(res, 200, { ok: true, detail: '云端服务不用测连接，直接点「试听」' })
          return sendJson(res, 200, await probeService(merged))
        }
        if (req.method === 'GET' && path === '/tts/local') {
          return sendJson(res, 200, { ok: true, ...(qwen3 ? await qwen3.status() : { installed: false }) })
        }
        if (req.method === 'POST' && path === '/tts/local/install') {
          const body = await readBody(req)
          const cfg = readTts()
          const device = ['auto', 'cpu', 'cuda', 'mps'].includes(body.device) ? body.device : cfg.qwenDevice
          if (!qwen3) throw new Error('插件还没初始化完')
          return sendJson(res, 200, qwen3.startInstall({ device, pipIndex: typeof body.pipIndex === 'string' ? body.pipIndex : cfg.pipIndex }))
        }
        if (req.method === 'POST' && path === '/tts/local/start') {
          const cfg = readTts()
          if (!qwen3) throw new Error('插件还没初始化完')
          return sendJson(res, 200, qwen3.start({ model: cfg.qwenModel, source: cfg.qwenSource, device: cfg.qwenDevice, port: cfg.qwenPort, host: cfg.qwenHost }))
        }
        if (req.method === 'POST' && path === '/tts/local/stop') {
          return sendJson(res, 200, qwen3 ? qwen3.stop() : { ok: true })
        }
        if (req.method === 'GET' && path === '/voices') {
          const cfg = readTts()
          return sendJson(res, 200, { ok: true, voices: voices ? voices.list() : [], current: String(cfg.voice || '').startsWith(CLONE_PREFIX) ? String(cfg.voice).slice(CLONE_PREFIX.length) : '' })
        }
        if (req.method === 'POST' && path === '/voices') {
          if (!voices) throw new Error('插件还没初始化完')
          const body = await readBody(req, 28 * 1024 * 1024)
          const meta = await voices.create({ name: body.name, refText: body.refText, language: body.language, audio: body.audio })
          return sendJson(res, 200, { ok: true, voice: meta, voices: voices.list() })
        }
        if (req.method === 'POST' && path === '/voices/update') {
          if (!voices) throw new Error('插件还没初始化完')
          const body = await readBody(req)
          return sendJson(res, 200, { ok: true, voice: voices.update(String(body.id || ''), body), voices: voices.list() })
        }
        if (req.method === 'POST' && path === '/voices/delete') {
          if (!voices) throw new Error('插件还没初始化完')
          const body = await readBody(req)
          const id = String(body.id || '')
          const cfg = readTts()
          voices.remove(id)
          // 删的正好是在用的那个：退回内置音色，免得 QQ 语音一直报错
          if (cfg.voice === CLONE_PREFIX + id) writeTts({ voice: cfg.provider === 'qwen3-vllm' ? 'vivian' : 'Vivian', refAudio: '', refText: '' })
          return sendJson(res, 200, { ok: true, voices: voices.list(), config: ttsView() })
        }
        if (req.method === 'POST' && path === '/voices/use') {
          if (!voices) throw new Error('插件还没初始化完')
          const body = await readBody(req)
          const id = String(body.id || '')
          const v = voices.get(id)
          if (!v) throw Object.assign(new Error('没有这个声音'), { status: 400 })
          const cfg = readTts()
          // 克隆只能用 Base 模型：保留 0.6B / 1.7B 的选择，换成同尺寸的 Base
          const big = /1\.7B/i.test(cfg.provider === 'qwen3-vllm' ? cfg.model : cfg.qwenModel)
          const base = big ? 'Qwen/Qwen3-TTS-12Hz-1.7B-Base' : 'Qwen/Qwen3-TTS-12Hz-0.6B-Base'
          const provider = cfg.provider === 'qwen3-vllm' ? 'qwen3-vllm' : 'qwen3-local'
          const patch = { provider, voice: CLONE_PREFIX + id, language: v.language && v.language !== 'Auto' ? v.language : cfg.language }
          let restart = false
          if (provider === 'qwen3-local') {
            restart = cfg.qwenModel !== base && Boolean(qwen3 && qwen3.isRunning())
            patch.qwenModel = base
          } else if (!/-base$/i.test(String(cfg.model || ''))) {
            patch.model = base
          }
          writeTts(patch)
          return sendJson(res, 200, { ok: true, restart, model: base, config: ttsView() })
        }
        if (req.method === 'GET' && path === '/video') {
          const view = video ? video.view() : null
          const yt = video ? await video.ytdlp() : { found: false }
          return sendJson(res, 200, { ok: true, ...(view || {}), ytdlp: yt, ffmpeg: findFfmpeg(dshHome()) || '', lastCard: readJson(CARD_CAPTURE, null) })
        }
        if (req.method === 'POST' && path === '/video/bili-login') {
          const body = await readBody(req)
          if (typeof body.on !== 'boolean') throw badRequest('要传 on: true / false')
          if (!video) throw new Error('插件还没初始化完')
          const r = video.setBiliLogin(body.on)
          return sendJson(res, r.ok ? 200 : 409, { ...r, ...video.view() })
        }
        if (req.method === 'POST' && path === '/video/sniff') {
          const body = await readBody(req)
          if (typeof body.on !== 'boolean') throw badRequest('要传 on: true / false')
          if (!video) throw new Error('插件还没初始化完')
          const r = video.setSniff(body.on)
          return sendJson(res, 200, { ...r, ...video.view() })
        }
        return sendJson(res, 404, { error: `unknown ${req.method} ${path}` })
      } catch (error) {
        let message = String((error && error.message) || error)
        try { message = redact(message, [readTts().apiKey]) } catch { /* ignore */ }
        // 4xx 是调用方能自己修的问题（参数、设置冲突、跨站），原样返回；其余上游失败当 502
        const status = Number.isInteger(error && error.status) && error.status >= 400 && error.status < 500 ? error.status
          : (error && (error.code === 'tts-off' || error.code === 'tts-config')) ? 409
            : (error && error.code === 'tts-empty') ? 422
              : (error && error.code === 'tts-local-down') ? 503 : 502
        if (res.headersSent) { try { res.end() } catch { /* ignore */ } return }
        try { return sendJson(res, status, { ok: false, error: message, ...(error && error.code ? { code: error.code } : {}) }) } catch { /* 连接已断 */ }
      }
    },
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (target) => {
      target.effect(() => target.webServer.register(route))
    })
  } else if (ctx.webServer !== undefined && ctx.webServer !== null) {
    ctx.effect(() => ctx.webServer.register(route))
  }

  // 没单独安装的引擎：从 vendor/ 自动挂载（QQ 网关不在这里）。
  try {
    engineMounts = await mountVendoredEngines(ctx)
  } catch (error) {
    engineMounts = [{ id: 'mount', pkg: 'engines', installed: false, mounted: false, error: String((error && error.message) || error) }]
    ctx.logger?.warn?.('内置引擎挂载失败：' + String((error && error.message) || error))
  }

  // 新电脑上 B站 venv 不会自己出现：挂载后自动检测一次，缺就后台开始配（uv 建 venv + 装依赖）。
  try {
    const biliSetup = ctx.get('biliVenvSetup')
    if (biliSetup && typeof biliSetup.venvReady === 'function' && !biliSetup.venvReady()) {
      const r = typeof biliSetup.runInstall === 'function' ? biliSetup.runInstall() : null
      console.log('[companion] B站 venv 未就绪，已自动开始配置：' + String((r && r.hint) || '后台安装中'))
    }
  } catch (error) {
    ctx.logger?.warn?.('B站 venv 自动配置失败：' + String((error && error.message) || error))
  }

  ctx.logger?.info?.('dsh-chat-comprehension：聚合入口已挂载（含 TTS / 斗图通道状态 / 内置引擎）')
}

// companion tts reload 1793101841

// sambert reload 1793106274

// tts service reload 1793107391

// tts validation reload 1793107503

// tts off reload 1793108970

// doctor reload 1793190861

// qqbot patch reload 1793341241

// engines integration reload 1793407885

// engines repair reload 1793412506

// engines path fix 1793412527

// actual loaded detection 1793412798

// meme status fix 1793414547

// vision reload 1793465019

// vision settings fix 1793465045

// vision export fix 1793465063

// main model vision 1793465688

// vision params fix 1793465711

// vision required fix 1793465738

// vision output schema 1793465763

// remove describe_image 1793466188

// chat persona/model 1793983325

// setup+models 1793983640

// global model ui 1793984780

// env layout + net 1793986429

// v034 1793986499

// ffmpeg probe fix 1793986613

// workspace 1793989308

// v036 1794026709

// force reload 1794026820

// cards v037 1794034628
