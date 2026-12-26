#!/usr/bin/env node
/**
 * tts-mcp-server.mjs —— 标准 MCP 服务端（同时支持宿主内 HTTP /api/companion/mcp 与独立 stdio 启动）。
 *
 * 暴露 5 个工具，方便 DSH Agent、外部 MCP 客户端或用户本地 CUDA 训练的语音模型工作流接入：
 *   1. tts_hardware_cuda         —— 探测本机 GPU / 显存 / 驱动 CUDA / PyTorch 匹配轮子
 *   2. tts_list_models           —— 列出托管本地引擎、用户自定义 CUDA 训练权重、已上传克隆音色
 *   3. tts_register_custom_model —— 注册用户电脑上本地 CUDA 训练/微调的语音模型（checkpoint/权重/服务）
 *   4. tts_engine_control        —— 启动 / 停止 / 查看本机托管语音引擎状态
 *   5. tts_synthesize            —— 调用当前或指定的本地语音模型合成语音（返回 WAV 文件路径，可选 base64）
 */
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'

const PROTOCOL_VERSION = '2024-11-05'
const PLUGIN_VERSION = (() => {
  try { return String(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0.6.1') } catch { return '0.6.1' }
})()
const SERVER_INFO = { name: 'dsh-companion-local-tts', version: PLUGIN_VERSION }
const ID_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/
const VOICE_ID_RE = /^[a-z0-9]{8,24}$/
const MANAGED_ENGINES = new Set(['qwen3-local', 'qwen3-vllm', 'cosyvoice', 'fish-speech', 'gpt-sovits'])
const ENGINE_ACTIONS = new Set(['status', 'start', 'stop'])
const ENGINE_DEVICES = new Set(['auto', 'cuda', 'mps', 'cpu'])

function dshHome() {
  const fromEnv = String(process.env.DSH_HOME || '').trim()
  return fromEnv || join(homedir(), '.dsh')
}

export function mcpTokenFile(home = dshHome()) {
  return join(home, 'agents', 'companion-mcp-token')
}

/** 读取本机 MCP 鉴权 Token（环境变量 DSH_COMPANION_TOKEN 优先，其次 0o600 落盘文件）。 */
export function readMcpToken(home = dshHome()) {
  const fromEnv = String(process.env.DSH_COMPANION_TOKEN || '').trim()
  if (fromEnv) return fromEnv
  try {
    return String(readFileSync(mcpTokenFile(home), 'utf8')).trim()
  } catch {
    return ''
  }
}

/** 确保本机 MCP 鉴权 Token 存在（权限 0o600），供 DSH 0.3 HTTP /api/companion/mcp 与 stdio 代理共用。 */
export function ensureMcpToken(home = dshHome()) {
  const existing = readMcpToken(home)
  if (existing) return existing
  const token = randomBytes(32).toString('hex')
  const file = mcpTokenFile(home)
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, token + '\n', { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(file, 0o600) } catch { /* Windows 忽略 */ }
  } catch { /* 写盘失败时仍返回内存态 token */ }
  return token
}

export function customModelsFile(home = dshHome()) {
  return join(home, 'agents', 'custom-tts-models.json')
}

export function listCustomModels(home = dshHome()) {
  try {
    const raw = JSON.parse(readFileSync(customModelsFile(home), 'utf8'))
    return Array.isArray(raw && raw.models) ? raw.models : []
  } catch {
    return []
  }
}

export function saveCustomModels(models, home = dshHome()) {
  const file = customModelsFile(home)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), models }, null, 2), { encoding: 'utf8', mode: 0o600 })
}

