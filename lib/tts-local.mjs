/**
 * tts-local.mjs —— 本地 / 自建语音模型的几种常见接口。
 *
 *   openai-like   OpenAI 兼容 POST {base}/audio/speech（vLLM-Omni 跑 Qwen3-TTS、mlx-audio、
 *                 Kokoro-FastAPI、LocalAI，以及本插件自带的 Qwen3-TTS 小服务都是这一种）
 *   gpt-sovits    GPT-SoVITS api_v2：POST {base}/tts
 *   cosyvoice     CosyVoice 自带 FastAPI：POST {base}/inference_sft（回裸 PCM）
 *   fish-speech   Fish-Speech api_server：POST {base}/v1/tts
 *   custom-http   自定义：URL + JSON 模板（{{text}} 等占位），回音频或 JSON 里的 base64 / 地址
 *
 * 返回统一成 { buffer, contentType, format }；不是 WAV 的（mp3/flac/ogg）能用 ffmpeg 就转成 WAV，
 * 这样后面才能算时长、判空、转 SILK。转不了就原样返回，浏览器和 QQ 也都认 mp3。
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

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

/** ffmpeg 在哪：DSH 自己的 tools 目录 → PATH。找不到返回 ''。 */
export function findFfmpeg(home) {
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  const fromEnv = String(process.env.DSH_FFMPEG_PATH || process.env.FFMPEG_PATH || '').trim()
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  const dshHome = home || process.env.DSH_HOME || join(homedir(), '.dsh')
  const candidates = [join(dshHome, 'tools', 'ffmpeg', 'bin', exe), join(dshHome, 'bin', exe)]
  for (const dir of String(process.env.PATH || process.env.Path || '').split(delimiter).filter(Boolean)) candidates.push(join(dir, exe))
  if (process.platform === 'darwin') candidates.push('/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg')
  return candidates.find((p) => { try { return existsSync(p) } catch { return false } }) || ''
}

/**
 * 统一成 WAV（能转就转）。run 是调用方给的异步子进程函数（index.js 的 runProcess）。
 * @returns {Promise<{buffer:Buffer, contentType:string, format:string}>}
 */
export async function toWav(buffer, { run, pcmRate = 24000, expect = '' } = {}) {
  const format = sniffAudio(buffer)
  if (format === 'wav') return { buffer, contentType: 'audio/wav', format }
  if (format === 'text') {
    const text = buffer.toString('utf8', 0, Math.min(buffer.length, 400)).replace(/\s+/g, ' ')
    throw new Error('语音服务没回音频，回的是：' + text)
  }
  if (format === '' && expect === 'pcm') {
    return { buffer: pcmToWav(buffer, pcmRate || 24000), contentType: 'audio/wav', format: 'wav' }
  }
  const ffmpeg = run ? findFfmpeg() : ''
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

async function readAudioResponse(res, label) {
  if (!res.ok) {
    const raw = await res.text().catch(() => '')
    throw new Error(label + ' 调用失败：HTTP ' + res.status + ' ' + raw.replace(/\s+/g, ' ').slice(0, 300))
  }
  return Buffer.from(await res.arrayBuffer())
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

/** GPT-SoVITS api_v2.py：POST /tts（JSON）。参考音频是服务端那台机器上的路径。 */
export async function gptSovitsTts(cfg, text) {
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
 * CosyVoice runtime/python/fastapi/server.py：/inference_sft（表单），回裸 16 位 PCM。
 * 只用预置音色（spk_id）这一种：instruct / 零样本克隆各版本接口不一样，要用就走「自定义 HTTP」。
 */
export async function cosyVoiceTts(cfg, text) {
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

/** Fish-Speech api_server：POST /v1/tts（JSON）。 */
export async function fishSpeechTts(cfg, text) {
  const body = { text, format: 'wav', streaming: false, normalize: true }
  if (String(cfg.voice || '').trim()) body.reference_id = String(cfg.voice).trim()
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
  return String(template).replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (m, k) => (k in values ? jsonEscapeInner(values[k]) : m))
}

function pickPath(obj, path) {
  let cur = obj
  for (const part of String(path || '').split('.').filter(Boolean)) {
    if (cur === null || cur === undefined) return undefined
    cur = cur[/^\d+$/.test(part) ? Number(part) : part]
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
    const audio = await fetch(value, { signal: AbortSignal.timeout(60_000) })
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
  const paths = cfg.provider === 'custom-http' ? [''] : ['/health', '/audio/voices', '/models', '/docs', '']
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
