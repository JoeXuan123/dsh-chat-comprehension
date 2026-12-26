/**
 * cuda-env.mjs —— 跨平台硬件 / NVIDIA 驱动 / CUDA / 系统依赖自动体检与 PyTorch 源矩阵。
 *
 * 目标：让用户不用自己查「驱动版本对应哪个 CUDA」「PyTorch 该装 cu124 还是 cu128」
 * 「显存够不够跑 vLLM / CosyVoice / Fish-Speech / GPT-SoVITS / Qwen3-TTS」。
 *
 * 所有计算/匹配逻辑拆成纯函数导出，便于单元测试；硬件探测结果缓存 60 秒（支持手动刷新）。
 */
import { existsSync, readdirSync, statfsSync } from 'node:fs'
import { arch as osArch, cpus, freemem, homedir, platform as osPlatform, totalmem } from 'node:os'
import { delimiter, join } from 'node:path'
import { findFfmpeg } from './tts-local.mjs'
import { probe as probeUrl } from './net.mjs'

const CACHE_TTL_MS = 60_000
let cached = { at: 0, home: '', data: null }

/** 从 `nvidia-smi` 头部输出解析驱动最高支持的 CUDA 版本（例如 "CUDA Version: 12.6"）。 */
export function parseDriverCudaVersion(text) {
  const m = /CUDA\s+Version:\s*(\d+)\.(\d+)/i.exec(String(text || ''))
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), raw: `${m[1]}.${m[2]}` }
}

/** 从 `nvcc --version` 输出解析本地安装的 CUDA Toolkit 版本（可选，PyTorch 轮子自带运行时，仅编译扩展时需要）。 */
export function parseNvccVersion(text) {
  const m = /release\s+(\d+)\.(\d+)/i.exec(String(text || ''))
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), raw: `${m[1]}.${m[2]}` }
}

/** 从 `nvidia-smi --query-gpu=name,memory.total,memory.free,driver_version --format=csv,noheader,nounits` 解析 GPU 列表。 */
export function parseNvidiaGpus(csv) {
  const out = []
  for (const rawLine of String(csv || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || /failed|not found|error/i.test(line)) continue
    const parts = line.split(',').map((s) => s.trim())
    if (parts.length < 2) continue
    const name = parts[0]
    const vramTotalMb = Number(parts[1]) || 0
    const vramFreeMb = Number(parts[2]) || 0
    const driver = parts[3] || ''
    if (!name) continue
    out.push({
      name,
      vramTotalMb,
      vramFreeMb,
      vramTotalGb: Math.round((vramTotalMb / 1024) * 10) / 10,
      vramFreeGb: Math.round((vramFreeMb / 1024) * 10) / 10,
      driver,
    })
  }
  return out
}

function isBlackwellGpu(gpus) {
  return (gpus || []).some((g) => /\b(RTX\s*50\d{2}|RTX\s*PRO\s*[456]000|B100|B200|GB200)\b/i.test(String(g.name || '')))
}

function cudaGe(v, major, minor) {
  if (!v || !Number.isFinite(v.major)) return false
  return v.major > major || (v.major === major && (v.minor || 0) >= minor)
}

/**
 * 给定硬件与期望设备，返回最匹配的 PyTorch 轮子标签、官方源和国内加速候选。
 * @returns {{
 *   tag: 'cu128'|'cu126'|'cu124'|'cu121'|'cu118'|'mps'|'cpu',
 *   device: 'cuda'|'mps'|'cpu',
 *   label: string,
 *   officialIndex: string,
 *   mirrorIndexes: Array<{ label: string, url: string }>,
 *   driverTooOld: boolean,
 *   driverUpgradeRecommended: boolean,
 *   noGpuDetected: boolean,
 *   advice: string,
 * }}
 */