/** 注册或更新一个用户本地 CUDA 训练好的语音模型/权重目录。 */
export function registerCustomModel(input, home = dshHome()) {
  const id = String((input && input.id) || '').trim().toLowerCase()
  if (!ID_RE.test(id)) throw new Error('模型 id 须为 2–48 位小写字母、数字、横线或下划线')
  const name = String((input && input.name) || id).trim().slice(0, 80)
  const engine = String((input && input.engine) || 'gpt-sovits').trim()
  const allowedEngines = ['qwen3-local', 'qwen3-vllm', 'cosyvoice', 'fish-speech', 'gpt-sovits', 'custom-http', 'mcp-local']
  if (!allowedEngines.includes(engine)) throw new Error('engine 必须是：' + allowedEngines.join(' / '))
  const cleanStr = (v, max = 500) => {
    const s = String(v || '').trim().slice(0, max)
    if (/[\r\n\0]/.test(s)) throw new Error('字段包含非法控制字符')
    return s
  }
  const checkpointDir = cleanStr(input && input.checkpointDir)
  const gptWeights = cleanStr(input && input.gptWeights)
  const sovitsWeights = cleanStr(input && input.sovitsWeights)
  const baseUrl = cleanStr(input && input.baseUrl)
  const refAudio = cleanStr(input && input.refAudio)
  const refText = cleanStr(input && input.refText, 1000)
  const notes = cleanStr(input && input.notes, 400)
  if (baseUrl && !/^https?:\/\//i.test(baseUrl)) throw new Error('baseUrl 必须以 http:// 或 https:// 开头')
  for (const p of [checkpointDir, gptWeights, sovitsWeights, refAudio]) {
    if (p && !isAbsolute(p)) throw new Error('本机权重或音频路径必须是绝对路径：' + p)
  }
  const record = {
    id,
    name,
    engine,
    checkpointDir,
    gptWeights,
    sovitsWeights,
    baseUrl,
    refAudio,
    refText,
    notes,
    updatedAt: new Date().toISOString(),
  }
  const all = listCustomModels(home).filter((m) => m && m.id !== id)
  all.unshift(record)
  saveCustomModels(all, home)
  return record
}

export function removeCustomModel(id, home = dshHome()) {
  const key = String(id || '').trim().toLowerCase()
  const prev = listCustomModels(home)
  const next = prev.filter((m) => m && m.id !== key)
  if (next.length === prev.length) return false
  saveCustomModels(next, home)
  return true
}

export function listLocalVoicesFromDisk(home = dshHome()) {
  const root = join(home, 'tts-qwen3', 'voices')
  let ids = []
  try { ids = readdirSync(root) } catch { return [] }
  const out = []
  for (const id of ids) {
    if (!VOICE_ID_RE.test(id)) continue
    try {
      const meta = JSON.parse(readFileSync(join(root, id, 'meta.json'), 'utf8'))
      if (existsSync(join(root, id, 'ref.wav'))) out.push({ ...meta, id })
    } catch { /* skip broken entry */ }
  }
  return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
}

function extFromAudioFormat(format, contentType) {
  const f = String(format || '').toLowerCase()
  if (['wav', 'mp3', 'flac', 'ogg', 'silk'].includes(f)) return f
  const ct = String(contentType || '').toLowerCase()
  if (ct.includes('mpeg') || ct.includes('mp3')) return 'mp3'
  if (ct.includes('flac')) return 'flac'
  if (ct.includes('ogg')) return 'ogg'
  if (ct.includes('silk')) return 'silk'
  return 'wav'
}

export const MCP_TOOLS = [
  {
    name: 'tts_hardware_cuda',
    description: '探测本机 NVIDIA 显卡、显存、驱动支持的 CUDA 版本、内存、磁盘与推荐的 PyTorch CUDA 轮子。',
    inputSchema: {
      type: 'object',
      properties: {
        refresh: { type: 'boolean', description: '是否跳过缓存强制重新探测（默认 false）' },
      },
    },
  },
  {
    name: 'tts_list_models',
    description: '列出插件托管的 5 个本地语音引擎状态、用户通过本地 CUDA 训练注册的自定义权重模型，以及已上传的克隆样本音色。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'tts_register_custom_model',
    description: '将用户电脑上本地 CUDA 训练/微调好的语音模型权重（如 GPT-SoVITS 的 .ckpt/.pth、Qwen3-TTS/CosyVoice/Fish-Speech 微调目录或本地服务）注册到本插件中方便直接切换和调用。',
    inputSchema: {
      type: 'object',
      required: ['id', 'engine'],
      properties: {
        id: { type: 'string', description: '模型唯一标识（2–48 位小写字母/数字/-/_，如 my-nahida-v2）' },
        name: { type: 'string', description: '显示名称（如 纳西妲本地微调版）' },
        engine: { type: 'string', enum: ['qwen3-local', 'qwen3-vllm', 'cosyvoice', 'fish-speech', 'gpt-sovits', 'custom-http', 'mcp-local'], description: '底层推理引擎类型' },
        checkpointDir: { type: 'string', description: '本地微调模型权重目录的绝对路径（可选）' },
        gptWeights: { type: 'string', description: 'GPT-SoVITS 自定义 GPT (.ckpt) 权重绝对路径（可选）' },
        sovitsWeights: { type: 'string', description: 'GPT-SoVITS 自定义 SoVITS (.pth) 权重绝对路径（可选）' },
        baseUrl: { type: 'string', description: '若模型已有独立 HTTP/MCP 服务，填其地址（可选）' },
        refAudio: { type: 'string', description: '默认参考音频 WAV 绝对路径（可选）' },
        refText: { type: 'string', description: '默认参考音频对应的原文（可选）' },
        notes: { type: 'string', description: '备注说明（可选）' },
      },
    },
  },
  {
    name: 'tts_engine_control',
    description: '控制本机托管的本地语音引擎（查看状态 / 启动 / 停止），支持指定已注册的自定义模型或权重目录。',
    inputSchema: {
      type: 'object',
      required: ['engine', 'action'],
      properties: {
        engine: { type: 'string', enum: ['qwen3-local', 'qwen3-vllm', 'cosyvoice', 'fish-speech', 'gpt-sovits'] },
        action: { type: 'string', enum: ['status', 'start', 'stop'] },
        model: { type: 'string', description: '启动时使用的模型名、本地微调目录或自定义模型 id（可选）' },
        device: { type: 'string', enum: ['auto', 'cuda', 'mps', 'cpu'] },
        port: { type: 'number', description: '监听端口（1024–65535，可选）' },
      },
    },
  },
  {
    name: 'tts_synthesize',
    description: '调用当前已配置的语音引擎（或指定自定义模型/音色）把文字合成为音频，落盘并返回文件路径（可选附带 base64）。',
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string', description: '要合成的中文或外语文本（建议 ≤2000 字）' },
        voiceId: { type: 'string', description: '已上传的克隆样本 ID（可选；优先走样本克隆）' },
        instructions: { type: 'string', description: '写提示词合成的声音风格描述（可选；提示词合成每次效果可能有差异，推荐用样本克隆）' },
        customModelId: { type: 'string', description: '已注册的本地自定义 CUDA 模型 id（可选）' },
        includeBase64: { type: 'boolean', description: '是否在响应中附带 audio 内容块 base64（默认 false，省上下文）' },
      },
    },
  },
]

