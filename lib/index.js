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
import { createHash, timingSafeEqual } from 'node:crypto'
import { ensureQqbotPatched } from './qqbot-patch.mjs'
import { listModelCapabilities, setModelInput } from './models.mjs'
import { expandCards } from './qq-cards.mjs'
import { silkAvailable, wavToSilk } from './silk.mjs'
import { cosyVoiceTts, customHttpTts, findFfmpeg, fishSpeechTts, gptSovitsTts, openaiLikeTts, probeService, readRefAudioBuffer, resetGptSovitsWeightsCache, sniffAudio, toWav } from './tts-local.mjs'
import { QWEN3_MODELS, QWEN3_SPEAKERS } from './qwen3-local.mjs'
import { createLocalTtsHub, engineBaseUrl, LOCAL_ENGINE_IDS, LOCAL_ENGINE_SPECS } from './tts-engines.mjs'
import { probeHardware } from './cuda-env.mjs'
import { callMcpTts, listMcpTools } from './tts-mcp-client.mjs'
import { buildMcpSetupSnippet, ensureMcpToken, handleMcpJsonRpc, listCustomModels, MCP_TOOLS, readMcpToken, registerCustomModel, removeCustomModel } from './tts-mcp-server.mjs'
import { createVideoHelper } from './video.mjs'
import { mountVendoredEngines, repairVendoredEngines } from './engines.mjs'
import { isSetupRunning, runSetup, setupPlan, setupStatus } from './setup.mjs'
import { createVoiceStore } from './voices.mjs'
import { lookup as dnsLookup } from 'node:dns/promises'
import { chmodSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isIP } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_AGENT_MODE_PRESET, DEFAULT_QQ_PRESET, detectDshRuntimeVersion, isValidPresetId, listDshPresets, readCompanionPreset, resolveDshPresetEra, resolveEffectiveDefaultPreset, resolveFallbackPreset, writeCompanionPreset } from '../vendor/dsh-agent-md/lib/chat-presets.js'
import { qqBotConfigSummary } from '../vendor/dsh-agent-md/lib/qq.js'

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

const MCP_TOKEN_ALLOWED_PATHS = new Set([
  API + '/mcp',
  API + '/tts',
  API + '/tts/hardware',
  API + '/tts/engines',
  API + '/tts/engines/start',
  API + '/tts/engines/stop',
  API + '/voices',
])

function readHeaderValue(headers, name) {
  if (!headers) return ''
  if (typeof headers.get === 'function') return String(headers.get(name) || '')
  const v = headers[name] ?? headers[name.toLowerCase()]
  if (Array.isArray(v)) return String(v[0] || '')
  return typeof v === 'string' ? v : ''
}