export function selectTorchWheel({
  platform = osPlatform(),
  arch = osArch(),
  gpus = [],
  driverCuda = null,
  desiredDevice = 'auto',
} = {}) {
  const mkIndexes = (tag) => {
    if (!tag || tag === 'mps') return { officialIndex: '', mirrorIndexes: [] }
    const officialIndex = `https://download.pytorch.org/whl/${tag}`
    const mirrorIndexes = [
      { label: `阿里云 PyTorch 镜像 (${tag})`, url: `https://mirrors.aliyun.com/pytorch-wheels/${tag}` },
      { label: `上海交大 PyTorch 镜像 (${tag})`, url: `https://mirror.sjtu.edu.cn/pytorch-wheels/${tag}` },
      { label: `PyTorch 官方源 (${tag})`, url: officialIndex },
    ]
    return { officialIndex, mirrorIndexes }
  }

  const want = String(desiredDevice || 'auto').toLowerCase()
  if (want === 'cpu') {
    const idx = mkIndexes('cpu')
    return {
      tag: 'cpu', device: 'cpu', label: 'CPU 版（手动指定）',
      ...idx, driverTooOld: false, driverUpgradeRecommended: false, noGpuDetected: gpus.length === 0,
      advice: '已选择 CPU 版 PyTorch（安装包小、不依赖显卡，但语音合成较慢）。',
    }
  }

  if (platform === 'darwin') {
    if (arch === 'arm64') {
      return {
        tag: 'mps', device: 'mps', label: 'macOS Apple Silicon (MPS GPU 加速)',
        officialIndex: '', mirrorIndexes: [],
        driverTooOld: false, driverUpgradeRecommended: false, noGpuDetected: false,
        advice: '苹果 M 系列芯片直接走 PyPI 默认 PyTorch（内置 MPS 加速），无需配置 CUDA。',
      }
    }
    return {
      tag: 'cpu', device: 'cpu', label: 'macOS Intel (CPU)',
      officialIndex: '', mirrorIndexes: [],
      driverTooOld: false, driverUpgradeRecommended: false, noGpuDetected: true,
      advice: 'Intel Mac 没有 CUDA/MPS，使用 CPU 版 PyTorch（建议用 0.6B 或云端语音）。',
    }
  }

  const hasGpu = Array.isArray(gpus) && gpus.length > 0
  if (!hasGpu && want !== 'cuda') {
    const idx = mkIndexes('cpu')
    return {
      tag: 'cpu', device: 'cpu', label: 'CPU 版（未检测到 NVIDIA 显卡）',
      ...idx, driverTooOld: false, driverUpgradeRecommended: false, noGpuDetected: true,
      advice: '当前机器未检测到 NVIDIA 显卡（或未装显卡驱动），将使用 CPU 版 PyTorch。如果有 N 卡，请先安装/更新 NVIDIA 驱动。',
    }
  }

  // 有 NVIDIA 显卡，或用户显式强制 CUDA
  const blackwell = isBlackwellGpu(gpus)
  let tag = 'cu124'
  let driverTooOld = false
  let driverUpgradeRecommended = false
  let advice = ''

  if (driverCuda) {
    if (cudaGe(driverCuda, 12, 8)) {
      tag = 'cu128'
      advice = `驱动支持 CUDA ${driverCuda.raw}，自动选用 PyTorch cu128（含 RTX 50 系 Blackwell 支持），无需单独安装系统 CUDA Toolkit。`
    } else if (cudaGe(driverCuda, 12, 6)) {
      tag = blackwell ? 'cu128' : 'cu126'
      driverUpgradeRecommended = blackwell
      advice = blackwell
        ? `检测到 RTX 50 系显卡，需要 CUDA 12.8 驱动（当前驱动仅支持 ${driverCuda.raw}），请先升级 NVIDIA 驱动到 570+。`
        : `驱动支持 CUDA ${driverCuda.raw}，自动选用 PyTorch cu126（自带 CUDA 运行时，无需单独装 CUDA Toolkit）。`
    } else if (cudaGe(driverCuda, 12, 4)) {
      tag = 'cu124'
      driverUpgradeRecommended = blackwell
      advice = `驱动支持 CUDA ${driverCuda.raw}，自动选用 PyTorch cu124（稳定通用）。`
    } else if (cudaGe(driverCuda, 12, 1)) {
      tag = 'cu121'
      driverUpgradeRecommended = blackwell
      advice = `驱动支持 CUDA ${driverCuda.raw}，自动选用 PyTorch cu121。建议日后把 NVIDIA 驱动升到较新版以支持最新模型。`
    } else if (cudaGe(driverCuda, 11, 8)) {
      tag = 'cu118'
      driverUpgradeRecommended = true
      advice = `驱动支持 CUDA ${driverCuda.raw}（偏旧），选用 PyTorch cu118；若遇到新包不兼容，请升级 NVIDIA 驱动。`
    } else {
      driverTooOld = true
      const idx = mkIndexes('cpu')
      return {
        tag: 'cpu', device: 'cpu', label: `CPU 回退（驱动 CUDA ${driverCuda.raw} 过旧）`,
        ...idx, driverTooOld: true, driverUpgradeRecommended: true, noGpuDetected: !hasGpu,
        advice: `检测到 NVIDIA 显卡但驱动过旧（仅支持 CUDA ${driverCuda.raw}，PyTorch 至少需要 CUDA 11.8 / 驱动 525+）。请升级 NVIDIA 驱动后重试，或暂时以 CPU 模式运行。`,
      }
    }
  } else {
    tag = blackwell ? 'cu128' : 'cu124'
    advice = hasGpu
      ? `检测到 NVIDIA 显卡但未读到 CUDA 版本号，默认选用 PyTorch ${tag}。`
      : `当前未检测到 NVIDIA 显卡，但你手动选择了 CUDA（将安装 PyTorch ${tag}）。`
  }

  const idx = mkIndexes(tag)
  return {
    tag,
    device: 'cuda',
    label: `NVIDIA CUDA (${tag.toUpperCase()})`,
    ...idx,
    driverTooOld,
    driverUpgradeRecommended,
    noGpuDetected: !hasGpu,
    advice,
  }
}