function jsonRpcOk(id, result) {
  return { jsonrpc: '2.0', id, result }
}
function jsonRpcErr(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message: String(message || 'error') } }
}

/**
 * 标准 MCP JSON-RPC 2.0 处理器。
 * @param {object} req  JSON-RPC 请求对象
 * @param {object} deps { home, getHardware, getEngines, engineControl, listVoices, synthesizeAudio }
 */
export async function handleMcpJsonRpc(req, deps) {
  if (!req || typeof req !== 'object' || req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
    return jsonRpcErr(req && req.id, -32600, 'Invalid JSON-RPC 2.0 request')
  }
  const { id, method, params = {} } = req
  // Notifications (no id) return null -> HTTP 202 / no stdout reply
  if (method === 'notifications/initialized' || (id === undefined && method.startsWith('notifications/'))) {
    return null
  }
  if (method === 'initialize') {
    return jsonRpcOk(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
    })
  }
  if (method === 'ping') {
    return jsonRpcOk(id, {})
  }
  if (method === 'tools/list') {
    return jsonRpcOk(id, { tools: MCP_TOOLS })
  }
  if (method === 'tools/call') {
    const toolName = String((params && params.name) || '')
    const args = (params && params.arguments && typeof params.arguments === 'object') ? params.arguments : {}
    const home = (deps && deps.home) || dshHome()
    try {
      if (toolName === 'tts_hardware_cuda') {
        const hw = await deps.getHardware(args.refresh === true)
        return jsonRpcOk(id, { content: [{ type: 'text', text: JSON.stringify(hw, null, 2) }] })
      }
      if (toolName === 'tts_list_models') {
        const engines = await deps.getEngines()
        const customModels = listCustomModels(home)
        const voices = deps.listVoices ? await deps.listVoices() : []
        return jsonRpcOk(id, {
          content: [{
            type: 'text',
            text: JSON.stringify({ customModels, voices, engines }, null, 2),
          }],
        })
      }
      if (toolName === 'tts_register_custom_model') {
        const saved = registerCustomModel(args, home)
        return jsonRpcOk(id, {
          content: [{ type: 'text', text: JSON.stringify({ ok: true, model: saved, file: customModelsFile(home) }, null, 2) }],
        })
      }
      if (toolName === 'tts_engine_control') {
        const engine = String(args.engine || '').trim()
        const action = String(args.action || 'status').trim()
        if (!MANAGED_ENGINES.has(engine)) {
          throw new Error('不支持的本地语音引擎：' + (engine || '（空）') + '；可选：' + [...MANAGED_ENGINES].join(' / '))
        }
        if (!ENGINE_ACTIONS.has(action)) {
          throw new Error('不支持的操作 action：' + action + '；可选：status / start / stop')
        }
        const device = args.device !== undefined && args.device !== '' ? String(args.device).trim() : undefined
        if (device !== undefined && !ENGINE_DEVICES.has(device)) {
          throw new Error('不支持的 device：' + device + '；可选：auto / cuda / mps / cpu')
        }
        let port
        if (args.port !== undefined && args.port !== null && args.port !== '') {
          const p = Number(args.port)
          if (!Number.isInteger(p) || p < 1024 || p > 65535) throw new Error('port 必须是 1024–65535 的整数')
          port = p
        }
        let model = String(args.model || '').trim()
        let gptWeights = ''
        let sovitsWeights = ''
        if (model) {
          const custom = listCustomModels(home).find((m) => m.id === model)
          if (custom) {
            if (custom.checkpointDir) model = custom.checkpointDir
            if (custom.gptWeights) gptWeights = custom.gptWeights
            if (custom.sovitsWeights) sovitsWeights = custom.sovitsWeights
          }
        }
        for (const [label, p] of [['gptWeights', gptWeights], ['sovitsWeights', sovitsWeights]]) {
          if (p && (/[\r\n\0]/.test(p) || !isAbsolute(p))) {
            throw new Error(label + ' 必须是无控制字符的绝对路径：' + p.slice(0, 120))
          }
        }
        const out = await deps.engineControl({ engine, action, model, device, port, gptWeights, sovitsWeights })
        return jsonRpcOk(id, { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] })
      }
      if (toolName === 'tts_synthesize') {
        const text = String(args.text || '').trim()
        if (!text) throw new Error('text 不能为空')
        const out = await deps.synthesizeAudio({
          text,
          voiceId: String(args.voiceId || '').trim(),
          instructions: String(args.instructions || '').trim(),
          customModelId: String(args.customModelId || '').trim(),
        })
        const dir = join(home, 'agents', 'tts-mcp-out')
        mkdirSync(dir, { recursive: true })
        const ext = extFromAudioFormat(out.format, out.contentType)
        const filePath = join(dir, 'mcp-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8) + '.' + ext)
        writeFileSync(filePath, out.buffer)
        const content = [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            file_path: filePath,
            format: ext,
            provider: out.provider,
            model: out.model,
            voice: out.voice,
            seconds: out.seconds,
            bytes: out.buffer.byteLength,
          }, null, 2),
        }]
        if (args.includeBase64 === true) {
          content.push({ type: 'audio', data: out.buffer.toString('base64'), mimeType: out.contentType || 'audio/wav' })
        }
        return jsonRpcOk(id, { content })
      }
      return jsonRpcErr(id, -32601, 'Unknown tool: ' + toolName)
    } catch (error) {
      return jsonRpcOk(id, {
        isError: true,
        content: [{ type: 'text', text: String((error && error.message) || error) }],
      })
    }
  }
  return jsonRpcErr(id, -32601, 'Method not found: ' + method)
}

