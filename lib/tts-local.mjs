/**
 * tts-local.mjs —— 本地 / 自建语音模型的几种常见接口。
 *
 *   openai-like   OpenAI 兼容 POST {base}/audio/speech（vLLM-Omni 跑 Qwen3-TTS、mlx-audio、
 *                 Kokoro-FastAPI、LocalAI，以及本插件自带的 Qwen3-TTS 小服务都是这一种）
 *   gpt-sovits    GPT-SoVITS api_v2：POST {base}/tts（支持自定义 GPT / SoVITS 权重自动切换）
 *   cosyvoice     CosyVoice 自带 FastAPI：POST {base}/inference_sft（回裸 PCM）
 *   fish-speech   Fish-Speech api_server：POST {base}/v1/tts
 *   custom-http   自定义：URL + JSON 模板（{{text}} 等占位），回音频或 JSON 里的 base64 / 地址
 *
 * 返回统一成 { buffer, contentType, format }；不是 WAV 的（mp3/flac/ogg）能用 ffmpeg 就转成 WAV，
 * 这样后面才能算时长、判空、转 SILK。转不了就原样返回，浏览器和 QQ 也都认 mp3。
 */
import { lookup as dnsLookup } from 'node:dns/promises'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { delimiter, join, resolve, sep } from 'node:path'

const MAX_AUDIO_BYTES = 64 * 1024 * 1024

const LANG_CODES = { chinese: 'zh', english: 'en', japanese: 'ja', korean: 'ko', cantonese: 'yue', auto: 'auto' }
export function langCode(language) {
  const key = String(language || 'auto').trim().toLowerCase()
  return LANG_CODES[key] || (key.length <= 4 ? key : 'auto')
}

/** 认音频格式（看文件头）。 */
export function sniffAudio(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return ''
  const head4 = buffer.toString('ascii', 0, 4)
  if (head4 === 'RIFF' && buffer.length >= 12 && buffer.toString('ascii', 8, 12) === 'WAVE') return 'wav'
  if (head4 === 'fLaC') return 'flac'
  if (head4 === 'OggS') return 'ogg'
  if (buffer.toString('ascii', 0, 3) === 'ID3' || (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)) return 'mp3'
  if (buffer.subarray(0, 10).toString('latin1').includes('#!SILK')) return 'silk'
  const first = buffer.toString('utf8', 0, Math.min(buffer.length, 64)).trim()
  if (first.startsWith('{') || first.startsWith('[') || first.startsWith('<')) return 'text'
  return ''
}