/**
 * 探测 PyTorch 轮子镜像：只接受真正返回 HTTP 200 且包含 torch 索引项的源，
 * 防止某些镜像缺新版本（如 cu128）导致安装失败；所有镜像不通则回退官方源。
 */
export async function pickTorchIndex(wheelSpec, { log = () => {} } = {}) {
  if (!wheelSpec || !wheelSpec.officialIndex) {
    return { url: '', label: 'PyPI 默认源', probed: false }
  }
  const candidates = Array.isArray(wheelSpec.mirrorIndexes) && wheelSpec.mirrorIndexes.length
    ? wheelSpec.mirrorIndexes
    : [{ label: `PyTorch 官方 (${wheelSpec.tag})`, url: wheelSpec.officialIndex }]
  const results = []
  for (const c of candidates) {
    const testUrl = c.url.replace(/\/+$/, '') + '/torch/'
    const r = await probeUrl(testUrl, { timeoutMs: 4500, maxBytes: 16 * 1024 })
    const bytes = Number(r.bytes) || 0
    if (r.ok && bytes > 200) {
      results.push({ ...c, ms: r.ms, kbps: r.kbps, bytes })
      log(`  测速 ${c.label}：可用（${r.ms}ms，${bytes}B）`)
      // 国内镜像可用且响应很快，直接用，不再多等
      if (c.url !== wheelSpec.officialIndex && r.ms < 2500) break
    } else {
      log(`  测速 ${c.label}：跳过（${r.error || (r.ok ? `索引内容过短(${bytes}B)` : '不可用')}）`)
    }
  }
  if (results.length > 0) {
    results.sort((a, b) => a.ms - b.ms)
    return { url: results[0].url, label: results[0].label, ms: results[0].ms, probed: true }
  }
  return { url: wheelSpec.officialIndex, label: `PyTorch 官方 (${wheelSpec.tag})`, probed: true }
}