/** 生成给用户直接复制的 MCP 配置样例（支持 DSH / Cursor / Claude Desktop）。 */
export function buildMcpSetupSnippet({ origin = 'http://127.0.0.1:3080', token = '' } = {}) {
  const scriptPath = fileURLToPath(import.meta.url)
  const cleanOrigin = String(origin || 'http://127.0.0.1:3080').replace(/\/+$/, '')
  const nodeBin = process.execPath || 'node'
  const cleanToken = String(token || '').trim()
  const env = {
    DSH_COMPANION_URL: cleanOrigin,
    ...(cleanToken ? { DSH_COMPANION_TOKEN: cleanToken } : {}),
  }
  return {
    httpUrl: cleanOrigin + '/api/companion/mcp',
    ...(cleanToken ? { httpHeaders: { Authorization: 'Bearer ' + cleanToken } } : {}),
    tokenFile: mcpTokenFile(dshHome()),
    stdioCommand: nodeBin,
    stdioArgs: [scriptPath],
    mcpJson: JSON.stringify({
      mcpServers: {
        'dsh-local-tts': {
          command: nodeBin,
          args: [scriptPath],
          env,
        },
      },
    }, null, 2),
  }
}

/* ──────────────── 独立 stdio 运行模式（外部 MCP 客户端直接启动本脚本）──────────────── */

