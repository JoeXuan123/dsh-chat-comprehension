/**
 * voices.mjs —— 「角色声音」：用户上传一段角色的声音，用 Qwen3-TTS 的 Base 模型直接克隆。
 *
 * Qwen3-TTS Base 支持「3 秒克隆」：给一段参考音频（最好再给它说的原话），不用训练就能用这个声音读任何文字。
 * 这里只负责：收音频 → 统一成 24 kHz 单声道 WAV（截到 30 秒）→ 存到
 *   $DSH_HOME/tts-qwen3/voices/<id>/ref.wav + meta.json
 * 合成时把 ref_audio / ref_text 交给本地 Qwen3 小服务（本机路径）或 vLLM-Omni（data URI）。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { parseWav } from './silk.mjs'
import { pcmToWav, toWav } from './tts-local.mjs'

const MIN_SECONDS = 3
const MAX_SECONDS = 30
const ID_RE = /^[a-z0-9]{8,24}$/

export function createVoiceStore({ home, runProcess }) {
  const root = join(home, 'tts-qwen3', 'voices')

  const dirOf = (id) => {
    if (!ID_RE.test(String(id || ''))) throw Object.assign(new Error('声音 ID 不对'), { status: 400 })
    return join(root, id)
  }

  function list() {
    let ids = []
    try { ids = readdirSync(root) } catch { return [] }
    const out = []
    for (const id of ids) {
      if (!ID_RE.test(id)) continue
      try {
        const meta = JSON.parse(readFileSync(join(root, id, 'meta.json'), 'utf8'))
        if (existsSync(join(root, id, 'ref.wav'))) out.push({ ...meta, id })
      } catch { /* 坏掉的目录跳过 */ }
    }
    return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  }

  function get(id) {
    const dir = dirOf(id)
    try {
      const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'))
      const wav = join(dir, 'ref.wav')
      return existsSync(wav) ? { ...meta, id, path: wav } : null
    } catch {
      return null
    }
  }

  /** 统一成 24 kHz / 单声道 / 16 位，超过 30 秒截掉。 */
  function trimMono(wavBuffer) {
    const wav = parseWav(wavBuffer)
    if (!wav || wav.format !== 1 || wav.bits !== 16) return { buffer: wavBuffer, seconds: null }
    if (!Number.isInteger(wav.channels) || wav.channels < 1 || wav.channels > 8) return { buffer: wavBuffer, seconds: null }
    if (!Number.isFinite(wav.rate) || wav.rate < 4000 || wav.rate > 192000) return { buffer: wavBuffer, seconds: null }
    const frameBytes = 2 * wav.channels
    const frames = Math.floor(wav.data.length / frameBytes)
    if (frames <= 0) return { buffer: wavBuffer, seconds: 0 }
    const keep = Math.min(frames, Math.floor(MAX_SECONDS * wav.rate))
    let pcm
    if (wav.channels === 1) pcm = Buffer.from(wav.data.subarray(0, keep * 2))
    else {
      pcm = Buffer.alloc(keep * 2)
      for (let f = 0; f < keep; f++) {
        let sum = 0
        for (let c = 0; c < wav.channels; c++) sum += wav.data.readInt16LE(f * frameBytes + c * 2)
        pcm.writeInt16LE(Math.round(sum / wav.channels), f * 2)
      }
    }
    return { buffer: pcmToWav(pcm, wav.rate, 1), seconds: keep / wav.rate, truncated: keep < frames, original: frames / wav.rate }
  }

  /**
   * 新建一个角色声音。audio 是浏览器传来的 base64（任意常见格式；非 WAV 要靠 ffmpeg 转）。
   */
  async function create({ name, refText = '', language = 'Auto', audio }) {
    const cleanName = String(name || '').trim().slice(0, 40)
    if (!cleanName) throw Object.assign(new Error('给这个声音起个名字'), { status: 400 })
    if (typeof audio !== 'string' || audio.length < 100) throw Object.assign(new Error('没收到音频'), { status: 400 })
    const raw = Buffer.from(audio.replace(/^data:[^,]*,/, ''), 'base64')
    if (raw.length > 20 * 1024 * 1024) throw Object.assign(new Error('音频太大（超过 20 MB）；截一段 3–30 秒的就够'), { status: 400 })
    const unified = await toWav(raw, { run: runProcess })
    if (unified.format !== 'wav') {
      throw Object.assign(new Error('这个格式转不了 WAV（没装 ffmpeg？）；可以先自己转成 .wav 再上传'), { status: 400 })
    }
    let wavBuf = unified.buffer
    const parsedInit = parseWav(wavBuf)
    // 非 16-bit PCM 或高采样率/多声道 WAV：优先用 ffmpeg 归一化为 24kHz 单声道 16-bit
    if ((!parsedInit || parsedInit.format !== 1 || parsedInit.bits !== 16 || parsedInit.rate > 48000) && runProcess) {
      const { findFfmpeg } = await import('./tts-local.mjs')
      const ffmpeg = findFfmpeg(home)
      if (ffmpeg) {
        const norm = await runProcess(ffmpeg, ['-v', 'error', '-i', 'pipe:0', '-f', 'wav', '-acodec', 'pcm_s16le', '-ac', '1', '-ar', '24000', 'pipe:1'],
          { input: wavBuf, timeout: 60_000, maxBytes: 64 * 1024 * 1024, binary: true })
        if (norm.status === 0 && norm.stdout && norm.stdout.length > 44) wavBuf = norm.stdout
      }
    }
    const trimmed = trimMono(wavBuf)
    if (trimmed.seconds !== null && trimmed.seconds < MIN_SECONDS) {
      throw Object.assign(new Error('太短了（' + trimmed.seconds.toFixed(1) + ' 秒）；至少要 ' + MIN_SECONDS + ' 秒清楚的人声'), { status: 400 })
    }
    const id = randomBytes(8).toString('hex')
    const dir = join(root, id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'ref.wav'), trimmed.buffer)
    const meta = {
      id,
      name: cleanName,
      refText: String(refText || '').trim().slice(0, 1000),
      language: String(language || 'Auto').slice(0, 40),
      seconds: trimmed.seconds,
      truncated: Boolean(trimmed.truncated),
      createdAt: new Date().toISOString(),
    }
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8')
    return meta
  }

  function update(id, { name, refText }) {
    const v = get(id)
    if (!v) throw Object.assign(new Error('没有这个声音'), { status: 404 })
    const meta = { ...v }
    delete meta.path
    if (typeof name === 'string' && name.trim()) meta.name = name.trim().slice(0, 40)
    if (typeof refText === 'string') meta.refText = refText.trim().slice(0, 1000)
    writeFileSync(join(dirOf(id), 'meta.json'), JSON.stringify(meta, null, 2), 'utf8')
    return meta
  }

  function remove(id) {
    const dir = dirOf(id)
    if (!existsSync(dir)) return false
    rmSync(dir, { recursive: true, force: true })
    return true
  }

  /** 合成时用：本地服务给路径；远端（vLLM-Omni）给 data URI。 */
  function refFor(id, { asDataUri = false } = {}) {
    const v = get(id)
    if (!v) return null
    return {
      refAudio: asDataUri ? 'data:audio/wav;base64,' + readFileSync(v.path).toString('base64') : v.path,
      refText: v.refText || '',
      language: v.language,
      name: v.name,
    }
  }

  return { list, get, create, update, remove, refFor, root }
}