/** 评估 5 个本地语音引擎在当前硬件上的适用度与推荐配置（纯函数）。 */
export function assessEngineSuitability(hw) {
  const platform = hw.platform || osPlatform()
  const arch = hw.arch || osArch()
  const ramGb = Number(hw.ramGb) || 0
  const freeDiskGb = Number(hw.freeDiskGb) || 0
  const gpus = Array.isArray(hw.gpus) ? hw.gpus : []
  const maxVramGb = gpus.reduce((m, g) => Math.max(m, Number(g.vramTotalGb) || 0), 0)
  const hasNvidia = gpus.length > 0 && !hw.torch?.driverTooOld
  const hasMps = platform === 'darwin' && arch === 'arm64'
  const cudaOk12 = hasNvidia && (!hw.driverCuda || cudaGe(hw.driverCuda, 12, 1))
  const diskLow = freeDiskGb > 0 && freeDiskGb < 10

  const engines = {}

  // 1. qwen3-local (插件内置 Qwen3-TTS)
  if (hasNvidia && maxVramGb >= 8) {
    engines['qwen3-local'] = {
      level: 'recommended', badge: '强烈推荐',
      reason: `有 ${maxVramGb} GB 显存，可直接流畅运行 0.6B / 1.7B 及音色克隆`,
      recommendedModel: 'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice',
      recommendedDevice: 'cuda',
      minDiskGb: 8,
    }
  } else if (hasNvidia && maxVramGb >= 4) {
    engines['qwen3-local'] = {
      level: 'recommended', badge: '推荐 0.6B',
      reason: `有 ${maxVramGb} GB 显存，推荐 0.6B 模型（约占 2.5 GB 显存，速度快）`,
      recommendedModel: 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice',
      recommendedDevice: 'cuda',
      minDiskGb: 6,
    }
  } else if (hasMps && ramGb >= 12) {
    engines['qwen3-local'] = {
      level: 'recommended', badge: '推荐 MPS',
      reason: `Apple Silicon ${ramGb} GB 统一内存，MPS 加速运行流畅`,
      recommendedModel: ramGb >= 20 ? 'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice' : 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice',
      recommendedDevice: 'mps',
      minDiskGb: 6,
    }
  } else if (ramGb >= 8) {
    engines['qwen3-local'] = {
      level: 'usable', badge: 'CPU 可用（较慢）',
      reason: `当前无独显，0.6B 模型可在 ${ramGb} GB 内存下纯 CPU 运行（约 8–20 秒/句）；日常更建议用云端 DeepSeek 语音`,
      recommendedModel: 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice',
      recommendedDevice: 'cpu',
      minDiskGb: 5,
    }
  } else {
    engines['qwen3-local'] = {
      level: 'warning', badge: '内存偏紧',
      reason: `本机内存仅 ${ramGb} GB 且无独显，本地大模型容易内存不足，强烈建议使用云端 DeepSeek 语音`,
      recommendedModel: 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice',
      recommendedDevice: 'cpu',
      minDiskGb: 5,
    }
  }

  // 2. qwen3-vllm (vLLM-Omni)
  if (platform !== 'linux') {
    engines['qwen3-vllm'] = {
      level: 'unsupported', badge: '仅 Linux + N卡',
      reason: platform === 'win32'
        ? 'vLLM-Omni 官方仅支持 Linux + NVIDIA CUDA；Windows 请改用上面的「内置 Qwen3-TTS」或在 WSL2 中运行并填入局域网地址'
        : 'vLLM-Omni 官方仅支持 Linux + NVIDIA CUDA；macOS 请使用「内置 Qwen3-TTS (MPS)」',
      recommendedModel: 'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice',
      recommendedDevice: 'cuda',
      minDiskGb: 12,
    }
  } else if (!hasNvidia) {
    engines['qwen3-vllm'] = {
      level: 'unsupported', badge: '需 NVIDIA 显卡',
      reason: 'vLLM-Omni 需要 Linux + NVIDIA 显卡（CUDA 12.1+）；当前未检测到可用 N 卡',
      recommendedModel: 'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice',
      recommendedDevice: 'cuda',
      minDiskGb: 12,
    }
  } else if (!cudaOk12) {
    engines['qwen3-vllm'] = {
      level: 'warning', badge: '需升级驱动',
      reason: `vLLM-Omni 需要 CUDA 12.1+ 驱动（当前 ${hw.driverCuda?.raw || '未知'}），请先升级 NVIDIA 驱动`,
      recommendedModel: 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice',
      recommendedDevice: 'cuda',
      minDiskGb: 12,
    }
  } else if (maxVramGb >= 12) {
    engines['qwen3-vllm'] = {
      level: 'recommended', badge: '高性能推荐',
      reason: `Linux + ${maxVramGb} GB 显存，vLLM-Omni 推理吞吐最高，支持 1.7B 全系列`,
      recommendedModel: 'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice',
      recommendedDevice: 'cuda',
      minDiskGb: 12,
    }
  } else if (maxVramGb >= 6) {
    engines['qwen3-vllm'] = {
      level: 'usable', badge: '可用 0.6B',
      reason: `${maxVramGb} GB 显存建议跑 0.6B 模型（将自动限制显存占用避免爆显存）`,
      recommendedModel: 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice',
      recommendedDevice: 'cuda',
      minDiskGb: 10,
    }
  } else {
    engines['qwen3-vllm'] = {
      level: 'warning', badge: '显存不足',
      reason: `vLLM-Omni 至少建议 6 GB 显存（当前 ${maxVramGb} GB），请改用「内置 Qwen3-TTS」`,
      recommendedModel: 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice',
      recommendedDevice: 'cuda',
      minDiskGb: 10,
    }
  }

  // 3. cosyvoice (FunAudioLLM/CosyVoice)
  if (hasNvidia && maxVramGb >= 6) {
    engines.cosyvoice = {
      level: 'recommended', badge: '推荐',
      reason: `有 ${maxVramGb} GB 显存，CosyVoice2-0.5B 零样本克隆和方言/情感表现非常自然`,
      recommendedModel: 'iic/CosyVoice2-0.5B',
      recommendedDevice: 'cuda',
      minDiskGb: 8,
    }
  } else if (hasNvidia && maxVramGb >= 4) {
    engines.cosyvoice = {
      level: 'usable', badge: '推荐 300M',
      reason: `${maxVramGb} GB 显存建议选 CosyVoice-300M-SFT（内置中文女/男等音色，显存占用小）`,
      recommendedModel: 'iic/CosyVoice-300M-SFT',
      recommendedDevice: 'cuda',
      minDiskGb: 6,
    }
  } else if (ramGb >= 8) {
    engines.cosyvoice = {
      level: 'usable', badge: 'CPU 可用（较慢）',
      reason: `无独显时可使用 CPU 模式跑 CosyVoice-300M-SFT（较慢）；需要 git 和 ffmpeg`,
      recommendedModel: 'iic/CosyVoice-300M-SFT',
      recommendedDevice: 'cpu',
      minDiskGb: 6,
    }
  } else {
    engines.cosyvoice = {
      level: 'warning', badge: '内存偏紧',
      reason: `仅 ${ramGb} GB 内存，CosyVoice 加载模型可能卡顿或内存溢出`,
      recommendedModel: 'iic/CosyVoice-300M-SFT',
      recommendedDevice: 'cpu',
      minDiskGb: 6,
    }
  }

  // 4. fish-speech (FishAudio / OpenAudio-S1-Mini)
  if (hasNvidia && maxVramGb >= 6) {
    engines['fish-speech'] = {
      level: 'recommended', badge: '推荐',
      reason: `有 ${maxVramGb} GB 显存，Fish-Speech / OpenAudio 表现力强，支持零样本克隆`,
      recommendedModel: 'fishaudio/fish-speech-1.5',
      recommendedDevice: 'cuda',
      minDiskGb: 8,
    }
  } else if (hasMps && ramGb >= 16) {
    engines['fish-speech'] = {
      level: 'usable', badge: 'MPS 可用',
      reason: `Apple Silicon ${ramGb} GB 内存支持 MPS 推理`,
      recommendedModel: 'fishaudio/fish-speech-1.5',
      recommendedDevice: 'mps',
      minDiskGb: 8,
    }
  } else if (ramGb >= 12) {
    engines['fish-speech'] = {
      level: 'usable', badge: 'CPU 可用（慢）',
      reason: `纯 CPU 推理较慢，建议优先使用 NVIDIA 显卡`,
      recommendedModel: 'fishaudio/fish-speech-1.5',
      recommendedDevice: 'cpu',
      minDiskGb: 8,
    }
  } else {
    engines['fish-speech'] = {
      level: 'warning', badge: '显存/内存不足',
      reason: `Fish-Speech 建议 6 GB+ 显存或 12 GB+ 内存（当前无独显且内存 ${ramGb} GB），容易爆内存`,
      recommendedModel: 'fishaudio/fish-speech-1.5',
      recommendedDevice: 'cpu',
      minDiskGb: 8,
    }
  }

  // 5. gpt-sovits (RVC-Boss/GPT-SoVITS)
  if (platform === 'darwin' && !hasNvidia) {
    engines['gpt-sovits'] = {
      level: 'usable', badge: 'Mac CPU/MPS（实验性）',
      reason: 'GPT-SoVITS 主要针对 Windows / Linux + NVIDIA 优化，macOS 仅建议尝鲜',
      recommendedModel: 'v2',
      recommendedDevice: hasMps ? 'mps' : 'cpu',
      minDiskGb: 10,
    }
  } else if (hasNvidia && maxVramGb >= 6) {
    engines['gpt-sovits'] = {
      level: 'recommended', badge: '推荐（角色克隆强）',
      reason: `有 ${maxVramGb} GB 显存，GPT-SoVITS v2 非常适合二次元/角色声音克隆`,
      recommendedModel: 'v2',
      recommendedDevice: 'cuda',
      minDiskGb: 10,
    }
  } else if (hasNvidia && maxVramGb >= 4) {
    engines['gpt-sovits'] = {
      level: 'usable', badge: '可用（半精度）',
      reason: `${maxVramGb} GB 显存开启 fp16 半精度可运行 GPT-SoVITS`,
      recommendedModel: 'v2',
      recommendedDevice: 'cuda',
      minDiskGb: 10,
    }
  } else if (ramGb >= 12) {
    engines['gpt-sovits'] = {
      level: 'usable', badge: 'CPU 可用（较慢）',
      reason: '纯 CPU 模式会关闭 fp16，生成一句需要数秒到十余秒',
      recommendedModel: 'v2',
      recommendedDevice: 'cpu',
      minDiskGb: 10,
    }
  } else {
    engines['gpt-sovits'] = {
      level: 'warning', badge: '内存偏紧',
      reason: `无独显且内存仅 ${ramGb} GB，运行 GPT-SoVITS 容易内存不足，建议先用云端 DeepSeek 语音或 0.6B 本地 Qwen3-TTS`,
      recommendedModel: 'v2',
      recommendedDevice: 'cpu',
      minDiskGb: 10,
    }
  }

  // 总体推荐方案
  let bestChoice = {
    provider: 'deepseek',
    title: '推荐先用 DeepSeek 官方云端语音（零配置、不占本机内存）',
    reason: '当前机器无独立显卡，且内存偏小；DeepSeek 官方语音直接共用 DSH Key，秒出声且不卡虚拟机。想离线试玩可点下方「内置 Qwen3-TTS (0.6B CPU)」。',
  }
  if (hasNvidia && maxVramGb >= 12 && platform === 'linux') {
    bestChoice = {
      provider: 'qwen3-local',
      title: `推荐本地 Qwen3-TTS 1.7B（CUDA ${hw.torch?.tag?.toUpperCase() || ''}）或 vLLM-Omni`,
      reason: `检测到 ${gpus[0].name}（${maxVramGb} GB 显存），本地所有 5 款语音引擎均可流畅运行。一键安装「内置 Qwen3-TTS」最省心，追求高并发可选 vLLM-Omni。`,
    }
  } else if (hasNvidia && maxVramGb >= 6) {
    bestChoice = {
      provider: 'qwen3-local',
      title: `推荐本地 Qwen3-TTS / CosyVoice / Fish-Speech / GPT-SoVITS（CUDA ${hw.torch?.tag?.toUpperCase() || ''}）`,
      reason: `检测到 ${gpus[0].name}（${maxVramGb} GB 显存），直接点下方任意本地引擎的「一键安装环境」，插件会自动匹配 PyTorch ${hw.torch?.tag || 'CUDA'} 轮子与国内镜像。`,
    }
  } else if (hasNvidia && maxVramGb >= 4) {
    bestChoice = {
      provider: 'qwen3-local',
      title: `推荐本地 Qwen3-TTS 0.6B（CUDA ${hw.torch?.tag?.toUpperCase() || ''}）`,
      reason: `检测到 ${gpus[0].name}（${maxVramGb} GB 显存），0.6B 模型显存充裕且合成很快。`,
    }
  } else if (hasMps && ramGb >= 12) {
    bestChoice = {
      provider: 'qwen3-local',
      title: '推荐本地 Qwen3-TTS（Apple Silicon MPS 加速）',
      reason: `苹果芯片 ${ramGb} GB 统一内存原生支持 MPS GPU 加速，无需配置 CUDA。`,
    }
  }

  const warnings = []
  if (diskLow) {
    warnings.push(`当前数据盘剩余空间仅 ${freeDiskGb} GB，装 PyTorch + 语音模型通常需要 6–15 GB，建议先清理磁盘。`)
  }
  if (hw.torch?.driverTooOld) warnings.push(hw.torch.advice)
  else if (hw.torch?.driverUpgradeRecommended) warnings.push(hw.torch.advice)
  if (!hasNvidia && !hasMps && ramGb <= 11) {
    warnings.push(`当前系统内存 ${ramGb} GB 且无 NVIDIA 显卡：请勿同时启动多个本地模型，否则容易触发内存不足（OOM）。`)
  }

  return { engines, bestChoice, warnings }
}