/** 裸 16 位 PCM → WAV。 */
export function pcmToWav(pcm, sampleRate = 24000, channels = 1) {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * channels * 2, 28)
  header.writeUInt16LE(channels * 2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

/** ffmpeg 在哪：环境变量 → DSH companion/tools 目录 → PATH。找不到返回 ''。 */
export function findFfmpeg(home) {
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  const fromEnv = String(process.env.DSH_FFMPEG_PATH || process.env.FFMPEG_PATH || '').trim()
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  const dshHome = home || process.env.DSH_HOME || join(homedir(), '.dsh')
  const candidates = [
    join(dshHome, 'companion', 'bin', exe),
    join(dshHome, 'tools', 'ffmpeg', 'bin', exe),
    join(dshHome, 'bin', exe),
  ]
  for (const dir of String(process.env.PATH || process.env.Path || '').split(delimiter).filter(Boolean)) candidates.push(join(dir, exe))
  if (process.platform === 'darwin') candidates.push('/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg')
  return candidates.find((p) => { try { return existsSync(p) } catch { return false } }) || ''
}

/**
 * 统一成 WAV（能转就转）。run 是调用方给的异步子进程函数（index.js 的 runProcess）。
 * @returns {Promise<{buffer:Buffer, contentType:string, format:string}>}
 */
export async function toWav(buffer, { run, pcmRate = 24000, expect = '', home = '' } = {}) {
  const format = sniffAudio(buffer)
  if (format === 'wav') return { buffer, contentType: 'audio/wav', format }
  if (format === 'text') {
    const text = buffer.toString('utf8', 0, Math.min(buffer.length, 400)).replace(/\s+/g, ' ')
    throw new Error('语音服务没回音频，回的是：' + text)
  }
  if (format === '' && expect === 'pcm') {
    return { buffer: pcmToWav(buffer, pcmRate || 24000), contentType: 'audio/wav', format: 'wav' }
  }
  const ffmpeg = run ? findFfmpeg(home) : ''
  if (ffmpeg && format !== 'silk') {
    const r = await run(ffmpeg, ['-v', 'error', '-i', 'pipe:0', '-f', 'wav', '-acodec', 'pcm_s16le', '-ac', '1', '-ar', '24000', 'pipe:1'],
      { input: buffer, timeout: 60_000, maxBytes: 128 * 1024 * 1024, binary: true })
    if (r.status === 0 && r.stdout && r.stdout.length > 44) return { buffer: r.stdout, contentType: 'audio/wav', format: 'wav' }
  }
  const types = { mp3: 'audio/mpeg', flac: 'audio/flac', ogg: 'audio/ogg', silk: 'audio/silk' }
  return { buffer, contentType: types[format] || 'application/octet-stream', format: format || 'unknown' }
}

function joinUrl(base, path) {
  return String(base || '').replace(/\/+$/, '') + (path.startsWith('/') ? path : '/' + path)
}

function isForbiddenDownloadHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]
  if (!h) return true
  if (h === '0.0.0.0' || h === '::') return true
  if (/^169\.254\./.test(h)) return true
  if (/^fe[89ab]/i.test(h)) return true
  if (h.startsWith('::ffff:')) {
    let mapped = h.slice(7)
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(mapped)
    if (hex) {
      const hi = parseInt(hex[1], 16), lo = parseInt(hex[2], 16)
      mapped = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`
    }
    if (/^169\.254\.|^0\./.test(mapped)) return true
  }
  return false
}

async function assertDownloadHostSafe(hostname) {
  if (isForbiddenDownloadHost(hostname)) throw new Error('拒绝访问云元数据或非法地址：' + hostname)
  const clean = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (clean && !isIP(clean)) {
    let addrs = []
    try { addrs = await dnsLookup(clean, { all: true }) } catch { addrs = [] }
    for (const a of addrs) {
      if (isForbiddenDownloadHost(a.address)) throw new Error('拒绝访问解析到云元数据或非法地址的域名：' + hostname)
    }
  }
}

async function fetchAudioUrlSafe(rawUrl, timeoutMs = 60_000) {
  let current
  try { current = new URL(String(rawUrl || '').trim()) } catch { throw new Error('返回的音频地址无效') }
  if (current.protocol !== 'http:' && current.protocol !== 'https:') throw new Error('音频地址协议不被允许')
  await assertDownloadHostSafe(current.hostname)
  for (let hop = 0; hop <= 3; hop++) {
    const res = await fetch(current.href, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (!loc) return res
      try { await res.body?.cancel?.() } catch {}
      if (hop === 3) throw new Error('音频下载地址重定向次数过多')
      current = new URL(loc, current.href)
      if (current.protocol !== 'http:' && current.protocol !== 'https:') throw new Error('音频重定向协议不被允许')
      await assertDownloadHostSafe(current.hostname)
      continue
    }
    return res
  }
  throw new Error('音频下载地址重定向次数过多')
}

async function readAudioResponse(res, label, maxBytes = MAX_AUDIO_BYTES) {
  if (!res.ok) {
    const raw = await res.text().catch(() => '')
    throw new Error(label + ' 调用失败：HTTP ' + res.status + ' ' + raw.replace(/\s+/g, ' ').slice(0, 300))
  }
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

function normPath(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p
}

function isAllowedRefPath(filePath, { allowedDirs = [], allowedFiles = [] } = {}) {
  const realTarget = realpathSync(filePath)
  const nt = normPath(realTarget)
  for (const f of allowedFiles) {
    if (!f) continue
    try {
      if (normPath(realpathSync(f)) === nt) return realTarget
    } catch { /* ignore */ }
  }
  const dirs = allowedDirs.length
    ? allowedDirs
    : [join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'tts-qwen3', 'voices')]
  for (const d of dirs) {
    if (!d) continue
    let rd
    try { rd = realpathSync(d) } catch { rd = resolve(d) }
    const nd = normPath(rd)
    if (nt === nd || nt.startsWith(nd + sep)) return realTarget
  }
  return null
}

/** 安全读取参考音频（仅允许 data: URI、voices 目录树内文件或已登记自定义模型参考音频，且必须为合法音频头）。 */
export function readRefAudioBuffer(refAudio, { allowedDirs = [], allowedFiles = [] } = {}) {
  const s = String(refAudio || '').trim()
  if (!s) return null
  if (s.startsWith('data:')) {
    const i = s.indexOf(',')
    if (i < 0) return null
    const buf = Buffer.from(s.slice(i + 1), 'base64')
    if (buf.byteLength === 0 || buf.byteLength > MAX_AUDIO_BYTES) throw new Error('参考音频大小超出限制（≤64MB）')
    return buf
  }
  if (s.includes('\0') || !existsSync(s)) return null
  const safePath = isAllowedRefPath(s, { allowedDirs, allowedFiles })
  if (!safePath) throw new Error('参考音频路径不在允许的角色声音目录内，请在「角色声音」上传或通过自定义模型登记')
  const st = statSync(safePath)
  if (!st.isFile() || st.size <= 0 || st.size > MAX_AUDIO_BYTES) throw new Error('参考音频文件大小异常')
  const buf = readFileSync(safePath)
  const fmt = sniffAudio(buf)
  if (!fmt || fmt === 'text') throw new Error('参考音频不是有效的音频文件（wav/mp3/flac/ogg）')
  return buf
}

function authHeaders(cfg) {
  const key = String(cfg.apiKey || '').trim()
  return key ? { authorization: 'Bearer ' + key } : {}
}

const timeoutOf = (cfg) => Math.max(10, Math.min(900, Number(cfg.timeoutSec) || 180)) * 1000

/** 从 Qwen3-TTS 模型名推任务类型（vLLM-Omni 要 task_type）。 */
export function qwenTaskType(model) {
  const m = String(model || '')
  if (/voicedesign/i.test(m)) return 'VoiceDesign'
  if (/-base\b|-base$/i.test(m)) return 'Base'
  if (/customvoice/i.test(m)) return 'CustomVoice'
  return ''
}

/** OpenAI 兼容 /audio/speech。qwen=true 时带上 Qwen3-TTS 的扩展字段。 */
export async function openaiLikeTts(cfg, text, { qwen = false } = {}) {
  const body = {
    model: cfg.model || undefined,
    input: text,
    voice: cfg.voice || undefined,
    response_format: 'wav',
  }
  if (Number(cfg.speed) > 0 && Number(cfg.speed) !== 1) body.speed = Number(cfg.speed)
  if (qwen) {
    if (cfg.language) body.language = cfg.language
    if (String(cfg.instructions || '').trim()) body.instructions = String(cfg.instructions).trim()
    const task = qwenTaskType(cfg.model)
    if (task) body.task_type = task
    if (String(cfg.refAudio || '').trim()) body.ref_audio = String(cfg.refAudio).trim()
    if (String(cfg.refText || '').trim()) body.ref_text = String(cfg.refText).trim()
  } else if (String(cfg.instructions || '').trim()) {
    body.instructions = String(cfg.instructions).trim()
  }
  const res = await fetch(joinUrl(cfg.baseUrl, '/audio/speech'), {
    method: 'POST',
    headers: { ...authHeaders(cfg), 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutOf(cfg)),
  })
  return readAudioResponse(res, qwen ? 'Qwen3-TTS' : 'OpenAI 兼容 TTS')
}

const activeGptSovitsWeights = new Map()

export function resetGptSovitsWeightsCache(baseUrl = '') {
  const key = String(baseUrl || '').replace(/\/+$/, '')
  if (key) activeGptSovitsWeights.delete(key)
  else activeGptSovitsWeights.clear()
}

async function syncGptSovitsWeights(cfg) {
  const base = String(cfg.baseUrl || '').replace(/\/+$/, '')
  if (!base) return
  const prev = activeGptSovitsWeights.get(base) || { gpt: '', sovits: '' }
  const gpt = String(cfg.gptWeights || '').trim()
  const sovits = String(cfg.sovitsWeights || '').trim()
  if (gpt && prev.gpt !== gpt) {
    const r = await fetch(joinUrl(base, '/set_gpt_weights?weights_path=' + encodeURIComponent(gpt)), {
      method: 'GET',
      headers: authHeaders(cfg),
      signal: AbortSignal.timeout(60_000),
    })
    if (!r.ok) throw new Error('切换 GPT-SoVITS GPT 权重失败：HTTP ' + r.status)
    prev.gpt = gpt
  }
  if (sovits && prev.sovits !== sovits) {
    const r = await fetch(joinUrl(base, '/set_sovits_weights?weights_path=' + encodeURIComponent(sovits)), {
      method: 'GET',
      headers: authHeaders(cfg),
      signal: AbortSignal.timeout(60_000),
    })
    if (!r.ok) throw new Error('切换 GPT-SoVITS SoVITS 权重失败：HTTP ' + r.status)
    prev.sovits = sovits
  }
  activeGptSovitsWeights.set(base, prev)
}

/** GPT-SoVITS api_v2.py：POST /tts（JSON）。参考音频是服务端那台机器上的路径。 */
export async function gptSovitsTts(cfg, text) {
  await syncGptSovitsWeights(cfg)
  const lang = langCode(cfg.language)
  const body = {
    text,
    text_lang: lang === 'auto' ? 'auto' : lang,
    ref_audio_path: String(cfg.refAudio || ''),
    prompt_text: String(cfg.refText || ''),
    prompt_lang: langCode(cfg.refLanguage || cfg.language),
    media_type: 'wav',
    streaming_mode: false,
    text_split_method: 'cut5',
  }
  if (Number(cfg.speed) > 0) body.speed_factor = Number(cfg.speed)
  const res = await fetch(joinUrl(cfg.baseUrl, '/tts'), {
    method: 'POST',
    headers: { ...authHeaders(cfg), 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutOf(cfg)),
  })
  return readAudioResponse(res, 'GPT-SoVITS')
}

/**
 * CosyVoice runtime/python/fastapi/server.py（回裸 16 位 PCM）：
 *   · 有参考音频 + 指令 → /inference_instruct2
 *   · 有参考音频 + 原文 → /inference_zero_shot（CosyVoice2-0.5B 推荐）
 *   · 有参考音频无原文 → /inference_cross_lingual
 *   · 否则 → /inference_sft（CosyVoice-300M-SFT 预置音色）
 */
export async function cosyVoiceTts(cfg, text, refOpts = {}) {
  const refBuf = readRefAudioBuffer(cfg.refAudio, refOpts)
  if (refBuf) {
    const form = new FormData()
    form.append('tts_text', text)
    form.append('prompt_wav', new Blob([refBuf], { type: 'audio/wav' }), 'ref.wav')
    const instruct = String(cfg.instructions || '').trim()
    const refText = String(cfg.refText || '').trim()
    let endpoint = '/inference_cross_lingual'
    if (instruct) {
      endpoint = '/inference_instruct2'
      form.append('instruct_text', instruct)
    } else if (refText) {
      endpoint = '/inference_zero_shot'
      form.append('prompt_text', refText)
    }
    const res = await fetch(joinUrl(cfg.baseUrl, endpoint), {
      method: 'POST',
      headers: authHeaders(cfg),
      body: form,
      signal: AbortSignal.timeout(timeoutOf(cfg)),
    })
    return readAudioResponse(res, 'CosyVoice')
  }
  const form = new URLSearchParams()
  form.set('tts_text', text)
  form.set('spk_id', String(cfg.voice || '中文女'))
  const res = await fetch(joinUrl(cfg.baseUrl, '/inference_sft'), {
    method: 'POST',
    headers: { ...authHeaders(cfg), 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(timeoutOf(cfg)),
  })
  return readAudioResponse(res, 'CosyVoice')
}

/** Fish-Speech api_server：POST /v1/tts（JSON）。支持 reference_id 或直接带参考音频克隆。 */
export async function fishSpeechTts(cfg, text, refOpts = {}) {
  const body = { text, format: 'wav', streaming: false, normalize: true }
  const refBuf = readRefAudioBuffer(cfg.refAudio, refOpts)
  if (refBuf) {
    body.references = [{ audio: refBuf.toString('base64'), text: String(cfg.refText || '') }]
  } else if (String(cfg.voice || '').trim()) {
    body.reference_id = String(cfg.voice).trim()
  }
  const res = await fetch(joinUrl(cfg.baseUrl, '/v1/tts'), {
    method: 'POST',
    headers: { ...authHeaders(cfg), 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutOf(cfg)),
  })
  return readAudioResponse(res, 'Fish-Speech')
}

function jsonEscapeInner(value) {
  return JSON.stringify(String(value ?? '')).slice(1, -1)
}

/** 把模板里的 {{text}} {{voice}} {{model}} {{language}} {{lang}} {{instructions}} 换成转义后的值。 */
export function fillTemplate(template, cfg, text) {
  const values = {
    text, voice: cfg.voice, model: cfg.model, language: cfg.language, lang: langCode(cfg.language),
    instructions: cfg.instructions, ref_audio: cfg.refAudio, ref_text: cfg.refText, speed: cfg.speed || 1,
  }
  return String(template).replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (m, k) => {
    const key = String(k).toLowerCase()
    return Object.hasOwn(values, key) ? jsonEscapeInner(values[key]) : m
  })
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
export function pickPath(obj, path) {
  let cur = obj
  for (const part of String(path || '').split('.').filter(Boolean)) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined
    if (FORBIDDEN_KEYS.has(part)) return undefined
    const key = /^\d+$/.test(part) ? Number(part) : part
    if (!Object.hasOwn(cur, key)) return undefined
    cur = cur[key]
  }
  return cur
}

/** 自定义 HTTP：URL + JSON 模板；回音频，或 JSON（按 audioField 取 base64 / 音频地址）。 */
export async function customHttpTts(cfg, text) {
  const url = String(cfg.baseUrl || '').trim()
  const template = String(cfg.customBody || '').trim() || '{"text": "{{text}}"}'
  const bodyText = fillTemplate(template, cfg, text)
  try { JSON.parse(bodyText) } catch { throw new Error('自定义请求体填完不是合法 JSON；检查模板里的引号') }
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...authHeaders(cfg), 'content-type': 'application/json' },
    body: bodyText,
    signal: AbortSignal.timeout(timeoutOf(cfg)),
  })
  const buffer = await readAudioResponse(res, '自定义 TTS')
  const type = String(res.headers.get('content-type') || '')
  if (!/json/i.test(type) && sniffAudio(buffer) !== 'text') return buffer
  let data
  try { data = JSON.parse(buffer.toString('utf8')) } catch { throw new Error('自定义 TTS 回的 JSON 解析不了') }
  const field = String(cfg.customAudioField || 'audio')
  const value = pickPath(data, field)
  if (typeof value !== 'string' || value === '') throw new Error('自定义 TTS 的 JSON 里没有「' + field + '」字段')
  if (/^https?:\/\//i.test(value)) {
    const audio = await fetchAudioUrlSafe(value, 60_000)
    return readAudioResponse(audio, '下载自定义 TTS 音频')
  }
  return Buffer.from(value.replace(/^data:[^,]*,/, ''), 'base64')
}

/**
 * 测试连接：只看服务在不在、回不回 HTTP，不合成（不花算力）。
 * @returns {Promise<{ok:boolean, status?:number, url:string, detail:string, voices?:string[]}>}
 */
export async function probeService(cfg) {
  const base = String(cfg.baseUrl || '').trim()
  if (!/^https?:\/\//i.test(base)) return { ok: false, url: base, detail: '地址要以 http:// 或 https:// 开头' }
  const paths = cfg.provider === 'custom-http' ? [''] : ['/health', '/v1/health', '/audio/voices', '/v1/models', '/models', '/docs', '']
  let last = ''
  for (const p of paths) {
    const url = p ? joinUrl(base, p) : base
    try {
      const res = await fetch(url, { method: 'GET', headers: authHeaders(cfg), signal: AbortSignal.timeout(5000) })
      let voices
      if (res.ok && /voices/.test(p)) {
        try {
          const j = await res.json()
          const list = Array.isArray(j) ? j : (j.voices || j.data || [])
          voices = list.map((v) => (typeof v === 'string' ? v : (v && (v.name || v.id)))).filter(Boolean).slice(0, 50)
        } catch { /* 不是 JSON */ }
      } else {
        try { if (res.body) await res.body.cancel() } catch { /* ignore */ }
      }
      // 任何 HTTP 回应都说明服务在；404 只是这个路径不存在，接着试下一个
      if (res.status !== 404 || p === '') return { ok: res.status < 500, status: res.status, url, detail: 'HTTP ' + res.status, ...(voices ? { voices } : {}) }
      last = 'HTTP 404'
    } catch (error) {
      const code = error && (error.cause && error.cause.code || error.code || error.name)
      last = code === 'ECONNREFUSED' ? '连不上（端口没开 / 服务没启动）'
        : (code === 'TimeoutError' || code === 'AbortError') ? '5 秒没回应（地址不对或被防火墙挡了）'
          : String((error && error.message) || error)
      if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH') break
    }
  }
  return { ok: false, url: base, detail: last || '没有回应' }
}
