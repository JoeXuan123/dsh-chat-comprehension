/**
 * silk.mjs —— 把合成好的 WAV 转成 QQ 语音原生的 SILK 格式。
 *
 * QQ 的语音消息本来就是 SILK；直接传 WAV 时，时长和音质由平台自己转码决定。
 * 这里先把 WAV 统一成「单声道 · 16 位 · 24 kHz」的 PCM，再交给 silk-wasm 编码。
 * silk-wasm 是可选依赖（约 300 KB，MIT）：没装或编码失败时返回 null，调用方照旧发 WAV。
 */

const TARGET_RATE = 24000
let silkModule

async function loadSilk() {
  if (silkModule !== undefined) return silkModule
  try {
    const mod = await import('silk-wasm')
    silkModule = mod && typeof mod.encode === 'function' ? mod : (mod && mod.default && typeof mod.default.encode === 'function' ? mod.default : null)
  } catch {
    silkModule = null
  }
  return silkModule
}

/** silk-wasm 是否可用（给体检用）。 */
export async function silkAvailable() {
  return Boolean(await loadSilk())
}

/** 解析 PCM WAV：返回 { rate, channels, bits, data }；不是能处理的 WAV 返回 null。 */
export function parseWav(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 44) return null
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') return null
  let fmt = null
  let offset = 12
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    if (id === 'fmt ') {
      // 标准 PCM fmt 块至少 16 字节，且不能越过当前 chunk 或 buffer 边界
      if (size < 16 || offset + 24 > buffer.length || offset + 8 + size > buffer.length) return null
      let format = buffer.readUInt16LE(offset + 8)
      const channels = buffer.readUInt16LE(offset + 10)
      const rate = buffer.readUInt32LE(offset + 12)
      const bits = buffer.readUInt16LE(offset + 22)
      // WAVE_FORMAT_EXTENSIBLE：真正的格式在子格式 GUID 的前两字节（payload 偏移 24..25，要求 size >= 26）
      if (format === 0xfffe) {
        if (size < 26 || offset + 34 > buffer.length) return null
        format = buffer.readUInt16LE(offset + 32)
      }
      fmt = { format, channels, rate, bits }
    }
    if (id === 'data') {
      if (!fmt) return null
      // 流式 WAV 的 data 长度可能是 0 或 0x7fffffff / 0xffffffff 占位值，按实际剩余字节截
      const isStreamingPlaceholder = size === 0 || size === 0xffffffff || size === 0x7fffffff
      const end = isStreamingPlaceholder ? buffer.length : Math.min(buffer.length, offset + 8 + size)
      return { ...fmt, data: buffer.subarray(offset + 8, end) }
    }
    if (size > buffer.length - offset - 8) break
    offset += 8 + size + (size % 2)
  }
  return null
}

/** 任意 PCM（8/16/24/32 位整数或 32 位浮点、任意声道）→ 单声道 16 位、目标采样率。 */
const MAX_OUT_FRAMES = 28_800_000 // 20 min @ 24kHz
export function toMono16(wav, targetRate = TARGET_RATE) {
  const { format, channels, rate, bits, data } = wav
  if (!Number.isInteger(channels) || channels < 1 || channels > 8) return null
  if (!Number.isFinite(rate) || rate < 4000 || rate > 384000) return null
  const bytes = bits / 8
  if (![1, 2, 3, 4].includes(bytes)) return null
  if (format !== 1 && !(format === 3 && bits === 32)) return null
  const frames = Math.floor(data.length / (bytes * channels))
  if (frames <= 0 || frames > MAX_OUT_FRAMES * 4) return null
  const outFrames = rate === targetRate ? frames : Math.max(1, Math.round(frames * targetRate / rate))
  if (!Number.isFinite(outFrames) || outFrames <= 0 || outFrames > MAX_OUT_FRAMES) return null
  const sample = (i) => {
    const p = i * bytes
    if (format === 3) return Math.max(-1, Math.min(1, data.readFloatLE(p)))
    if (bytes === 1) return (data[p] - 128) / 128
    if (bytes === 2) return data.readInt16LE(p) / 32768
    if (bytes === 3) return data.readIntLE(p, 3) / 8388608
    return data.readInt32LE(p) / 2147483648
  }
  const mono = new Float32Array(frames)
  for (let f = 0; f < frames; f++) {
    let sum = 0
    for (let c = 0; c < channels; c++) sum += sample(f * channels + c)
    mono[f] = sum / channels
  }
  const out = Buffer.alloc(outFrames * 2)
  for (let i = 0; i < outFrames; i++) {
    let v
    if (rate === targetRate) v = mono[i]
    else {
      const src = i * rate / targetRate
      const i0 = Math.min(frames - 1, Math.floor(src))
      const i1 = Math.min(frames - 1, i0 + 1)
      v = mono[i0] + (mono[i1] - mono[i0]) * (src - i0)
    }
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32767))), i * 2)
  }
  return out
}

/**
 * WAV → SILK。成功返回 { buffer, seconds }，否则 null（没装 silk-wasm / 不是 PCM WAV / 编码出错）。
 */
export async function wavToSilk(wavBuffer) {
  const silk = await loadSilk()
  if (!silk) return null
  const wav = parseWav(wavBuffer)
  if (!wav) return null
  const pcm = toMono16(wav, TARGET_RATE)
  if (!pcm || pcm.length < 2) return null
  try {
    const result = await silk.encode(pcm, TARGET_RATE)
    const data = result && result.data
    if (!data || data.byteLength === 0) return null
    const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
    const seconds = typeof result.duration === 'number' ? result.duration / 1000 : pcm.length / 2 / TARGET_RATE
    return { buffer, seconds }
  } catch {
    return null
  }
}