/** 构造可操作的前置缺项清单（驱动 / VC++ / git / uv / ffmpeg / sox）。 */
export function buildFixChecklist(hw) {
  const items = []
  const plat = hw.platform || osPlatform()
  if (hw.torch?.driverTooOld || hw.torch?.driverUpgradeRecommended) {
    items.push({
      id: 'nvidia-driver',
      severity: hw.torch.driverTooOld ? 'error' : 'warn',
      title: '升级 NVIDIA 显卡驱动',
      detail: hw.torch.advice,
      url: 'https://www.nvidia.cn/drivers/lookup/',
      command: plat === 'linux' ? 'sudo ubuntu-drivers autoinstall' : '',
    })
  }
  if (plat === 'win32' && hw.tools?.vcRedist === false) {
    items.push({
      id: 'vcredist',
      severity: 'error',
      title: '缺少 Visual C++ 运行库（Windows 跑 PyTorch 必需）',
      detail: '未找到 vcruntime140.dll，PyTorch 导入会报 WinError 126。',
      url: 'https://aka.ms/vs/17/release/vc_redist.x64.exe',
      command: 'winget install --id Microsoft.VCRedist.2015+.x64 -e',
    })
  }
  if (!hw.tools?.uv) {
    items.push({
      id: 'uv',
      severity: 'warn',
      title: '未检测到 uv（插件会自动下载，或可先在「环境」页一键安装）',
      detail: 'uv 用于为每个本地语音引擎创建独立 Python 虚拟环境，互不污染。',
      command: plat === 'win32'
        ? 'powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"'
        : 'curl -LsSf https://astral.sh/uv/install.sh | sh',
    })
  }
  if (!hw.tools?.git) {
    items.push({
      id: 'git',
      severity: 'warn',
      title: '未检测到 Git（安装 CosyVoice / GPT-SoVITS / Fish-Speech 源码时需要）',
      detail: '内置 Qwen3-TTS 不需要 Git；装其它三款引擎时需要 Git。',
      command: plat === 'win32' ? 'winget install --id Git.Git -e' : plat === 'darwin' ? 'xcode-select --install' : 'sudo apt install -y git',
    })
  }
  if (!hw.tools?.ffmpeg) {
    items.push({
      id: 'ffmpeg',
      severity: 'warn',
      title: '未检测到 ffmpeg（音频转码、音色克隆归一化必需）',
      detail: '可在「环境」页点「一键安装全部依赖」自动补齐。',
      command: plat === 'win32' ? 'winget install Gyan.FFmpeg' : plat === 'darwin' ? 'brew install ffmpeg' : 'sudo apt install -y ffmpeg',
    })
  }
  if (plat === 'linux' && !hw.tools?.sox) {
    items.push({
      id: 'sox',
      severity: 'info',
      title: '建议安装 SoX（CosyVoice / Qwen3 音频处理常用）',
      detail: '缺了一般不影响基础合成，但装 CosyVoice 时建议装上。',
      command: 'sudo apt install -y sox libsox-dev',
    })
  }
  return items
}