export function hasValidMcpToken(req, home = dshHome()) {
  const expected = readMcpToken(home)
  if (!expected) return false
  const auth = readHeaderValue(req && req.headers, 'authorization').trim()
  let candidate = ''
  if (/^bearer\s+/i.test(auth)) candidate = auth.slice(7).trim()
  else candidate = readHeaderValue(req && req.headers, 'x-companion-token').trim()
  if (!candidate) return false
  const a = Buffer.from(candidate, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  try { return timingSafeEqual(a, b) } catch { return false }
}

/** 检测是否为 `--help` / `--version` 命令行调用（避免执行补丁、写盘或挂载副作用）。 */
export function isHelpInvocation(ctx) {
  try {
    const cmdline = ctx && typeof ctx.get === 'function' ? ctx.get('cmdlineArgs') : null
    const args = cmdline && typeof cmdline.get === 'function' ? cmdline.get() : null
    if (Array.isArray(args)) {
      const stopAt = args.indexOf('--')
      const flags = stopAt >= 0 ? args.slice(0, stopAt) : args
      if (flags.some((a) => a === '--help' || a === '-h' || a === '--version' || a === '-V')) return true
    }
  } catch { /* ignore */ }
  return false
}

function isContextInactive(ctx) {
  try {
    const fiber = ctx && ctx.fiber
    if (fiber && (fiber.uid === null || (typeof fiber.state === 'number' && fiber.state >= 3))) return true
    const rootFiber = ctx && ctx.root && ctx.root.fiber
    if (rootFiber && (rootFiber.uid === null || (typeof rootFiber.state === 'number' && rootFiber.state >= 3))) return true
  } catch { /* ignore */ }
  return false
}

function activeProfileHint(ctx) {
  try {
    const pc = ctx && typeof ctx.get === 'function' ? ctx.get('profileContext') : null
    if (pc && typeof pc === 'object') {
      return {
        activeProfile: typeof pc.name === 'string' ? pc.name : '',
        activeProfileDir: typeof pc.dir === 'string' ? pc.dir : '',
      }
    }
  } catch { /* ignore */ }
  return { activeProfile: '', activeProfileDir: '' }
}

/** DSH 0.3.0+ 传入 peer（含 principal.kind）；DSH 0.2.x 为 undefined（仅本机访问）。 */
export function isOwnerPeer(peer) {
  if (!peer || typeof peer !== 'object') return true
  const kind = peer.principal && typeof peer.principal.kind === 'string' ? peer.principal.kind : ''
  return kind === '' || kind === 'owner'
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

function isPrivateV4(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!m) return false
  const [a, b] = [Number(m[1]), Number(m[2])]
  if (m.some((_, i) => i > 0 && Number(m[i]) > 255)) return false
  return a === 0 || a === 10 || (a === 100 && b >= 64 && b <= 127) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || a === 127 || a >= 224
}

function isPrivateIp(raw) {
  const ip = String(raw || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]
  if (!ip) return true
  if (isIP(ip) === 4) return isPrivateV4(ip)
  if (isIP(ip) === 6) {
    if (ip === '::' || ip === '::1') return true
    if (ip.startsWith('::ffff:')) {
      const mapped = ip.slice(7)
      if (isIP(mapped) === 4) return isPrivateV4(mapped)
      const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped)
      if (hex) {
        const hi = parseInt(hex[1], 16)
        const lo = parseInt(hex[2], 16)
        return isPrivateV4(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`)
      }
      return true
    }
    return /^fe[89ab]/i.test(ip) || /^f[cd]/i.test(ip) || /^ff/i.test(ip)
  }
  return false
}

function isLocalOrLanV4(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!m) return false
  const [a, b] = [Number(m[1]), Number(m[2])]
  if (m.some((_, i) => i > 0 && Number(m[i]) > 255)) return false
  return a === 127 || a === 10 || (a === 100 && b >= 64 && b <= 127) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

/** 校验 Host 是否为本机回环或局域网 IP 字面量（拒绝任意域名与 0.0.0.0/169.254/组播，防止 DNS Rebinding 绕过）。 */
export function hostIsLocalOrLan(req) {
  const raw = String((req && req.headers && req.headers.host) || '').trim()
  if (!raw) return true
  const name = (raw.startsWith('[') ? raw.slice(0, raw.indexOf(']') + 1) : raw.split(':')[0]).toLowerCase()
  if (LOOPBACK_HOSTS.has(name)) return true
  if (name.startsWith('[')) {
    const v6 = name.slice(1, -1).split('%')[0]
    return v6 === '::1' || /^fe[89ab]/i.test(v6) || /^f[cd]/i.test(v6)
  }
  if (isIP(name) === 4) return isLocalOrLanV4(name)
  return false
}

async function assertPublicHttpUrl(raw) {
  let u
  try { u = new URL(String(raw || '').trim()) } catch { throw new Error('返回的音频地址无效') }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('音频地址协议不被允许')
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('拒绝访问本机或内网音频地址：' + host)
  }
  if (isIP(host) && isPrivateIp(host)) throw new Error('拒绝访问本机或内网 IP：' + host)
  if (!isIP(host)) {
    let addrs = []
    try { addrs = await dnsLookup(host, { all: true }) } catch { addrs = [] }
    for (const a of addrs) {
      if (isPrivateIp(a.address)) throw new Error('拒绝访问解析到内网的音频地址：' + host)
    }
  }
  return u
}

async function safePublicFetch(rawUrl, opts = {}, maxRedirects = 5) {
  let current = (await assertPublicHttpUrl(rawUrl)).href
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await fetch(current, { ...opts, redirect: 'manual' })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (!loc) return res
      try { await res.body?.cancel?.() } catch {}
      if (hop === maxRedirects) throw new Error('音频下载重定向次数过多')
      current = (await assertPublicHttpUrl(new URL(loc, current).href)).href
      continue
    }
    return res
  }
  throw new Error('音频下载重定向次数过多')
}

/**
 * 这些接口能改模型/语音配置、能触发安装脚本、能读聊天记忆，必须只给本页面用。
 * 1) 校验 Host 必须为回环地址或局域网 IP 字面量（防 DNS Rebinding）；
 * 2) 拒绝 cross-site 并核对 Origin 与 Host；
 * 3) Electron file:/app:/null 来源仅在带自定义头 `x-companion-client: 1` 时放行。
 */
export function sameOrigin(req) {
  if (!hostIsLocalOrLan(req)) return false
  const headers = (req && req.headers) || {}
  const site = String(headers['sec-fetch-site'] || '').trim().toLowerCase()
  if (site === 'cross-site') return false
  if (site !== '' && site !== 'same-origin' && site !== 'same-site' && site !== 'none') return false
  const origin = String(headers.origin || '').trim()
  const host = String(headers.host || '').trim()
  if (origin !== '') {
    if (origin === 'null' || /^(file|app|dsh):/i.test(origin)) {
      return String(headers['x-companion-client'] || '') === '1'
    }
    let parsed = null
    try { parsed = new URL(origin) } catch { return false }
    if (!/^https?:$/.test(parsed.protocol)) return false
    if (host === '' || parsed.host.toLowerCase() !== host.toLowerCase()) return false
  }
  return true
}

const MAX_CLOUD_AUDIO_BYTES = 64 * 1024 * 1024

async function readLimitedBuffer(res, label, maxBytes = MAX_CLOUD_AUDIO_BYTES) {
  const cl = Number(res.headers.get('content-length') || 0)
  if (Number.isFinite(cl) && cl > maxBytes) {
    try { await res.body?.cancel?.() } catch {}
    throw new Error(label + ' 返回音频超过 64MB 上限')
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.byteLength > maxBytes) throw new Error(label + ' 返回音频超过 64MB 上限')
    return buf
  }
  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        try { await reader.cancel() } catch {}
        throw new Error(label + ' 返回音频超过 64MB 上限')
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    try { reader.releaseLock() } catch {}
  }
  return Buffer.concat(chunks, total)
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

/* ─────────────────────────── UI / 引导 / 液态玻璃外观设置 ─────────────────────────── */

const uiFile = () => join(dshHome(), 'agents', 'companion-ui.json')
const UI_DEFAULTS = {
  onboardingDone: false,
  theme: {
    preset: 'cyber-mint',   // cyber-mint | sky-glass | neon-night | sakura-breeze
    opacity: 0.72,          // 卡片不透明度 0.25 ~ 0.96
    blur: 22,               // 液态玻璃模糊半径 px (0 ~ 40)
    saturate: 165,          // 背景色彩饱和度 % (100 ~ 240)
    gloss: 0.65,            // 苹果液态玻璃高光折射强度 (0 ~ 1)
    radius: 22,             // 卡片圆角 px (10 ~ 32)
    glow: 0.55,             // 赛博霓虹光晕强度 (0 ~ 1)
    fontSize: 13.5,         // 基准字号 px (12 ~ 16)
  },
}

const VALID_THEME_PRESETS = new Set(['cyber-mint', 'sky-glass', 'neon-night', 'sakura-breeze'])
const clamp = (v, min, max, fallback) => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback
}

function readUi() {
  const saved = readJson(uiFile(), {}) || {}
  const st = (saved.theme && typeof saved.theme === 'object') ? saved.theme : {}
  const d = UI_DEFAULTS.theme
  return {
    onboardingDone: saved.onboardingDone === true,
    theme: {
      preset: VALID_THEME_PRESETS.has(st.preset) ? st.preset : d.preset,
      opacity: clamp(st.opacity, 0.25, 0.96, d.opacity),
      blur: clamp(st.blur, 0, 40, d.blur),
      saturate: clamp(st.saturate, 100, 240, d.saturate),
      gloss: clamp(st.gloss, 0, 1, d.gloss),
      radius: clamp(st.radius, 10, 32, d.radius),
      glow: clamp(st.glow, 0, 1, d.glow),
      fontSize: clamp(st.fontSize, 12, 16, d.fontSize),
    },
  }
}

function writeUi(patch) {
  const cur = readUi()
  const next = {
    onboardingDone: typeof patch?.onboardingDone === 'boolean' ? patch.onboardingDone : cur.onboardingDone,
    theme: { ...cur.theme },
  }
  if (patch && patch.resetTheme === true) {
    next.theme = { ...UI_DEFAULTS.theme }
  } else if (patch && patch.theme && typeof patch.theme === 'object') {
    const t = patch.theme
    const d = cur.theme
    next.theme = {
      preset: VALID_THEME_PRESETS.has(t.preset) ? t.preset : d.preset,
      opacity: clamp(t.opacity, 0.25, 0.96, d.opacity),
      blur: clamp(t.blur, 0, 40, d.blur),
      saturate: clamp(t.saturate, 100, 240, d.saturate),
      gloss: clamp(t.gloss, 0, 1, d.gloss),
      radius: clamp(t.radius, 10, 32, d.radius),
      glow: clamp(t.glow, 0, 1, d.glow),
      fontSize: clamp(t.fontSize, 12, 16, d.fontSize),
    }
  }
  const file = uiFile()
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(next, null, 2), 'utf8')
    return { saved: true, ui: next }
  } catch {
    return { saved: false, ui: next }
  }
}

/* ───────────────────────────── TTS ───────────────────────────── */

const ttsFile = () => join(dshHome(), 'agents', 'companion-tts.json')
function defaultLocalEngines() {
  const out = {}
  for (const id of LOCAL_ENGINE_IDS) {
    const spec = LOCAL_ENGINE_SPECS[id]
    out[id] = {
      model: spec.defaultModel,
      source: 'modelscope',
      device: 'auto',
      cudaTag: 'auto',
      port: spec.defaultPort,
      host: '127.0.0.1',
      autoStart: false,
    }
  }
  return out
}
const TTS_DEFAULTS = {
  provider: 'off',
  apiKey: '',
  baseUrl: '',
  model: '',
  voice: '',
  language: 'Chinese',
  workspace: '',
  autoRead: false,
  // 本地 / 自建模型用到的字段（云端预设忽略它们）
  localVoiceMode: 'clone', // 'clone'（样本克隆，推荐） | 'prompt'（写提示词合成）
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
  // 本地 CUDA 训练语音模型 MCP 客户端配置
  mcpTransport: 'http',
  mcpUrl: 'http://127.0.0.1:8765/mcp',
  mcpCommand: '',
  mcpArgs: '',
  mcpCwd: '',
  mcpTool: '',
  customModelId: '',
  localEngines: defaultLocalEngines(),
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
      const m = line.match(/^\s*DEEPSEEK_API_KEY\s*:\s*([^#\r\n]+?)\s*(?:#.*)?$/)
      if (!m) continue
      const value = m[1].trim().replace(/^['"]|['"]$/g, '')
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
const LOCAL_PROVIDERS = new Set(['qwen3-local', 'qwen3-vllm', 'openai-local', 'gpt-sovits', 'cosyvoice', 'fish-speech', 'mcp-local', 'custom-http'])
const TTS_PRESETS = [
  {
    id: 'off',
    name: '只发送文字（默认）',
    baseUrl: '',
    model: '',
    voice: '',
    language: 'Auto',
    note: '默认只发送文字，零配置且不占内存/显存。需要语音时，可在上方下拉切换到云端（DeepSeek / 百炼）或本地 CUDA 大模型 / MCP 语音服务。',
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
    id: 'mcp-local',
    group: 'local',
    name: '本地 CUDA 语音 MCP 服务（接入自训模型）',
    baseUrl: 'http://127.0.0.1:8765/mcp',
    model: 'mcp-local',
    voice: '',
    language: 'Auto',
    note: '通过标准 MCP 协议（HTTP 或 stdio）接入你自己电脑上用 CUDA 训练的语音模型服务；支持「样本克隆」和「写提示词」两种方式。',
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

function sanitizeLocalEngines(raw, legacy = {}) {
  const base = defaultLocalEngines()
  const src = raw && typeof raw === 'object' ? raw : {}
  for (const id of LOCAL_ENGINE_IDS) {
    const spec = LOCAL_ENGINE_SPECS[id]
    const row = src[id] && typeof src[id] === 'object' ? src[id] : {}
    const def = base[id]
    const model = typeof row.model === 'string' && row.model.trim() ? row.model.trim().slice(0, 200) : def.model
    const source = ['modelscope', 'huggingface', 'hf-mirror'].includes(row.source) ? row.source : def.source
    const device = ['auto', 'cuda', 'mps', 'cpu'].includes(row.device) ? row.device : def.device
    const cudaTag = ['auto', 'cu128', 'cu126', 'cu124', 'cu121', 'cu118', 'cpu'].includes(String(row.cudaTag || '').toLowerCase())
      ? String(row.cudaTag).toLowerCase() : 'auto'
    const port = Math.max(1024, Math.min(65535, Number(row.port) || spec.defaultPort))
    const host = row.host === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1'
    const autoStart = row.autoStart === true
    base[id] = { model, source, device, cudaTag, port, host, autoStart }
  }
  // 保持 legacy qwen* 与 localEngines['qwen3-local'] 同步
  if (legacy && typeof legacy === 'object') {
    const q = base['qwen3-local']
    if (typeof legacy.qwenModel === 'string' && legacy.qwenModel.trim()) q.model = legacy.qwenModel.trim()
    if (['modelscope', 'huggingface', 'hf-mirror'].includes(legacy.qwenSource)) q.source = legacy.qwenSource
    if (['auto', 'cuda', 'mps', 'cpu'].includes(legacy.qwenDevice)) q.device = legacy.qwenDevice
    if (Number(legacy.qwenPort) >= 1024 && Number(legacy.qwenPort) <= 65535) q.port = Number(legacy.qwenPort)
    if (legacy.qwenHost === '0.0.0.0' || legacy.qwenHost === '127.0.0.1') q.host = legacy.qwenHost
    if (typeof legacy.qwenAutoStart === 'boolean') q.autoStart = legacy.qwenAutoStart
  }
  return base
}

function readTts() {
  const saved = readJson(ttsFile(), {}) || {}
  const out = { ...TTS_DEFAULTS, localEngines: defaultLocalEngines() }
  for (const key of Object.keys(TTS_DEFAULTS)) {
    if (key === 'localEngines') continue
    if (saved[key] !== undefined && saved[key] !== null) out[key] = saved[key]
  }
  if (typeof out.apiKey !== 'string') out.apiKey = ''
  out.localEngines = sanitizeLocalEngines(saved.localEngines, {
    qwenModel: out.qwenModel,
    qwenSource: out.qwenSource,
    qwenDevice: out.qwenDevice,
    qwenPort: out.qwenPort,
    qwenHost: out.qwenHost,
    qwenAutoStart: out.qwenAutoStart,
  })
  return out
}

function isManagedLoopbackUrl(provider, rawUrl, engPort) {
  const s = String(rawUrl || '').trim().replace(/\/+$/, '')
  if (!s) return true
  const spec = LOCAL_ENGINE_SPECS[provider]
  if (!spec) return false
  const defUrl = engineBaseUrl(provider, engPort || spec.defaultPort).replace(/\/+$/, '')
  const origDefUrl = engineBaseUrl(provider, spec.defaultPort).replace(/\/+$/, '')
  if (s === defUrl || s === origDefUrl) return true
  try {
    const u = new URL(s)
    const host = u.hostname.toLowerCase()
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80))
    const p = Number(engPort) || spec.defaultPort
    if ((host === '127.0.0.1' || host === 'localhost' || host === '::1') && (port === p || port === spec.defaultPort)) {
      return true
    }
  } catch { /* ignore */ }
  return false
}

/** 这套配置能不能真的合成（QQ 网关、页面、体检都用这一个判断）。 */
export function ttsEnabled(rawCfg) {
  if (!rawCfg || rawCfg.provider === 'off') return false
  const cfg = applyCustomModelOverlay(rawCfg)
  if (!cfg || cfg.provider === 'off') return false
  if (cfg.provider === 'deepseek') {
    return String(cfg.model || '').trim() !== '' && sharedDeepseek.key !== ''
  }
  if (CLOUD_PROVIDERS.has(cfg.provider)) return String(cfg.apiKey || '') !== '' && String(cfg.model || '').trim() !== ''
  if (LOCAL_ENGINE_SPECS[cfg.provider]) {
    if (cfg._customBaseUrl && /^https?:\/\//i.test(cfg._customBaseUrl)) return true
    if (ttsHub && ttsHub.isInstalled(cfg.provider) && ttsHub.isRunning(cfg.provider)) return true
    // 内置 qwen3-local 仅支持本机托管进程；其余 4 个引擎若用户显式填了非默认本机端口的外部/局域网地址也算已启用
    if (cfg.provider === 'qwen3-local') return false
    const eng = (cfg.localEngines && cfg.localEngines[cfg.provider]) || {}
    const explicit = String(cfg.baseUrl || '').trim()
    return /^https?:\/\//i.test(explicit) && !isManagedLoopbackUrl(cfg.provider, explicit, eng.port)
  }
  if (cfg.provider === 'mcp-local') {
    return cfg.mcpTransport === 'stdio'
      ? String(cfg.mcpCommand || '').trim() !== ''
      : /^https?:\/\//i.test(String(cfg.mcpUrl || cfg.baseUrl || '').trim())
  }
  if (LOCAL_PROVIDERS.has(cfg.provider)) return /^https?:\/\//i.test(String(cfg.baseUrl || '').trim())
  return false
}

/** 本地托管引擎自动同步端口地址；自定义模型或用户填了远程/局域网地址则尊重用户填写。 */
export function effectiveCfg(cfg) {
  if (!LOCAL_ENGINE_SPECS[cfg.provider]) return cfg
  const eng = (cfg.localEngines && cfg.localEngines[cfg.provider]) || {}
  const customBase = String(cfg._customBaseUrl || '').trim()
  if (cfg.provider === 'qwen3-local') {
    const port = Math.max(1024, Math.min(65535, Number(cfg.qwenPort || eng.port) || 8077))
    const managedKey = (!customBase && ttsHub && typeof ttsHub.getApiKey === 'function') ? ttsHub.getApiKey('qwen3-local') : ''
    return {
      ...cfg,
      baseUrl: customBase || ('http://127.0.0.1:' + port + '/v1'),
      model: cfg.qwenModel || eng.model || cfg.model,
      ...(managedKey ? { apiKey: managedKey } : {}),
    }
  }
  const managedRunning = Boolean(ttsHub && ttsHub.isRunning(cfg.provider))
  const explicitUrl = String(cfg.baseUrl || '').trim()
  const baseUrl = customBase || ((managedRunning || !explicitUrl) ? engineBaseUrl(cfg.provider, eng.port) : explicitUrl)
  const model = cfg.model || eng.model || LOCAL_ENGINE_SPECS[cfg.provider].defaultModel
  return { ...cfg, baseUrl, model }
}

function writeTts(patch) {
  const prev = readTts()
  const next = { ...prev, ...(patch || {}) }
  const mergedEngines = { ...(prev.localEngines || defaultLocalEngines()) }
  if (patch && patch.localEngines && typeof patch.localEngines === 'object') {
    for (const id of LOCAL_ENGINE_IDS) {
      if (patch.localEngines[id] && typeof patch.localEngines[id] === 'object') {
        mergedEngines[id] = { ...(mergedEngines[id] || {}), ...patch.localEngines[id] }
      }
    }
  }
  // 如果改了 legacy qwen*，同步进 localEngines['qwen3-local']；如果改了 localEngines['qwen3-local']，同步回 legacy qwen*
  const legacyPatch = {}
  for (const k of ['qwenModel', 'qwenSource', 'qwenDevice', 'qwenPort', 'qwenHost', 'qwenAutoStart']) {
    if (patch && k in patch) legacyPatch[k] = patch[k]
  }
  const cleanEngines = sanitizeLocalEngines(mergedEngines, legacyPatch)
  const qEng = cleanEngines['qwen3-local']
  const cleanProvider = String(next.provider || 'off')
  let cleanCustomModelId = String(next.customModelId || '').trim().slice(0, 60)
  // 切回关闭/云端，或自定义模型已删除/与目标引擎不匹配时自动清空 customModelId，防止粘滞劫持
  if (cleanProvider === 'off' || CLOUD_PROVIDERS.has(cleanProvider)) {
    cleanCustomModelId = ''
  } else if (cleanCustomModelId) {
    const foundCustom = listCustomModels(dshHome()).find((m) => m && m.id === cleanCustomModelId)
    if (!foundCustom || (foundCustom.engine && foundCustom.engine !== cleanProvider)) {
      cleanCustomModelId = ''
    }
  }
  const cleanLocalVoiceMode = (next.localVoiceMode === 'prompt' && PROMPT_CAPABLE_LOCAL.has(cleanProvider)) ? 'prompt' : 'clone'
  const clean = {
    provider: cleanProvider,
    // 已有的 Key 保留（切回别的预设还要用）；DeepSeek 预设合成时会强制用 DSH 那份，不会误用这个
    apiKey: String(next.apiKey || ''),
    baseUrl: String(next.baseUrl || '').trim(),
    model: String(next.model || '').trim(),
    voice: String(next.voice || '').trim(),
    language: String(next.language || 'Auto').trim() || 'Auto',
    workspace: String(next.workspace || '').trim(),
    autoRead: next.autoRead === true,
    localVoiceMode: cleanLocalVoiceMode,
    instructions: String(next.instructions || '').slice(0, 1000),
    refAudio: String(next.refAudio || '').trim().slice(0, 1000),
    refText: String(next.refText || '').slice(0, 1000),
    refLanguage: String(next.refLanguage || '').trim().slice(0, 40),
    speed: Math.max(0.25, Math.min(4, Number(next.speed) || 1)),
    sampleRate: [0, 8000, 16000, 22050, 24000, 32000, 44100, 48000].includes(Number(next.sampleRate)) ? Number(next.sampleRate) : 0,
    timeoutSec: Math.max(10, Math.min(900, Number(next.timeoutSec) || 180)),
    customBody: String(next.customBody || '').slice(0, 4000),
    customAudioField: String(next.customAudioField || 'audio').trim().slice(0, 120) || 'audio',
    qwenModel: qEng.model,
    qwenSource: qEng.source,
    qwenDevice: qEng.device,
    qwenPort: qEng.port,
    qwenHost: qEng.host,
    qwenAutoStart: qEng.autoStart === true,
    pipIndex: /^https?:\/\//i.test(String(next.pipIndex || '').trim()) ? String(next.pipIndex).trim() : '',
    mcpTransport: next.mcpTransport === 'stdio' ? 'stdio' : 'http',
    mcpUrl: String(next.mcpUrl || '').trim().slice(0, 500),
    mcpCommand: String(next.mcpCommand || '').trim().slice(0, 300),
    mcpArgs: String(next.mcpArgs || '').trim().slice(0, 1000),
    mcpCwd: String(next.mcpCwd || '').trim().slice(0, 500),
    mcpTool: String(next.mcpTool || '').trim().slice(0, 120),
    customModelId: cleanCustomModelId,
    localEngines: cleanEngines,
  }
  const file = ttsFile()
  try {
    mkdirSync(join(dshHome(), 'agents'), { recursive: true })
    writeFileSync(file, JSON.stringify(clean, null, 2), { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(file, 0o600) } catch { /* Windows 忽略 */ }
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
    localVoiceMode: cfg.localVoiceMode === 'prompt' ? 'prompt' : 'clone',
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
    mcpTransport: cfg.mcpTransport || 'http',
    mcpUrl: cfg.mcpUrl || '',
    mcpCommand: cfg.mcpCommand || '',
    mcpArgs: cfg.mcpArgs || '',
    mcpCwd: cfg.mcpCwd || '',
    mcpTool: cfg.mcpTool || '',
    customModelId: cfg.customModelId || '',
    localEngines: cfg.localEngines,
    enabled: ttsEnabled(cfg),
    needsKey: CLOUD_PROVIDERS.has(cfg.provider) && cfg.provider !== 'deepseek',
    local: LOCAL_PROVIDERS.has(cfg.provider),
    managedLocal: Boolean(LOCAL_ENGINE_SPECS[cfg.provider]),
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
    file: ttsFile(),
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
  const buffer = await readLimitedBuffer(res, 'DeepSeek 语音')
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
  const url = data && data.output && data.output.audio ? String(data.output.audio.url || '') : ''
  if (!url) throw new Error('百炼 TTS 没有返回音频地址')
  const audio = await safePublicFetch(url, { signal: AbortSignal.timeout(60_000) })
  if (!audio.ok) throw new Error('下载百炼音频失败：HTTP ' + audio.status)
  const buffer = await readLimitedBuffer(audio, '百炼音频')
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
  const buffer = await readLimitedBuffer(res, 'OpenAI 兼容 TTS')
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
    if (id === 'fmt ' && size >= 16 && offset + 24 <= buffer.length && offset + 8 + size <= buffer.length) {
      byteRate = buffer.readUInt32LE(offset + 16)
    }
    if (id === 'data') {
      const remaining = buffer.length - offset - 8
      const validSize = size > 0 && size <= remaining
      const actual = validSize ? size : remaining
      const out = Buffer.from(buffer)
      if (!validSize) out.writeUInt32LE(actual, offset + 4)
      if (out.readUInt32LE(4) !== out.length - 8) out.writeUInt32LE(out.length - 8, 4)
      return { buffer: out, seconds: byteRate > 0 ? actual / byteRate : null }
    }
    if (size > buffer.length - offset - 8) break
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

const PROMPT_CAPABLE_LOCAL = new Set(['qwen3-local', 'qwen3-vllm', 'mcp-local'])
const CLONE_ONLY_LOCAL = new Set(['gpt-sovits', 'cosyvoice', 'fish-speech'])

function applyCustomModelOverlay(rawCfg) {
  if (!rawCfg || !rawCfg.customModelId) return rawCfg
  const custom = listCustomModels(dshHome()).find((m) => m.id === rawCfg.customModelId)
  if (!custom) return rawCfg
  const nextProvider = custom.engine || rawCfg.provider
  const next = {
    ...rawCfg,
    provider: nextProvider,
    ...(custom.baseUrl ? { baseUrl: custom.baseUrl, _customBaseUrl: custom.baseUrl, ...(nextProvider === 'mcp-local' ? { mcpUrl: custom.baseUrl } : {}) } : {}),
    ...(custom.checkpointDir && LOCAL_ENGINE_SPECS[nextProvider] ? { model: custom.checkpointDir, ...(nextProvider === 'qwen3-local' ? { qwenModel: custom.checkpointDir } : {}) } : {}),
    ...(custom.gptWeights ? { gptWeights: custom.gptWeights } : {}),
    ...(custom.sovitsWeights ? { sovitsWeights: custom.sovitsWeights } : {}),
    ...(custom.refAudio && !rawCfg.refAudio ? { refAudio: custom.refAudio } : {}),
    ...(custom.refText && !rawCfg.refText ? { refText: custom.refText } : {}),
    _customModelName: custom.name || custom.id,
    _customRefAudio: custom.refAudio || '',
  }
  return next
}

function isInsideVoicesDir(filePath) {
  if (!filePath || filePath.startsWith('data:')) return true
  const root = join(dshHome(), 'tts-qwen3', 'voices')
  try {
    const rt = realpathSync(filePath)
    const rr = realpathSync(root)
    const nt = process.platform === 'win32' ? rt.toLowerCase() : rt
    const nr = process.platform === 'win32' ? rr.toLowerCase() : rr
    return nt === nr || nt.startsWith(nr + sep)
  } catch {
    return false
  }
}

async function synthesize(rawCfg, text) {
  let cfg = effectiveCfg(applyCustomModelOverlay(rawCfg))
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
    if (LOCAL_ENGINE_SPECS[cfg.provider]) {
      throw ttsError(`本地语音服务（${LOCAL_ENGINE_SPECS[cfg.provider].shortName}）未启动；请先到「语音」页安装并启动，或填写外部服务地址`, 'tts-local-down')
    }
    throw ttsError('还没有填本地服务地址（语音未启用，只发文字）', 'tts-off')
  }
  assertTtsModel(cfg)
  const trimmed = typeof text === 'string' ? text.trim() : ''
  if (trimmed === '') throw badRequest('要读的文字是空的')
  const result = await synthesizeRaw(cfg, trimmed)
  // 本地服务可能回 mp3 / flac / 裸 PCM：统一成 WAV 才能判空、算时长、转 SILK
  const unified = await toWav(result.buffer, { run: runProcess, pcmRate: result.pcmRate || cfg.sampleRate || 24000, expect: result.expect || '', home: dshHome() })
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
      const meta = { provider: cfg.provider, model: cfg._customModelName || cfg.model || cfg.provider, voice: cfg.voice || '', chars: trimmed.length, contentType: 'audio/wav' }
      let use = cfg
      const allowedVoiceDirs = [join(dshHome(), 'tts-qwen3', 'voices')]
      const allowedCustomFiles = use._customRefAudio ? [use._customRefAudio] : []
      const refOpts = { allowedDirs: allowedVoiceDirs, allowedFiles: allowedCustomFiles }
      // 角色声音克隆统一解析：支持 Qwen3-TTS / vLLM-Omni / CosyVoice / Fish-Speech / GPT-SoVITS / MCP
      // 注意：openai-local / custom-http 不属于克隆专属引擎，绝不能因残留 localVoiceMode='prompt' 被 400 拒绝
      const mode = (cfg.localVoiceMode === 'prompt' && PROMPT_CAPABLE_LOCAL.has(cfg.provider)) ? 'prompt' : 'clone'
      if (cfg.localVoiceMode === 'prompt' && CLONE_ONLY_LOCAL.has(cfg.provider) && !String(cfg.refAudio || '').trim() && !String(cfg.voice || '').startsWith(CLONE_PREFIX)) {
        throw badRequest(`${cfg.provider} 不支持纯提示词合成，请切换到「样本克隆」并选择参考音频`)
      }
      if (mode === 'clone' && String(cfg.voice || '').startsWith(CLONE_PREFIX)) {
        const cloneId = String(cfg.voice).slice(CLONE_PREFIX.length)
        const stored = voices ? voices.get(cloneId) : null
        const manualRef = String(cfg.refAudio || '').trim()
        // 如果用户手填了与当前 clone 角色不同的 refAudio，优先使用用户手填路径，不被残留 voice:'clone:...' 覆盖
        if (manualRef && (!stored || (manualRef !== stored.path && !manualRef.startsWith('data:')))) {
          use = { ...use, voice: '' }
        } else {
          const asDataUri = cfg.provider === 'qwen3-vllm'
          const ref = voices ? voices.refFor(cloneId, { asDataUri }) : null
          if (!ref) throw ttsError('选中的角色声音不见了；到「语音」页重新选一个', 'tts-config')
          use = {
            ...use,
            voice: '',
            refAudio: ref.refAudio,
            refText: ref.refText,
            refLanguage: ref.language || cfg.refLanguage,
            ...(cfg.provider === 'qwen3-local' || cfg.provider === 'qwen3-vllm' ? { instructions: '' } : {}),
          }
          meta.voice = ref.name
        }
      } else if (mode === 'prompt') {
        use = { ...use, refAudio: '', refText: '', voice: String(use.voice || '').startsWith(CLONE_PREFIX) ? '' : use.voice }
      }
      // 自定义模型登记的 refAudio 若在 voices 目录外，转为 data URI 传给 qwen3-local，既不破坏目录沙箱又能正常克隆
      if (cfg.provider === 'qwen3-local' && use.refAudio && !use.refAudio.startsWith('data:') && !isInsideVoicesDir(use.refAudio)) {
        const refBuf = readRefAudioBuffer(use.refAudio, refOpts)
        if (refBuf) {
          const mimeMap = { wav: 'audio/wav', mp3: 'audio/mpeg', flac: 'audio/flac', ogg: 'audio/ogg' }
          const mime = mimeMap[sniffAudio(refBuf)] || 'audio/wav'
          use = { ...use, refAudio: `data:${mime};base64,` + refBuf.toString('base64') }
        }
      }
      if (cfg.provider === 'mcp-local') {
        const mcpAllowedDirs = [join(dshHome(), 'tts-qwen3', 'voices'), join(dshHome(), 'agents', 'tts-mcp-out'), tmpdir()]
        if (use.mcpCwd && isAbsolute(use.mcpCwd) && existsSync(use.mcpCwd)) mcpAllowedDirs.push(use.mcpCwd)
        const out = await callMcpTts(use, {
          text: trimmed,
          mode,
          model: use.model,
          language: use.language,
          refAudio: use.refAudio,
          refText: use.refText,
          instructions: use.instructions,
          speed: use.speed,
          allowedDirs: mcpAllowedDirs,
        })
        return { ...meta, model: out.toolName || 'mcp-local', buffer: out.buffer }
      }
      if (cfg.provider === 'qwen3-local' || cfg.provider === 'qwen3-vllm') {
        if (cfg.provider === 'qwen3-local' && !cfg._customBaseUrl && ttsHub && !ttsHub.isRunning('qwen3-local')) {
          throw ttsError('本地 Qwen3-TTS 服务没在跑；到「语音」页点「启动」', 'tts-local-down')
        }
        return { ...meta, buffer: await openaiLikeTts(use, trimmed, { qwen: true }) }
      }
      if (cfg.provider === 'openai-local') return { ...meta, buffer: await openaiLikeTts(use, trimmed) }
      if (cfg.provider === 'gpt-sovits') return { ...meta, buffer: await gptSovitsTts(use, trimmed) }
      if (cfg.provider === 'cosyvoice') {
        const cosyModel = String((cfg.localEngines && cfg.localEngines.cosyvoice && cfg.localEngines.cosyvoice.model) || cfg.model || '')
        const defaultRate = /cosyvoice2|cosyvoice3/i.test(cosyModel) ? 24000 : 22050
        return { ...meta, buffer: await cosyVoiceTts(use, trimmed, refOpts), expect: 'pcm', pcmRate: cfg.sampleRate || defaultRate }
      }
      if (cfg.provider === 'fish-speech') return { ...meta, buffer: await fishSpeechTts(use, trimmed, refOpts) }
      if (cfg.provider === 'custom-http') return { ...meta, buffer: await customHttpTts(use, trimmed), expect: cfg.sampleRate ? 'pcm' : '', pcmRate: cfg.sampleRate || 24000 }
    }
  } catch (error) {
    // 上游报错原样带回页面，但先把 Key 抹掉
    if (error && typeof error.message === 'string') error.message = redact(error.message, [cfg.apiKey])
    throw error
  }
  throw new Error('不认识的 TTS 服务：' + cfg.provider)
}

/* ───────────────────────────── 环境体检 / 安装 ───────────────────────────── */

export async function whichUv(home = dshHome()) {
  const win = process.platform === 'win32'
  const exe = win ? 'uv.exe' : 'uv'
  const candidates = [
    join(home, 'companion', 'bin', exe),
    join(homedir(), '.local', 'bin', exe),
    ...(win ? ['uv.exe', 'uv'] : ['uv']),
  ]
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
  const ttsIsOn = ttsEnabled(tts)
  const ttsDetail = tts.provider === 'off'
    ? '已关闭（默认只发文字）'
    : tts.provider === 'deepseek'
      ? `deepseek / ${tts.model || 'deepseek-tts'} / ${sharedDeepseek.key ? '已共用 DSH DeepSeek Key' : 'DSH 尚未配置 DeepSeek Key'}`
      : CLOUD_PROVIDERS.has(tts.provider)
        ? `${tts.provider} / ${tts.model || '（没填）'} / ${tts.apiKey ? 'Key 已填' : '没 Key'}`
        : LOCAL_ENGINE_SPECS[tts.provider]
          ? `${tts.provider} / ${effectiveCfg(tts).baseUrl || '（没填地址）'} / ${ttsIsOn ? '已就绪' : '未启动（需先安装并启动）'}`
          : `${tts.provider} / ${effectiveCfg(tts).baseUrl || '（没填地址）'}`
  add('tts', '语音配置', tts.provider === 'off' || ttsIsOn, ttsDetail, '在「语音」页选预设；默认关闭只发文字', '')
  try {
    const hw = await probeHardware({ home: dshHome(), runProcess })
    const gpuSummary = hw.gpus.length
      ? hw.gpus.map((g) => `${g.name}（${g.vramTotalGb} GB 显存，驱动 ${g.driver}${hw.driverCuda ? ' / CUDA ' + hw.driverCuda.raw : ''}）`).join('；')
      : (hw.mpsAvailable ? `Apple Silicon MPS（${hw.ramGb} GB 统一内存）` : `无 NVIDIA 显卡（${hw.ramGb} GB 内存，推荐云端语音或 0.6B CPU）`)
    add('cuda', '显卡与本地语音 CUDA 环境', !hw.torch?.driverTooOld, `${gpuSummary} · 推荐 PyTorch ${hw.torch?.tag || 'cpu'}`,
      hw.torch?.advice || '在「语音」页一键安装本地引擎时会自动匹配 CUDA 轮子与国内镜像', '')
  } catch { /* 硬件探测失败不影响其它体检 */ }
  const silkOk = await silkAvailable()
  add('silk', 'QQ 语音 SILK 编码（silk-wasm）', silkOk, silkOk ? '可用：发到 QQ 的语音会先转成 SILK' : '没装：QQ 语音照旧发 WAV',
    '随插件一起装；缺了就在插件目录装一下', silkOk ? '' : 'npm install --prefix "' + join(dirname(fileURLToPath(import.meta.url)), '..') + '" silk-wasm@3')
  const ffmpeg = findFfmpeg(dshHome())
  add('ffmpeg', 'ffmpeg', Boolean(ffmpeg), ffmpeg || '没找到', '视频分镜必需；本地语音回 mp3 时也靠它转 WAV',
    ffmpeg ? '' : (process.platform === 'win32' ? 'winget install Gyan.FFmpeg' : process.platform === 'darwin' ? 'brew install ffmpeg' : 'sudo apt install ffmpeg'))
  const sb = video ? video.storyboard() : { installed: false, version: '' }
  add('storyboard', '视频分镜（dsh-video-storyboard）', sb.installed, sb.installed ? 'v' + sb.version + (sb.bundled ? '（内置）' : '') : '没装',
    '已内置在本插件中；QQ 里分享的 B站 视频要靠它看画面', '')
  const yt = video ? await video.ytdlp() : { found: false }
  add('yt-dlp', 'yt-dlp（拉 B站 视频）', yt.found, yt.found ? yt.version + ' · ' + yt.bin : '没找到', '分镜插件打开 B站 链接时要用；点下面的一键安装',
    yt.found ? '' : (uv ? 'uv tool install yt-dlp' : 'pip install --user -U yt-dlp'))

  let qq = null
  try { qq = ctx && typeof ctx.get === 'function' ? ctx.get('companionQq') : null } catch { qq = null }
  add('qq', 'QQ 网关 companionQq', Boolean(qq && typeof qq.sendImage === 'function'),
    qq ? `online=${typeof qq.isOnline === 'function' ? qq.isOnline() : '?'}` : '服务没提供',
    '需要安装 @tencent-connect/dsh-qqbot（0.5.3+）并由本插件自动打补丁后重启 DSH', '')

  const qp = qqbotPatchState || ensureQqbotPatched({ home: dshHome(), ...activeProfileHint(ctx) })
  const qpDetail = !qp || !qp.found
    ? '没装 QQ 网关'
    : (qp.patched ? '已打补丁（' + (qp.version || '0.5.6') + '）' + (qp.changed ? '，重启后生效' : '') : (qp.error || '未打补丁'))
  add('qqbot-patch', 'QQ 网关 companion 补丁', Boolean(qp && qp.found && qp.patched), qpDetail,
    '装好 QQ 网关后插件会自动识别并打；打完需要重启一次 DSH', qp && qp.found ? '' : 'dsh plugin --profile web add @tencent-connect/dsh-qqbot@latest')

  if (qp && qp.found && computeIsV056OrLater(qp)) {
    const cfgSum = qqBotConfigSummary(ctx)
    if (!cfgSum) {
      add('qqbot-v056-settings', 'QQ 机器人 v0.5.6+ 可选插件设置', false,
        '检测到 @tencent-connect/dsh-qqbot ' + (qp.version || '0.5.6+') + '（暂未读取到实时配置）',
        '如需使用群聊免 @ 回复或 QQ 识图，可前往 DSH「插件 → QQ 机器人 → 设置」按需调整「群聊仅回复 @机器人的消息」与「视觉理解 / 视觉模型」。', '')
    } else {
      const warns = []
      if (cfgSum.requireMention !== false) warns.push('「群聊仅回复 @机器人的消息」当前开启（如需手机端看全部消息 / 不@也回复生效，可按需关闭）')
      if (cfgSum.visionEnabled !== true) {
        warns.push('「视觉理解」当前未开启（如需 QQ 识图可按需开启）')
      } else if (!String(cfgSum.visionProvider || '').trim() || !String(cfgSum.visionModel || '').trim()) {
        warns.push('「视觉理解」已开启，待按需选择「视觉模型」')
      }
      const detail = warns.length > 0
        ? warns.join('；')
        : (`群聊免 @ 回复已生效 · 视觉理解已开启（${cfgSum.visionProvider}/${cfgSum.visionModel}）`)
      const hint = warns.length > 0
        ? '两项均为可选项，可随时前往 DSH「插件 → QQ 机器人 → 设置」按需选择。'
        : '两项可选设置均已就绪，可随时在 DSH「插件 → QQ 机器人 → 设置」按需调整。'
      add('qqbot-v056-settings', 'QQ 机器人 v0.5.6+ 可选插件设置', warns.length === 0, detail, hint, '')
    }
  }

  try {
    const roster = await listDshPresets(ctx)
    if (!roster.supported) {
      add('blank-preset', '内置「空白」模式预设（blank）', true, '当前宿主未启用 Agent 模式预设服务', '', '')
    } else {
      const blank = roster.presets.find((p) => p.id === 'blank')
      const blankOk = Boolean(blank && !blank.broken)
      const blankDetail = blank
        ? (blank.broken
          ? '加载失败：' + blank.broken
          : ('已就绪（' + (blank.label || '空白') + (blankPresetState.source === 'runtime' ? ' · 运行时挂载' : ' · bundle') + '）'))
        : (blankPresetState.error || '未注册（重启 DSH 后生效）')
      add('blank-preset', '内置「空白」模式预设（blank）', blankOk, blankDetail,
        '用于无系统提示词、无工具、无运行上下文的空白对话；在「对话与 QQ」或 DSH 新建会话模式下拉中可选', '')
    }
  } catch { /* 探测失败不影响其它体检 */ }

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
    const cap = readJson(cardCaptureFile(), null)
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
  const hasTtsScript = existsSync(ttsScript)
  add('tts-script', 'Sambert 脚本', hasTtsScript, hasTtsScript ? ttsScript : '缺失', hasTtsScript ? '' : '插件文件不完整，重装插件', '')

  const optionalDoctorIds = new Set([
    'uv', 'venv', 'python', 'silk', 'storyboard', 'yt-dlp', 'blank-preset',
    'tts-script', 'tts', 'qq', 'qqbot-patch', 'qq-cards', 'qqbot-v056-settings', 'video-tools', 'setup',
  ])
  return {
    ok: checks.every((c) => c.ok || optionalDoctorIds.has(c.id) || c.id.startsWith('qq')),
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
// 内置「空白」模式预设运行时兜底状态（cordis.patch.yml 优先；手工单行安装时由 runtime 兜底注册）。
let blankPresetState = { registered: false, source: '', error: '' }
let lastPresetFallback = ''
let lastKnownUsablePresets = null
let lastDshVersion = ''
let lastPresetEra = ''
// 内置引擎挂载状态（已单独安装的引擎会跳过）。
let engineMounts = []
// 本地语音统一托管中心、视频分镜辅助、角色声音库（apply 时创建，卸载时清掉）
let ttsHub = null
let video = null
let voices = null
const CLONE_PREFIX = 'clone:'
const cardCaptureFile = () => join(dshHome(), 'agents', 'qq-last-card.json')

function cachePresetRoster(roster) {
  if (!roster) return
  if (typeof roster.dshVersion === 'string' && roster.dshVersion !== '') lastDshVersion = roster.dshVersion
  if (typeof roster.presetEra === 'string' && roster.presetEra !== '') lastPresetEra = roster.presetEra
  if (roster.supported !== true) return
  lastPresetFallback = resolveFallbackPreset(roster)
  lastKnownUsablePresets = new Set(
    (Array.isArray(roster.presets) ? roster.presets : [])
      .filter((p) => p && typeof p.id === 'string' && !p.broken)
      .map((p) => p.id),
  )
}

function isSemverAtLeast(raw, minMajor, minMinor, minPatch) {
  const m = String(raw || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/)
  if (!m) return false
  const [maj, min, pat] = [Number(m[1]), Number(m[2]), Number(m[3])]
  if (maj !== minMajor) return maj > minMajor
  if (min !== minMinor) return min > minMinor
  return pat >= minPatch
}

/** 检测已安装的 @tencent-connect/dsh-qqbot 是否为 0.5.6 及以上（优先使用 qqbot-patch.mjs 计算的 isV056OrLater）。 */
export function computeIsV056OrLater(qp) {
  if (!qp || typeof qp !== 'object' || !qp.found) return false
  if (typeof qp.isV056OrLater === 'boolean') return qp.isV056OrLater
  const list = []
  if (Array.isArray(qp.profiles)) {
    for (const p of qp.profiles) {
      if (p && typeof p.version === 'string' && p.version.trim() !== '') list.push(p.version.trim())
    }
  }
  if (list.length === 0 && typeof qp.version === 'string' && qp.version.trim() !== '') {
    for (const part of qp.version.split(/[,\s/]+/)) {
      if (part.trim() !== '') list.push(part.trim())
    }
  }
  return list.some((v) => isSemverAtLeast(v, 0, 5, 6))
}

function canResolveDshPackage(ctx, pkgName) {
  try {
    const pp = ctx && typeof ctx.get === 'function' ? ctx.get('pluginPackages') : null
    if (pp && typeof pp.packageOf === 'function' && ctx.baseUrl && pp.packageOf(pkgName, ctx.baseUrl)) {
      return true
    }
    if (!ctx || !ctx.baseUrl) return true
    createRequire(ctx.baseUrl).resolve(pkgName + '/package.json')
    return true
  } catch {
    return false
  }
}

export function buildBlankPresetDefinition(ctx) {
  const plugins = [
    {
      id: 'persona',
      name: '@deepseek-ai/dsh-persona',
      config: { prefix: '', complete: true, includeRuntimeContext: false },
    },
  ]
  if (canResolveDshPackage(ctx, '@deepseek-ai/dsh-working-directory-context')) {
    plugins.push({
      id: 'optional-working-directory-context',
      name: '@deepseek-ai/dsh-working-directory-context',
      config: { required: false },
    })
  }
  if (canResolveDshPackage(ctx, '@deepseek-ai/dsh-tool-registry-native')) {
    plugins.push({
      id: 'tool-registry-native',
      name: '@deepseek-ai/dsh-tool-registry-native',
      config: { allow: [] },
    })
  }
  return {
    id: 'blank',
    name: '空白',
    description: '没有任何系统提示词、工具、技能或运行上下文的空白对话模式。',
    order: 6,
    plugins,
  }
}

/**
 * 运行时兜底注册「空白」模式预设（id: blank）：
 * - bundle 安装时已由 cordis.patch.yml 声明式插入 preset-blank；
 * - 若用户仅手工挂了单行 companion（未走 bundle），等 loader 收敛后检测到缺少 blank 再调用 agentPresets.register 兜底。
 * - 绝不在 apply() 同步路径 await loader.await() / agentPresets.list()，避免阻塞宿主启动。
 */
function attachBlankPresetFallback(ctx) {
  const wire = (target) => {
    let disposed = false
    let unregister = null
    target.effect(() => async () => {
      disposed = true
      const fn = unregister
      unregister = null
      blankPresetState = { registered: false, source: '', error: '' }
      if (typeof fn === 'function') {
        try { await fn() } catch { /* ignore */ }
      }
    }, 'companion.blank-preset')

    void (async () => {
      try {
        const loader = typeof target.get === 'function' ? target.get('loader') : null
        if (loader && typeof loader.await === 'function') {
          await loader.await().catch(() => {})
        }
        if (disposed || isContextInactive(target)) return
        const ap = (typeof target.get === 'function' ? target.get('agentPresets') : target.agentPresets) || null
        if (!ap) return
        if (typeof ap.resolve === 'function') {
          try {
            const existing = await ap.resolve('blank')
            blankPresetState = { registered: !existing?.broken, source: 'bundle', error: String(existing?.broken || '') }
            return
          } catch (err) {
            const code = err && typeof err === 'object' ? err.code : ''
            if (code !== 'agent-preset/not-found' && !/Unknown agent preset/i.test(String(err?.message || err))) {
              // 非 not-found 错误时不再盲目重注册
              blankPresetState = { registered: false, source: 'bundle', error: String(err?.message || err) }
              return
            }
          }
        }
        if (disposed || isContextInactive(target) || typeof ap.register !== 'function') return
        const fn = await ap.register(buildBlankPresetDefinition(target))
        if (disposed || isContextInactive(target)) {
          if (typeof fn === 'function') { try { await fn() } catch { /* ignore */ } }
          return
        }
        unregister = fn
        let broken = ''
        try {
          const check = typeof ap.resolve === 'function' ? await ap.resolve('blank') : null
          broken = String(check?.broken || '')
        } catch { /* ignore */ }
        blankPresetState = { registered: broken === '', source: 'runtime', error: broken }
        if (broken === '') console.log('[companion] 已通过运行时兜底注册「空白」模式预设（blank）')
        else console.warn('[companion] 「空白」模式预设运行时兜底加载异常：' + broken)
      } catch (error) {
        const msg = String((error && error.message) || error)
        if (/Duplicate agent preset/i.test(msg)) {
          blankPresetState = { registered: true, source: 'bundle', error: '' }
        } else if (!disposed) {
          blankPresetState = { registered: false, source: 'runtime', error: msg }
          console.warn('[companion] 「空白」模式预设运行时兜底注册失败：' + msg)
        }
      }
    })()
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['agentPresets'], wire)
  } else if (ctx.agentPresets !== undefined && ctx.agentPresets !== null) {
    wire(ctx)
  }
}

/**
 * 单聊 / 群聊的记忆镜像文件名：与 dsh-world runtime.ts 的 qqMirrorFileFor() 保持完全一致。
 * - `qqbot:<appId>:c2c:<peerId>` -> `<base>-c2c-<suffix>.md`
 * - `qqbot:<appId>:group:<peerId>` -> `<base>-group-<suffix>.md`
 * - `legacy` 或空 peer -> `mainMirror`（`qq-memory.md`）
 */
export function peerMirrorPath(mainMirror, peerKey) {
  const peer = String(peerKey || '')
  if (!peer || peer === 'legacy') return mainMirror
  const base = String(mainMirror).replace(/\.md$/i, '')
  const parts = peer.split(':')
  if (parts.length >= 4) {
    const kind = String(parts[2] || '').replace(/[^A-Za-z0-9]/g, '').toLowerCase() || 'peer'
    const rawId = parts.slice(3).join(':')
    const suffix = rawId.replace(/[^A-Za-z0-9]/g, '').slice(-8) || createHash('sha256').update(peer).digest('hex').slice(0, 8)
    return `${base}-${kind}-${suffix}.md`
  }
  const suffix = peer.replace(/[^A-Za-z0-9]/g, '').slice(-8) || createHash('sha256').update(peer).digest('hex').slice(0, 8)
  return `${base}-peer-${suffix}.md`
}

/**
 * 把 qq-memory.json 读成页面要用的形状。
 *
 * v2（2026-11-08 起）：`{ version: 2, peers: { <peerKey>: { current, sessions } } }`，
 * 每个私聊好友与每个群各有一份独立镜像（`qq-memory-c2c-<后8位>.md` / `qq-memory-group-<后8位>.md`）；
 * 升级过渡期若 per-peer 私聊文件尚未生成而旧 `qq-memory.md` 存在，平滑回退读取旧文件。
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
      const perPeer = peerMirrorPath(mainMirror, peerKey)
      const mirrorPath = (scope === 'c2c' && !existsSync(perPeer) && existsSync(mainMirror)) ? mainMirror : perPeer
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
  let qqService = { available: false, online: false, hasTarget: false, configSummary: null }
  try {
    const svc = ctx && typeof ctx.get === 'function' ? ctx.get('companionQq') : null
    if (svc && typeof svc.sendImage === 'function') {
      qqService = {
        available: true,
        online: typeof svc.isOnline === 'function' ? Boolean(svc.isOnline()) : false,
        hasTarget: Boolean(svc.lastChatTarget),
        configSummary: qqBotConfigSummary(ctx),
      }
    } else {
      qqService.configSummary = qqBotConfigSummary(ctx)
    }
  } catch { /* 服务还没挂上 */ }
  const detectedDshVersion = lastDshVersion || detectDshRuntimeVersion(ctx)
  let hasLegacyModel = false
  try {
    const ap = ctx && typeof ctx.get === 'function' ? ctx.get('agentPresets') : ctx?.agentPresets
    hasLegacyModel = Boolean(ap && ap.config && ap.config.legacyEnabled !== undefined)
  } catch { /* ignore */ }
  const detectedPresetEra = lastPresetEra || resolveDshPresetEra({
    dshVersion: detectedDshVersion,
    hasLegacyModel,
    hasChatPreset: !hasLegacyModel,
  })
  const savedPreset = readCompanionPreset().agentPreset
  const fallbackPreset = lastPresetFallback || (detectedPresetEra === 'v041+' ? DEFAULT_AGENT_MODE_PRESET : DEFAULT_QQ_PRESET)
  const savedUsable = savedPreset !== '' && (lastKnownUsablePresets === null || lastKnownUsablePresets.has(savedPreset))
  const effectivePreset = savedUsable ? savedPreset : fallbackPreset
  const qpView = qqbotPatchState
    ? { ...qqbotPatchState, isV056OrLater: computeIsV056OrLater(qqbotPatchState) }
    : null
  return {
    ok: true,
    version: PLUGIN_VERSION,
    dshVersion: detectedDshVersion,
    presetEra: detectedPresetEra,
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
    qqbotPatch: qpView,
    setup: setupStatus(),
    defaultModel: readCompanionModel(),
    defaultPreset: {
      saved: savedPreset,
      effective: effectivePreset,
      fallback: fallbackPreset,
      dshVersion: detectedDshVersion,
      presetEra: detectedPresetEra,
    },
    ui: readUi(),
    engines: engineMounts,
    video: video ? video.view() : null,
    lastCard: (() => {
      const c = readJson(cardCaptureFile(), null)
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
  // `--help` / `--version` 或已进入退出/卸载态时直接返回，不产生补丁写盘、PATH 改写、引擎挂载或告警副作用
  if (isHelpInvocation(ctx) || isContextInactive(ctx)) return
  pluginCtx = ctx
  // DeepSeek 官方语音共用 DSH 的大模型 Key：启动时先解析一次，之后每分钟刷新
  try { await resolveSharedDeepseekKey(true) } catch { /* Key 还没配也不影响插件加载 */ }
  if (isContextInactive(ctx)) { pluginCtx = null; return }
  // 确保本机 MCP 鉴权 Token 文件存在（0o600），供 DSH 0.3 /api/companion/mcp 与 stdio 代理使用
  try { ensureMcpToken(dshHome()) } catch { /* ignore */ }
  ctx.effect(() => {
    const timer = setInterval(() => { void resolveSharedDeepseekKey(true) }, 60_000)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  }, 'companion.deepseek-key')
  // 自动识别已安装的 QQ 网关并打 companion 补丁（补丁被重装覆盖后，下次启动会自己补回来）。
  try {
    qqbotPatchState = ensureQqbotPatched({ home: dshHome(), ...activeProfileHint(ctx) })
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
  ttsHub = createLocalTtsHub({ home: dshHome(), runProcess })
  video = createVideoHelper({ home: dshHome(), runProcess, bundledStoryboard: join(dirname(fileURLToPath(import.meta.url)), '..', 'vendor', 'dsh-video-storyboard') })
  voices = createVoiceStore({ home: dshHome(), runProcess })
  // 视频分镜 / 转码要靠 ffmpeg / yt-dlp：先把找到的目录补进 PATH（Windows 桌面版 PATH 常常缺）
  try {
    const added = typeof video.ensureToolPath === 'function' ? video.ensureToolPath() : []
    if (added.length) console.log('[companion] 已把工具目录补进 PATH：' + added.join(' ; '))
  } catch { /* 补不了也不影响别的 */ }
  video.sync()
  ctx.effect(() => () => {
    try { if (ttsHub) ttsHub.dispose() } catch { /* ignore */ }
    ttsHub = null
    video = null
    voices = null
    pluginCtx = null
  }, 'companion.local-services')
  try {
    const cfg = readTts()
    if (LOCAL_ENGINE_SPECS[cfg.provider]) {
      const eng = (cfg.localEngines && cfg.localEngines[cfg.provider]) || {}
      const shouldStart = eng.autoStart === true || (cfg.provider === 'qwen3-local' && cfg.qwenAutoStart === true)
      if (shouldStart) {
        void ttsHub.start(cfg.provider, {
          model: eng.model || cfg.qwenModel,
          source: eng.source || cfg.qwenSource,
          device: eng.device || cfg.qwenDevice,
          port: eng.port || cfg.qwenPort,
          host: eng.host || cfg.qwenHost,
        }).then((r) => {
          console.log('[companion] 本地语音自动启动（' + cfg.provider + '）：' + (r.ok ? '已开始加载' : r.error))
        }).catch(() => {})
      }
    }
  } catch { /* 自动启动失败不影响插件 */ }

  // QQ 小程序卡片（B站 分享等）→ 补上视频链接。网关补丁 v2 在访问控制之后调用它。
  if (typeof ctx.provide === 'function') {
    try {
      const disposeCards = ctx.provide('companionCards', {
        expand: (message) => expandCards(message, {
          storyboard: Boolean(video && video.storyboard().installed),
          captureFile: cardCaptureFile(),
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
            hasKey: cfg.provider === 'deepseek' ? sharedDeepseek.key !== '' : String(cfg.apiKey || '') !== '',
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
    // DSH 0.3：除携带有效本机 MCP Bearer Token 的 TTS/MCP 端点外，全部走宿主 Cookie 鉴权（未登录返回 401）
    auth: (request) => {
      const pathname = request && request.url ? request.url.pathname : ''
      if (MCP_TOKEN_ALLOWED_PATHS.has(pathname) && hasValidMcpToken(request)) return 'anonymous'
      return 'required'
    },
    handler: async (req, res, peer) => {
      try {
        const url = new URL(req.url || '/', 'http://x')
        const tokenAuthed = MCP_TOKEN_ALLOWED_PATHS.has(url.pathname) && hasValidMcpToken(req)
        if (!tokenAuthed && !isOwnerPeer(peer)) return sendJson(res, 403, { ok: false, error: '仅允许本机所有者访问' })
        if (!sameOrigin(req)) return sendJson(res, 403, { ok: false, error: '跨站请求被拒绝' })
        const path = url.pathname.slice(API.length) || '/'
        if (req.method === 'GET' && (path === '/' || path === '/state')) {
          return sendJson(res, 200, snapshot(ctx))
        }
        if (req.method === 'GET' && path === '/doctor') {
          return sendJson(res, 200, await doctorOnce(ctx))
        }
        if (req.method === 'POST' && path === '/qqbot/patch') {
          qqbotPatchState = ensureQqbotPatched({ home: dshHome(), ...activeProfileHint(ctx) })
          return sendJson(res, 200, {
            ok: Boolean(qqbotPatchState && qqbotPatchState.patched),
            ...qqbotPatchState,
            isV056OrLater: computeIsV056OrLater(qqbotPatchState),
          })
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
          let applied = null
          try {
            const qq = typeof ctx.get === 'function' ? ctx.get('companionQq') : null
            if (qq && typeof qq.applyDefaultModel === 'function') applied = await qq.applyDefaultModel()
          } catch { applied = null }
          return sendJson(res, 200, { ok: true, applied })
        }
        if (req.method === 'GET' && path === '/presets') {
          const roster = await listDshPresets(ctx)
          cachePresetRoster(roster)
          const savedDefaultPreset = readCompanionPreset().agentPreset
          const fallbackDefaultPreset = resolveFallbackPreset(roster)
          const effectiveDefaultPreset = resolveEffectiveDefaultPreset(roster, savedDefaultPreset)
          return sendJson(res, 200, {
            ok: true,
            supported: roster.supported,
            dshVersion: roster.dshVersion || '',
            presetEra: roster.presetEra || '',
            defaultPreset: fallbackDefaultPreset,
            hostDefaultPreset: roster.hostDefaultPreset,
            chatEnabled: roster.chatEnabled ?? null,
            legacyEnabled: roster.legacyEnabled ?? null,
            unavailable: roster.unavailable || {},
            savedDefaultPreset,
            effectiveDefaultPreset,
            presets: roster.presets,
          })
        }
        if (req.method === 'POST' && path === '/preset') {
          const body = await readBody(req)
          const wanted = String(body.agentPreset ?? '').trim()
          if (wanted !== '' && !isValidPresetId(wanted)) {
            throw badRequest('非法的模式 ID：' + wanted.slice(0, 64))
          }
          const roster = await listDshPresets(ctx)
          cachePresetRoster(roster)
          if (wanted !== '' && roster.supported) {
            const found = roster.presets.find((p) => p.id === wanted)
            if (!found) {
              if (roster.unavailable && Object.hasOwn(roster.unavailable, wanted)) {
                const label = roster.unavailable[wanted]?.label || wanted
                throw badRequest(`模式「${label}」在当前 DSH 版本默认隐藏，如需使用请先在 DSH「设置 → 会话模式 → 高级设置」中开启`)
              }
              throw badRequest('DSH 里没有模式：' + wanted)
            }
            if (found.broken) throw badRequest('模式 ' + wanted + ' 加载失败：' + found.broken)
          }
          writeCompanionPreset(wanted)
          const fallbackDefaultPreset = resolveFallbackPreset(roster)
          const effectiveDefaultPreset = resolveEffectiveDefaultPreset(roster, wanted)
          let applied = null
          try {
            const qq = typeof ctx.get === 'function' ? ctx.get('companionQq') : null
            if (qq && typeof qq.applyDefaultPreset === 'function') applied = await qq.applyDefaultPreset()
          } catch { applied = null }
          return sendJson(res, 200, {
            ok: true,
            dshVersion: roster.dshVersion || '',
            presetEra: roster.presetEra || '',
            savedDefaultPreset: wanted,
            effectiveDefaultPreset,
            defaultPreset: fallbackDefaultPreset,
            ...(applied !== null ? { applied } : {}),
          })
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
        if (req.method === 'GET' && path === '/ui') {
          return sendJson(res, 200, { ok: true, ui: readUi() })
        }
        if (req.method === 'POST' && path === '/ui') {
          const body = await readBody(req)
          const saved = writeUi(body)
          return sendJson(res, saved.saved ? 200 : 500, { ok: saved.saved, ui: saved.ui })
        }
        if (req.method === 'POST' && path === '/mcp') {
          const body = await readBody(req, 8 * 1024 * 1024)
          const rpcRes = await handleMcpJsonRpc(body, {
            home: dshHome(),
            getHardware: (refresh) => ttsHub ? ttsHub.hardware(refresh) : probeHardware({ home: dshHome(), runProcess, force: refresh }),
            getEngines: async () => (ttsHub ? (await ttsHub.statusAll()).engines : {}),
            engineControl: async ({ engine, action, model, device, port, gptWeights, sovitsWeights }) => {
              if (!ttsHub) throw new Error('插件还没初始化完')
              const engId = String(engine || '').trim()
              const act = String(action || 'status').trim()
              if (!LOCAL_ENGINE_SPECS[engId]) throw badRequest('不支持的本地语音引擎：' + (engId || '（空）'))
              if (!['status', 'start', 'stop'].includes(act)) throw badRequest('不支持的操作 action：' + act)
              if (act === 'status') return await ttsHub.statusOne(engId)
              if (act === 'stop') {
                if (engId === 'gpt-sovits') resetGptSovitsWeightsCache()
                return ttsHub.stop(engId)
              }
              const cleanWeight = (v, label) => {
                const s = typeof v === 'string' ? v.trim() : ''
                if (!s) return ''
                if (/[\r\n\0]/.test(s) || !isAbsolute(s)) throw badRequest(`${label} 必须是无控制字符的绝对路径：` + s.slice(0, 120))
                return s
              }
              const safeGpt = cleanWeight(gptWeights, 'gptWeights')
              const safeSovits = cleanWeight(sovitsWeights, 'sovitsWeights')
              const cfg = readTts()
              const engCfg = (cfg.localEngines && cfg.localEngines[engId]) || {}
              const safePort = Number.isInteger(Number(port)) && Number(port) >= 1024 && Number(port) <= 65535
                ? Number(port)
                : engCfg.port
              const safeDevice = ['auto', 'cuda', 'mps', 'cpu'].includes(device) ? device : (engCfg.device || 'auto')
              if (engId === 'gpt-sovits') resetGptSovitsWeightsCache(engineBaseUrl(engId, safePort))
              return await ttsHub.start(engId, {
                model: model || engCfg.model,
                source: engCfg.source || 'modelscope',
                device: safeDevice,
                port: safePort,
                host: engCfg.host || '127.0.0.1',
                ...(safeGpt ? { gptWeights: safeGpt } : {}),
                ...(safeSovits ? { sovitsWeights: safeSovits } : {}),
              })
            },
            listVoices: () => (voices ? voices.list() : []),
            synthesizeAudio: async ({ text, voiceId, instructions, customModelId }) => {
              const base = readTts()
              const cfg = {
                ...base,
                ...(voiceId ? { voice: CLONE_PREFIX + voiceId, localVoiceMode: 'clone' } : {}),
                ...(instructions && !voiceId ? { instructions, localVoiceMode: 'prompt' } : {}),
                ...(customModelId ? { customModelId } : {}),
              }
              return await synthesize(cfg, text)
            },
          })
          if (rpcRes === null) { res.writeHead(202); res.end(); return }
          return sendJson(res, 200, rpcRes)
        }
        if (req.method === 'GET' && path === '/tts/mcp/info') {
          const hostHeader = String(req.headers.host || '').trim()
          let ws = null
          try { ws = typeof ctx.get === 'function' ? ctx.get('webServer') : ctx.webServer } catch { ws = null }
          const fwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase()
          const proto = (ws && ws.protocol === 'https:') || req.socket?.encrypted || fwdProto === 'https' ? 'https:' : 'http:'
          let origin = ''
          if (hostHeader) origin = `${proto}//${hostHeader}`
          else {
            try { origin = ws && typeof ws.getOrigin === 'function' ? String(ws.getOrigin() || '') : '' } catch { origin = '' }
            if (!origin) origin = 'http://127.0.0.1:3080'
          }
          const token = ensureMcpToken(dshHome())
          return sendJson(res, 200, {
            ok: true,
            ...buildMcpSetupSnippet({ origin, token }),
            tools: MCP_TOOLS,
            customModels: listCustomModels(dshHome()),
          })
        }
        if (req.method === 'POST' && path === '/tts/mcp/probe') {
          const body = await readBody(req)
          const saved = readTts()
          const overrideUrl = typeof body.mcpUrl === 'string' ? body.mcpUrl.trim() : ''
          const savedUrl = String(saved.mcpUrl || saved.baseUrl || '').trim()
          const urlChanged = overrideUrl !== '' && overrideUrl !== savedUrl
          const explicitKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
          const apiKey = explicitKey !== '' ? explicitKey : (urlChanged ? '' : String(saved.apiKey || '').trim())
          const probeCfg = {
            mcpTransport: body.mcpTransport || saved.mcpTransport || 'http',
            mcpUrl: overrideUrl || savedUrl,
            mcpCommand: typeof body.mcpCommand === 'string' ? body.mcpCommand : saved.mcpCommand,
            mcpArgs: typeof body.mcpArgs === 'string' ? body.mcpArgs : saved.mcpArgs,
            mcpCwd: typeof body.mcpCwd === 'string' ? body.mcpCwd : saved.mcpCwd,
            ...(apiKey ? { apiKey } : {}),
            timeoutSec: 30,
          }
          return sendJson(res, 200, await listMcpTools(probeCfg))
        }
        if (req.method === 'GET' && path === '/tts/custom-models') {
          return sendJson(res, 200, { ok: true, models: listCustomModels(dshHome()) })
        }
        if (req.method === 'POST' && path === '/tts/custom-models') {
          const body = await readBody(req)
          const model = registerCustomModel(body, dshHome())
          return sendJson(res, 200, { ok: true, model, models: listCustomModels(dshHome()) })
        }
        if (req.method === 'POST' && path === '/tts/custom-models/delete') {
          const body = await readBody(req)
          const delId = String(body.id || '').trim().toLowerCase()
          const removed = removeCustomModel(delId, dshHome())
          const curTts = readTts()
          if (curTts.customModelId && curTts.customModelId.toLowerCase() === delId) {
            writeTts({ customModelId: '' })
          }
          return sendJson(res, 200, { ok: true, removed, models: listCustomModels(dshHome()), config: ttsView() })
        }
        if (req.method === 'GET' && path === '/tts') {
          return sendJson(res, 200, { ok: true, config: ttsView() })
        }
        if (req.method === 'POST' && path === '/tts/config') {
          const body = await readBody(req)
          const patch = {}
          for (const key of ['provider', 'baseUrl', 'model', 'voice', 'language', 'workspace', 'localVoiceMode', 'refAudio', 'refLanguage', 'customAudioField', 'qwenModel', 'qwenSource', 'qwenDevice', 'qwenHost', 'pipIndex', 'mcpTransport', 'mcpUrl', 'mcpCommand', 'mcpArgs', 'mcpCwd', 'mcpTool', 'customModelId']) {
            if (typeof body[key] === 'string') patch[key] = body[key].slice(0, 1000)
          }
          for (const key of ['instructions', 'refText', 'customBody']) {
            if (typeof body[key] === 'string') patch[key] = body[key].slice(0, 4000)
          }
          for (const key of ['speed', 'sampleRate', 'timeoutSec', 'qwenPort']) {
            if (body[key] !== undefined && body[key] !== '' && Number.isFinite(Number(body[key]))) patch[key] = Number(body[key])
          }
          if (typeof body.qwenAutoStart === 'boolean') patch.qwenAutoStart = body.qwenAutoStart
          if (body.localEngines && typeof body.localEngines === 'object' && !Array.isArray(body.localEngines)) {
            patch.localEngines = body.localEngines
          }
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
          // 如果手填/修改了 refAudio 且不再匹配之前选中的 clone:<id> 路径，清掉残留 clone: voice
          if (patch.refAudio !== undefined) {
            const cur = readTts()
            const targetVoice = patch.voice !== undefined ? patch.voice : cur.voice
            if (String(targetVoice || '').startsWith(CLONE_PREFIX)) {
              const stored = voices ? voices.get(String(targetVoice).slice(CLONE_PREFIX.length)) : null
              const newRef = String(patch.refAudio || '').trim()
              if (newRef !== '' && (!stored || newRef !== stored.path)) {
                patch.voice = ''
              }
            }
          }
          if (!writeTts(patch).saved) return sendJson(res, 500, { ok: false, error: '语音设置写不进 ' + ttsFile() + '（检查目录权限）' })
          return sendJson(res, 200, { ok: true, config: ttsView() })
        }
        if (req.method === 'POST' && path === '/tts') {
          const body = await readBody(req)
          const base = readTts()
          const cfg = {
            ...base,
            ...(typeof body.voiceId === 'string' && body.voiceId.trim() ? { voice: CLONE_PREFIX + body.voiceId.trim(), localVoiceMode: 'clone' } : {}),
            ...(typeof body.instructions === 'string' && body.instructions.trim() && !body.voiceId ? { instructions: body.instructions.trim(), localVoiceMode: 'prompt' } : {}),
            ...(typeof body.customModelId === 'string' && body.customModelId.trim() ? { customModelId: body.customModelId.trim() } : {}),
          }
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
          const saved = readTts()
          const targetProvider = typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim() : saved.provider
          const overrideBase = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : ''
          const baseChanged = overrideBase !== '' && overrideBase !== String(saved.baseUrl || '').trim()
          const mergedEngines = { ...(saved.localEngines || defaultLocalEngines()) }
          if (body.localEngines && typeof body.localEngines === 'object' && !Array.isArray(body.localEngines)) {
            for (const id of LOCAL_ENGINE_IDS) {
              if (body.localEngines[id] && typeof body.localEngines[id] === 'object') {
                mergedEngines[id] = { ...(mergedEngines[id] || {}), ...body.localEngines[id] }
              }
            }
          }
          const bodyPort = Number(body.port)
          if (LOCAL_ENGINE_SPECS[targetProvider] && Number.isFinite(bodyPort) && bodyPort >= 1024 && bodyPort <= 65535) {
            mergedEngines[targetProvider] = { ...(mergedEngines[targetProvider] || {}), port: bodyPort }
          }
          const bodyQwenPort = Number(body.qwenPort)
          if (Number.isFinite(bodyQwenPort) && bodyQwenPort >= 1024 && bodyQwenPort <= 65535) {
            mergedEngines['qwen3-local'] = { ...(mergedEngines['qwen3-local'] || {}), port: bodyQwenPort }
          }
          const explicitKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
          const effectivePort = (mergedEngines[targetProvider] && mergedEngines[targetProvider].port) || undefined
          const portDerivedBase = (LOCAL_ENGINE_SPECS[targetProvider] && Number.isFinite(Number(effectivePort)) && (!overrideBase || isManagedLoopbackUrl(targetProvider, overrideBase, saved.localEngines?.[targetProvider]?.port)))
            ? engineBaseUrl(targetProvider, effectivePort)
            : overrideBase
          const merged = effectiveCfg({
            ...saved,
            localEngines: mergedEngines,
            ...(explicitKey ? { apiKey: explicitKey } : (baseChanged ? { apiKey: '' } : {})),
            provider: targetProvider,
            ...(portDerivedBase ? { baseUrl: portDerivedBase, _customBaseUrl: portDerivedBase } : {}),
            ...(Number.isFinite(bodyQwenPort) && bodyQwenPort >= 1024 && bodyQwenPort <= 65535
              ? { qwenPort: bodyQwenPort }
              : (targetProvider === 'qwen3-local' && Number.isFinite(bodyPort) && bodyPort >= 1024 && bodyPort <= 65535 ? { qwenPort: bodyPort } : {})),
          })
          if (CLOUD_PROVIDERS.has(merged.provider)) return sendJson(res, 200, { ok: true, detail: '云端服务不用测连接，直接点「试听」' })
          return sendJson(res, 200, await probeService(merged))
        }
        // ── 统一本地语音硬件 / CUDA 体检与 5 引擎托管接口 ──
        if (req.method === 'GET' && path === '/tts/hardware') {
          const refresh = url.searchParams.get('refresh') === '1'
          const hardware = ttsHub ? await ttsHub.hardware(refresh) : await probeHardware({ home: dshHome(), runProcess, force: refresh })
          return sendJson(res, 200, { ok: true, hardware })
        }
        if (req.method === 'GET' && path === '/tts/engines') {
          if (!ttsHub) throw new Error('插件还没初始化完')
          const refresh = url.searchParams.get('refresh') === '1'
          return sendJson(res, 200, { ok: true, ...(await ttsHub.statusAll({ forceHardware: refresh })) })
        }
        if (req.method === 'POST' && path === '/tts/engines/install') {
          if (!ttsHub) throw new Error('插件还没初始化完')
          const body = await readBody(req)
          const engine = String(body.engine || '').trim()
          if (!LOCAL_ENGINE_SPECS[engine]) throw badRequest('不支持的本地引擎：' + engine)
          const cfg = readTts()
          const engCfg = (cfg.localEngines && cfg.localEngines[engine]) || {}
          const device = ['auto', 'cpu', 'cuda', 'mps'].includes(body.device) ? body.device : (engCfg.device || 'auto')
          const cudaTag = typeof body.cudaTag === 'string' ? body.cudaTag : (engCfg.cudaTag || 'auto')
          const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : engCfg.model
          const source = ['modelscope', 'huggingface', 'hf-mirror'].includes(body.source) ? body.source : (engCfg.source || 'modelscope')
          const pipIndex = typeof body.pipIndex === 'string' ? body.pipIndex : cfg.pipIndex
          writeTts({ localEngines: { [engine]: { device, cudaTag, model, source } } })
          return sendJson(res, 200, ttsHub.startInstall(engine, { device, cudaTag, model, source, pipIndex }))
        }
        if (req.method === 'POST' && path === '/tts/engines/cancel') {
          if (!ttsHub) throw new Error('插件还没初始化完')
          const body = await readBody(req)
          const engine = String(body.engine || '').trim()
          if (!LOCAL_ENGINE_SPECS[engine]) throw badRequest('不支持的本地引擎：' + engine)
          return sendJson(res, 200, ttsHub.cancelInstall(engine))
        }
        if (req.method === 'POST' && path === '/tts/engines/start') {
          if (!ttsHub) throw new Error('插件还没初始化完')
          const body = await readBody(req)
          const engine = String(body.engine || '').trim()
          if (!LOCAL_ENGINE_SPECS[engine]) throw badRequest('不支持的本地引擎：' + engine)
          const cfg = readTts()
          const engCfg = (cfg.localEngines && cfg.localEngines[engine]) || {}
          const cleanWeight = (v) => {
            const s = typeof v === 'string' ? v.trim() : ''
            if (!s) return ''
            if (/[\r\n\0]/.test(s) || !isAbsolute(s)) throw badRequest('权重文件路径必须是无换行符的绝对路径：' + s.slice(0, 120))
            return s
          }
          const gptWeights = cleanWeight(body.gptWeights)
          const sovitsWeights = cleanWeight(body.sovitsWeights)
          const opts = {
            model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : engCfg.model,
            source: ['modelscope', 'huggingface', 'hf-mirror'].includes(body.source) ? body.source : engCfg.source,
            device: ['auto', 'cuda', 'mps', 'cpu'].includes(body.device) ? body.device : engCfg.device,
            port: Number(body.port) >= 1024 && Number(body.port) <= 65535 ? Number(body.port) : engCfg.port,
            host: body.host === '0.0.0.0' ? '0.0.0.0' : (body.host === '127.0.0.1' ? '127.0.0.1' : engCfg.host),
            ...(gptWeights ? { gptWeights } : {}),
            ...(sovitsWeights ? { sovitsWeights } : {}),
          }
          const engPatch = { ...opts, ...(typeof body.autoStart === 'boolean' ? { autoStart: body.autoStart } : {}) }
          if (engine === 'gpt-sovits') resetGptSovitsWeightsCache(engineBaseUrl(engine, opts.port))
          const r = await ttsHub.start(engine, opts)
          if (r.ok) {
            writeTts({
              ...(body.activate !== false ? { provider: engine, baseUrl: r.baseUrl || engineBaseUrl(engine, opts.port), model: opts.model } : {}),
              localEngines: { [engine]: engPatch },
            })
          }
          return sendJson(res, 200, { ...r, config: ttsView() })
        }
        if (req.method === 'POST' && path === '/tts/engines/stop') {
          if (!ttsHub) throw new Error('插件还没初始化完')
          const body = await readBody(req)
          const engine = String(body.engine || '').trim()
          if (!LOCAL_ENGINE_SPECS[engine]) throw badRequest('不支持的本地引擎：' + engine)
          if (engine === 'gpt-sovits') resetGptSovitsWeightsCache()
          return sendJson(res, 200, ttsHub.stop(engine))
        }
        // ── 兼容旧版 /tts/local* 路由（自动代理到 qwen3-local）──
        if (req.method === 'GET' && path === '/tts/local') {
          return sendJson(res, 200, { ok: true, ...(ttsHub ? await ttsHub.statusOne('qwen3-local') : { installed: false }) })
        }
        if (req.method === 'POST' && path === '/tts/local/install') {
          const body = await readBody(req)
          const cfg = readTts()
          const device = ['auto', 'cpu', 'cuda', 'mps'].includes(body.device) ? body.device : cfg.qwenDevice
          if (!ttsHub) throw new Error('插件还没初始化完')
          return sendJson(res, 200, ttsHub.startInstall('qwen3-local', { device, cudaTag: body.cudaTag || 'auto', pipIndex: typeof body.pipIndex === 'string' ? body.pipIndex : cfg.pipIndex }))
        }
        if (req.method === 'POST' && path === '/tts/local/start') {
          const cfg = readTts()
          if (!ttsHub) throw new Error('插件还没初始化完')
          return sendJson(res, 200, await ttsHub.start('qwen3-local', { model: cfg.qwenModel, source: cfg.qwenSource, device: cfg.qwenDevice, port: cfg.qwenPort, host: cfg.qwenHost }))
        }
        if (req.method === 'POST' && path === '/tts/local/stop') {
          return sendJson(res, 200, ttsHub ? ttsHub.stop('qwen3-local') : { ok: true })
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
          const cloneEngines = new Set(['qwen3-local', 'qwen3-vllm', 'cosyvoice', 'fish-speech', 'gpt-sovits', 'mcp-local'])
          const provider = cloneEngines.has(cfg.provider) ? cfg.provider : 'qwen3-local'
          const patch = {
            provider,
            localVoiceMode: 'clone',
            voice: CLONE_PREFIX + id,
            refAudio: v.path,
            refText: v.refText || '',
            language: v.language && v.language !== 'Auto' ? v.language : cfg.language,
          }
          let restart = false
          let model = cfg.model
          if (provider === 'qwen3-local' || provider === 'qwen3-vllm') {
            // Qwen3-TTS 克隆只能用 Base 模型：保留 0.6B / 1.7B 的选择，换成同尺寸的 Base
            const big = /1\.7B/i.test(provider === 'qwen3-vllm' ? cfg.model : cfg.qwenModel)
            const base = big ? 'Qwen/Qwen3-TTS-12Hz-1.7B-Base' : 'Qwen/Qwen3-TTS-12Hz-0.6B-Base'
            model = base
            if (provider === 'qwen3-local') {
              restart = cfg.qwenModel !== base && Boolean(ttsHub && ttsHub.isRunning('qwen3-local'))
              patch.qwenModel = base
              patch.localEngines = { 'qwen3-local': { model: base } }
            } else if (!/-base$/i.test(String(cfg.model || ''))) {
              patch.model = base
              patch.localEngines = { 'qwen3-vllm': { model: base } }
              restart = Boolean(ttsHub && ttsHub.isRunning('qwen3-vllm'))
            }
          }
          writeTts(patch)
          return sendJson(res, 200, { ok: true, restart, model, provider, config: ttsView() })
        }
        if (req.method === 'GET' && path === '/video') {
          const view = video ? video.view() : null
          const yt = video ? await video.ytdlp() : { found: false }
          return sendJson(res, 200, { ok: true, ...(view || {}), ytdlp: yt, ffmpeg: findFfmpeg(dshHome()) || '', lastCard: readJson(cardCaptureFile(), null) })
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

  // 内置「空白」模式预设（id: blank）运行时兜底：未通过 bundle cordis.patch.yml 挂载时自动补挂
  attachBlankPresetFallback(ctx)

  // 没单独安装的引擎：从 vendor/ 自动挂载（QQ 网关不在这里）。
  try {
    engineMounts = await mountVendoredEngines(ctx)
  } catch (error) {
    engineMounts = [{ id: 'mount', pkg: 'engines', installed: false, mounted: false, error: String((error && error.message) || error) }]
    ctx.logger?.warn?.('内置引擎挂载失败：' + String((error && error.message) || error))
  }

  if (isContextInactive(ctx)) return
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

  ctx.logger?.info?.('dsh-chat-comprehension：聚合入口已挂载（含统一本地语音 CUDA 托管 / TTS / 斗图通道 / 内置引擎）')
}
