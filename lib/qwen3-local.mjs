/**
 * qwen3-local.mjs —— Qwen3-TTS 模型目录与内置音色常量。
 * （环境安装与进程托管已统一迁至 tts-engines.mjs 的 createLocalTtsHub）
 */

export const QWEN3_MODELS = [
  { id: 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice', name: '0.6B CustomVoice（9 个内置音色，最省资源）', task: 'custom_voice', size: '约 1.5 GB' },
  { id: 'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice', name: '1.7B CustomVoice（内置音色 + 语气指令）', task: 'custom_voice', size: '约 4 GB' },
  { id: 'Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign', name: '1.7B VoiceDesign（用一句话描述音色）', task: 'voice_design', size: '约 4 GB' },
  { id: 'Qwen/Qwen3-TTS-12Hz-0.6B-Base', name: '0.6B Base（参考音频克隆）', task: 'base', size: '约 1.5 GB' },
  { id: 'Qwen/Qwen3-TTS-12Hz-1.7B-Base', name: '1.7B Base（参考音频克隆）', task: 'base', size: '约 4 GB' },
]

export const QWEN3_SPEAKERS = ['Vivian', 'Serena', 'Uncle_Fu', 'Dylan', 'Eric', 'Ryan', 'Aiden', 'Ono_Anna', 'Sohee']