function findExeInPath(names) {
  const dirs = String(process.env.PATH || process.env.Path || '').split(delimiter).filter(Boolean)
  for (const name of names) {
    for (const dir of dirs) {
      const full = join(dir, name)
      try { if (existsSync(full)) return full } catch { /* ignore */ }
    }
  }
  return ''
}

function findSystemCudaDirs(plat) {
  const dirs = []
  const envPath = String(process.env.CUDA_PATH || process.env.CUDA_HOME || '').trim()
  if (envPath && existsSync(envPath)) dirs.push(envPath)
  if (plat === 'linux') {
    if (existsSync('/usr/local/cuda')) dirs.push('/usr/local/cuda')
    try {
      for (const e of readdirSync('/usr/local')) {
        if (/^cuda-\d/.test(e)) dirs.push('/usr/local/' + e)
      }
    } catch { /* ignore */ }
  } else if (plat === 'win32') {
    const base = join(process.env.ProgramFiles || 'C:\\Program Files', 'NVIDIA GPU Computing Toolkit', 'CUDA')
    try {
      for (const e of readdirSync(base)) dirs.push(join(base, e))
    } catch { /* ignore */ }
  }
  return [...new Set(dirs)]
}

function freeDiskGbOf(dir) {
  try {
    const target = existsSync(dir) ? dir : homedir()
    const st = statfsSync(target)
    const bytes = Number(st.bavail) * Number(st.bsize)
    return Math.round((bytes / (1024 ** 3)) * 10) / 10
  } catch {
    return 0
  }
}