async function readJsonSafe(res) {
  const text = await res.text().catch(() => '')
  let data = null
  try { data = text ? JSON.parse(text) : null } catch { data = null }
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new Error(`DSH 鉴权失败（HTTP ${res.status}）：请确认 ${mcpTokenFile(dshHome())} 存在，或设置 DSH_COMPANION_TOKEN / DSH_COMPANION_COOKIE`)
    }
    const msg = (data && (data.error || data.message)) || text.replace(/\s+/g, ' ').slice(0, 300) || ('HTTP ' + res.status)
    throw new Error(msg)
  }
  return data || {}
}

async function runStdioServer() {
  const baseUrl = String(process.env.DSH_COMPANION_URL || 'http://127.0.0.1:' + (process.env.PORT || 3080)).replace(/\/+$/, '')
  const api = async (path, method = 'GET', body = null) => {
    const token = readMcpToken(dshHome())
    const cookie = String(process.env.DSH_COMPANION_COOKIE || '').trim()
    try {
      const res = await fetch(baseUrl + '/api/companion' + path, {
        method,
        headers: {
          'x-companion-client': '1',
          ...(token ? { authorization: 'Bearer ' + token } : {}),
          ...(cookie ? { cookie } : {}),
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(180_000),
      })
      return res
    } catch (error) {
      const msg = String((error && (error.cause?.code || error.code || error.message)) || error)
      throw new Error(`连不上正在运行的 DSH（${baseUrl}，${msg}），请确认 DSH 已启动且地址正确`)
    }
  }
  const deps = {
    home: dshHome(),
    async getHardware(refresh) {
      try {
        const r = await api('/tts/hardware' + (refresh ? '?refresh=1' : ''))
        if (r.ok) { const j = await r.json(); return j.hardware || j }
      } catch { /* fallback local probe */ }
      const { probeHardware } = await import('./cuda-env.mjs')
      const { spawn } = await import('node:child_process')
      const runProcess = (cmd, args) => new Promise((resolve) => {
        const c = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
        let stdout = ''
        c.stdout.on('data', (d) => { stdout += d })
        c.on('error', () => resolve({ status: null, stdout: '' }))
        c.on('close', (code) => resolve({ status: code, stdout }))
      })
      return await probeHardware({ home: dshHome(), runProcess, force: refresh })
    },
    async getEngines() {
      const r = await api('/tts/engines')
      const j = await readJsonSafe(r)
      return j.engines || {}
    },
    async engineControl({ engine, action, model, device, port, gptWeights, sovitsWeights }) {
      if (!MANAGED_ENGINES.has(engine)) throw new Error('不支持的本地语音引擎：' + engine)
      if (!ENGINE_ACTIONS.has(action)) throw new Error('不支持的操作 action：' + action)
      if (action === 'status') {
        const all = await deps.getEngines()
        return all[engine] || { error: '未知引擎' }
      }
      const r = await api('/tts/engines/' + (action === 'start' ? 'start' : 'stop'), 'POST', {
        engine, model, device, port,
        ...(gptWeights ? { gptWeights } : {}),
        ...(sovitsWeights ? { sovitsWeights } : {}),
      })
      return await readJsonSafe(r)
    },
    async listVoices() {
      try {
        const r = await api('/voices')
        if (r.ok) {
          const j = await r.json()
          if (Array.isArray(j && j.voices)) return j.voices
        }
      } catch { /* fallback to local disk */ }
      return listLocalVoicesFromDisk(dshHome())
    },
    async synthesizeAudio({ text, voiceId, instructions, customModelId }) {
      const r = await api('/tts', 'POST', { text, voiceId, instructions, customModelId })
      if (!r.ok) {
        if (r.status === 401 || r.status === 403) {
          throw new Error(`DSH 鉴权失败（HTTP ${r.status}）：请确认 ${mcpTokenFile(dshHome())} 存在，或设置 DSH_COMPANION_TOKEN / DSH_COMPANION_COOKIE`)
        }
        let msg = 'HTTP ' + r.status
        try { const j = await r.json(); if (j && j.error) msg = j.error } catch {}
        throw new Error(msg)
      }
      const buffer = Buffer.from(await r.arrayBuffer())
      const contentType = r.headers.get('content-type') || 'audio/wav'
      const format = extFromAudioFormat('', contentType)
      const seconds = Number(r.headers.get('x-companion-tts-seconds')) || null
      return { buffer, contentType, format, provider: 'companion', model: customModelId || 'active', voice: voiceId || '', seconds }
    },
  }
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of rl) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let req
    try { req = JSON.parse(trimmed) } catch {
      process.stdout.write(JSON.stringify(jsonRpcErr(null, -32700, 'Parse error')) + '\n')
      continue
    }
    const resp = await handleMcpJsonRpc(req, deps)
    if (resp !== null) process.stdout.write(JSON.stringify(resp) + '\n')
  }
}

function isRunningAsMain() {
  if (!process.argv[1]) return false
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url))
    const argPath = realpathSync(resolve(process.argv[1]))
    return process.platform === 'win32'
      ? selfPath.toLowerCase() === argPath.toLowerCase()
      : selfPath === argPath
  } catch {
    return fileURLToPath(import.meta.url) === resolve(process.argv[1])
  }
}

if (isRunningAsMain()) {
  runStdioServer().catch((err) => {
    process.stderr.write('[dsh-local-tts-mcp] ' + String((err && err.message) || err) + '\n')
    process.exit(1)
  })
}