/** 异步体检本机 GPU / CUDA / 内存 / 磁盘 / 基础工具链（带 60s 缓存）。 */
export async function probeHardware({ home, runProcess, force = false } = {}) {
  const baseHome = home || String(process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh')
  const now = Date.now()
  if (!force && cached.data && cached.home === baseHome && now - cached.at < CACHE_TTL_MS) {
    return cached.data
  }
  const plat = osPlatform()
  const arch = osArch()
  const ramGb = Math.round((totalmem() / (1024 ** 3)) * 10) / 10
  const freeRamGb = Math.round((freemem() / (1024 ** 3)) * 10) / 10
  const freeDiskGb = freeDiskGbOf(baseHome)
  const cpuCores = Array.isArray(cpus()) ? cpus().length : 0

  // 顺序探测（低并发，避免在低内存虚拟机瞬间拉起太多子进程）
  let gpus = []
  let driverCuda = null
  let nvidiaSmiOk = false
  if (typeof runProcess === 'function' && plat !== 'darwin') {
    const smiCmd = plat === 'win32'
      ? (existsSync('C:\\Windows\\System32\\nvidia-smi.exe') ? 'C:\\Windows\\System32\\nvidia-smi.exe' : 'nvidia-smi')
      : 'nvidia-smi'
    const q = await runProcess(smiCmd, ['--query-gpu=name,memory.total,memory.free,driver_version', '--format=csv,noheader,nounits'], { timeout: 6000 })
    if (q.status === 0 && String(q.stdout || '').trim()) {
      nvidiaSmiOk = true
      gpus = parseNvidiaGpus(q.stdout)
      const head = await runProcess(smiCmd, [], { timeout: 6000 })
      if (head.status === 0) driverCuda = parseDriverCudaVersion(head.stdout)
    }
  }

  let nvccVersion = null
  const cudaDirs = findSystemCudaDirs(plat)
  if (typeof runProcess === 'function' && plat !== 'darwin') {
    const nvccCmd = findExeInPath([plat === 'win32' ? 'nvcc.exe' : 'nvcc'])
      || (cudaDirs[0] ? join(cudaDirs[0], 'bin', plat === 'win32' ? 'nvcc.exe' : 'nvcc') : '')
    if (nvccCmd && existsSync(nvccCmd)) {
      const r = await runProcess(nvccCmd, ['--version'], { timeout: 5000 })
      if (r.status === 0) nvccVersion = parseNvccVersion(r.stdout)
    }
  }

  const win = plat === 'win32'
  const uvCandidates = [
    join(baseHome, 'companion', 'bin', win ? 'uv.exe' : 'uv'),
    join(homedir(), '.local', 'bin', win ? 'uv.exe' : 'uv'),
  ]
  const uvBin = uvCandidates.find((p) => existsSync(p)) || findExeInPath(win ? ['uv.exe', 'uv'] : ['uv'])
  const gitBin = findExeInPath(win ? ['git.exe', 'git'] : ['git'])
  const soxBin = findExeInPath(win ? ['sox.exe', 'sox'] : ['sox'])
  const ffmpegBin = findFfmpeg(baseHome)
  const vcRedist = win
    ? existsSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'vcruntime140.dll'))
    : true

  const torch = selectTorchWheel({ platform: plat, arch, gpus, driverCuda, desiredDevice: 'auto' })
  const hw = {
    checkedAt: new Date().toISOString(),
    platform: plat,
    arch,
    cpuCores,
    ramGb,
    freeRamGb,
    freeDiskGb,
    nvidiaSmiOk,
    gpus,
    driverCuda,
    nvccVersion,
    cudaToolkitDirs: cudaDirs,
    mpsAvailable: plat === 'darwin' && arch === 'arm64',
    tools: {
      uv: uvBin || '',
      git: gitBin || '',
      ffmpeg: ffmpegBin || '',
      sox: soxBin || '',
      vcRedist,
    },
    torch,
  }
  const assessment = assessEngineSuitability(hw)
  const fixChecklist = buildFixChecklist(hw)
  const result = { ...hw, ...assessment, fixChecklist }
  cached = { at: now, home: baseHome, data: result }
  return result
}

export function clearHardwareCache() {
  cached = { at: 0, home: '', data: null }
}
