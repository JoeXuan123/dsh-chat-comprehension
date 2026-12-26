/**
 * tts-mcp-client.mjs —— 本地 CUDA 训练语音模型的 MCP 客户端（支持 HTTP JSON-RPC 与 stdio）。
 *
 * 作用：让用户在「语音」页直接接入自己电脑上用 CUDA 训练/微调并封装成 MCP 服务的语音模型。
 *   - HTTP 传输：POST JSON-RPC 2.0 到用户填写的 MCP 地址（如 http://127.0.0.1:8765/mcp）
 *   - stdio 传输：无 shell 直接启动本地 MCP 脚本（如 python /path/to/my_tts_mcp.py），走标准换行 JSON-RPC
 *   - 自动完成 MCP 握手（initialize → notifications/initialized → tools/list / tools/call）
 *   - 返回音频兼容多种格式：audio 内容块 base64、resource blob、JSON 中的 audio_base64/audio/file_path
 */
import { spawn } from 'node:child_process'
import { lookup as dnsLookup } from 'node:dns/promises'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isIP } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'
import { sniffAudio } from './tts-local.mjs'

const MCP_PROTOCOL_VERSION = '2024-11-05'
const CLIENT_VERSION = (() => {
  try { return String(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0.6.2') } catch { return '0.6.2' }
})()
const MAX_AUDIO_BYTES = 64 * 1024 * 1024
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const BLOCKED_STDIO_BINS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'csh', 'fish',
  'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe',
  'wscript', 'wscript.exe', 'cscript', 'cscript.exe', 'mshta', 'mshta.exe', 'rundll32', 'rundll32.exe',
])

/** 把一段命令行参数安全拆分为数组（支持单双引号与空格转义，同时保留 Windows 路径反斜杠，绝不走 shell）。 */
export function parseArgsLine(raw) {
  if (Array.isArray(raw)) return raw.map(String).filter((s) => s !== '')
  const input = String(raw || '').trim()
  if (!input) return []
  const out = []
  let cur = ''
  let quote = ''
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === '\\')) {
        cur += input[++i]
        continue
      }
      if (ch === quote) { quote = ''; continue }
      cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (cur !== '') { out.push(cur); cur = '' }
    } else if (ch === '\\' && i + 1 < input.length && /[\s"']/.test(input[i + 1])) {
      // 仅转义空格或引号，保留 Windows 路径如 C:\Users\Joe\mcp.py 中的反斜杠
      cur += input[++i]
    } else {
      cur += ch
    }
  }
  if (cur !== '') out.push(cur)
  return out
}

function isForbiddenMcpHost(hostname) {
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

function validateMcpHttpUrl(raw) {
  let u
  try { u = new URL(String(raw || '').trim()) } catch { throw new Error('MCP HTTP 地址格式无效') }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('MCP HTTP 地址要以 http:// 或 https:// 开头')
  if (isForbiddenMcpHost(u.hostname)) throw new Error('拒绝访问云元数据或未指定地址：' + u.hostname)
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const isLoopback = LOOPBACK_HOSTS.has(host) || (isIP(host) === 4 && host.startsWith('127.'))
  return { href: u.href, isLoopback }
}

function validateMcpCfg(cfg) {
  const transport = cfg && cfg.mcpTransport === 'stdio' ? 'stdio' : 'http'
  if (transport === 'http') {
    const rawUrl = String((cfg && (cfg.mcpUrl || cfg.baseUrl)) || '').trim()
    const { href, isLoopback } = validateMcpHttpUrl(rawUrl)
    return {
      transport: 'http',
      url: href,
      isLoopback,
      apiKey: String((cfg && cfg.apiKey) || '').trim(),
      timeoutMs: Math.max(10, Math.min(600, Number(cfg && cfg.timeoutSec) || 120)) * 1000,
    }
  }
  const command = String((cfg && cfg.mcpCommand) || '').trim()
  if (!command || /[\r\n\0]/.test(command)) throw new Error('请填写有效的本地 MCP 启动命令（例如 python 或 uv）')
  const binName = basename(command.replace(/\\/g, '/')).toLowerCase()
  if (BLOCKED_STDIO_BINS.has(binName)) {
    throw new Error('出于安全原因禁止直接把 Shell 作为 MCP 命令，请直接填写 python / uv / node 或可执行文件路径')
  }
  const args = parseArgsLine(cfg && cfg.mcpArgs)
  for (const a of args) {
    if (/[\r\n\0]/.test(a)) throw new Error('MCP 参数包含非法控制字符')
  }
  const cwd = String((cfg && cfg.mcpCwd) || '').trim()
  if (cwd && /[\r\n\0]/.test(cwd)) throw new Error('工作目录包含非法控制字符')
  return {
    transport: 'stdio',
    command,
    args,
    cwd: cwd || undefined,
    isLoopback: true,
    timeoutMs: Math.max(10, Math.min(600, Number(cfg && cfg.timeoutSec) || 120)) * 1000,
  }
}

async function validateMcpHttpUrlWithDns(raw) {
  const parsed = validateMcpHttpUrl(raw)
  const host = new URL(parsed.href).hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host && !isIP(host)) {
    let addrs = []
    try { addrs = await dnsLookup(host, { all: true }) } catch { addrs = [] }
    for (const a of addrs) {
      if (isForbiddenMcpHost(a.address)) throw new Error('拒绝访问解析到云元数据或未指定地址的域名：' + host)
    }
  }
  return parsed
}

async function httpJsonRpc(url, payload, { apiKey = '', sessionId = '', timeoutMs = 60_000 } = {}) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(apiKey ? { authorization: 'Bearer ' + apiKey } : {}),
    ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
  }
  let current = (await validateMcpHttpUrlWithDns(url)).href
  let res = null
  for (let hop = 0; hop <= 3; hop++) {
    res = await fetch(current, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (!loc) break
      try { await res.body?.cancel?.() } catch {}
      if (hop === 3) throw new Error('MCP HTTP 重定向次数过多')
      current = (await validateMcpHttpUrlWithDns(new URL(loc, current).href)).href
      continue
    }
    break
  }
  const nextSession = res.headers.get('mcp-session-id') || sessionId
  if (res.status === 202 || res.status === 204) return { result: null, sessionId: nextSession }
  const ctype = String(res.headers.get('content-type') || '').toLowerCase()
  const text = await res.text()
  if (!res.ok) throw new Error(`MCP HTTP ${res.status}：${text.replace(/\s+/g, ' ').slice(0, 300)}`)
  if (!text.trim()) return { result: null, sessionId: nextSession }
  let parsed = null
  if (ctype.includes('text/event-stream')) {
    // 兼容 Streamable HTTP SSE 返回：提取最后一条包含 jsonrpc 的 data: 行
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (!data) continue
      try {
        const obj = JSON.parse(data)
        if (obj && (obj.result !== undefined || obj.error !== undefined)) parsed = obj
      } catch { /* ignore non-json */ }
    }
  } else {
    try { parsed = JSON.parse(text) } catch { throw new Error('MCP 响应不是有效 JSON：' + text.slice(0, 200)) }
  }
  if (!parsed) throw new Error('MCP 未返回有效 JSON-RPC 载荷')
  if (parsed.error) throw new Error('MCP 报错：' + String(parsed.error.message || JSON.stringify(parsed.error)).slice(0, 300))
  return { result: parsed.result, sessionId: nextSession }
}

async function runHttpMcp(spec, fn) {
  let seq = 1
  let sessionId = ''
  const init = await httpJsonRpc(spec.url, {
    jsonrpc: '2.0',
    id: seq++,
    method: 'initialize',
    params: {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'dsh-chat-comprehension', version: CLIENT_VERSION },
    },
  }, { apiKey: spec.apiKey, timeoutMs: Math.min(20_000, spec.timeoutMs) })
  sessionId = init.sessionId || ''
  try {
    await httpJsonRpc(spec.url, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, { apiKey: spec.apiKey, sessionId, timeoutMs: 8000 })
  } catch { /* 某些极简服务端不处理 notification */ }
  const call = async (method, params = {}) => {
    const r = await httpJsonRpc(spec.url, { jsonrpc: '2.0', id: seq++, method, params }, { apiKey: spec.apiKey, sessionId, timeoutMs: spec.timeoutMs })
    if (r.sessionId) sessionId = r.sessionId
    return r.result
  }
  return await fn({ call, serverInfo: init.result && init.result.serverInfo })
}

async function runStdioMcp(spec, fn) {
  let child
  try {
    child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
  } catch (error) {
    throw new Error('启动本地 MCP 进程失败：' + String((error && error.message) || error))
  }
  const pending = new Map()
  let buf = ''
  let stderrTail = ''
  let seq = 1
  let closed = false

  const failAll = (err) => {
    closed = true
    for (const [, p] of pending) { clearTimeout(p.timer); p.reject(err) }
    pending.clear()
  }

  child.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000)
  })
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg && msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id)
        pending.delete(msg.id)
        clearTimeout(p.timer)
        if (msg.error) p.reject(new Error('MCP 报错：' + String(msg.error.message || JSON.stringify(msg.error)).slice(0, 300)))
        else p.resolve(msg.result)
      }
    }
  })
  child.on('error', (err) => failAll(new Error('MCP 进程出错：' + String((err && err.message) || err))))
  child.on('close', (code) => {
    if (!closed) failAll(new Error(`MCP 进程提前退出（code=${code}）${stderrTail ? '：' + stderrTail.slice(-300) : ''}`))
  })
  child.stdin.on('error', () => { /* ignore EPIPE */ })

  const sendRaw = (obj) => {
    if (closed) throw new Error('MCP 进程已退出')
    child.stdin.write(JSON.stringify(obj) + '\n', 'utf8')
  }
  const call = (method, params = {}, timeoutMs = spec.timeoutMs) => new Promise((resolve, reject) => {
    if (closed) { reject(new Error('MCP 进程已退出')); return }
    const id = seq++
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`MCP 调用 ${method} 超时（${Math.round(timeoutMs / 1000)} 秒）`))
    }, timeoutMs)
    pending.set(id, { resolve, reject, timer })
    try { sendRaw({ jsonrpc: '2.0', id, method, params }) } catch (err) { clearTimeout(timer); pending.delete(id); reject(err) }
  })

  try {
    const init = await call('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'dsh-chat-comprehension', version: CLIENT_VERSION },
    }, Math.min(20_000, spec.timeoutMs))
    try { sendRaw({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) } catch { /* ignore */ }
    return await fn({ call, serverInfo: init && init.serverInfo })
  } finally {
    closed = true
    try { child.stdin.end() } catch { /* ignore */ }
    try { child.kill('SIGTERM') } catch { /* ignore */ }
    setTimeout(() => { try { if (child.exitCode === null) child.kill('SIGKILL') } catch { /* ignore */ } }, 1500).unref?.()
  }
}

/** 探测本地 MCP 语音服务并列出可用工具。 */
export async function listMcpTools(cfg) {
  const spec = validateMcpCfg(cfg)
  const runner = spec.transport === 'stdio' ? runStdioMcp : runHttpMcp
  return await runner(spec, async ({ call, serverInfo }) => {
    const res = await call('tools/list', {})
    const tools = Array.isArray(res && res.tools) ? res.tools : []
    return {
      ok: true,
      transport: spec.transport,
      serverInfo: serverInfo || null,
      tools: tools.map((t) => ({
        name: String((t && t.name) || ''),
        description: String((t && t.description) || '').slice(0, 200),
        inputSchema: (t && t.inputSchema) || null,
      })).filter((t) => t.name),
    }
  })
}

function decodeAudioFromBase64(raw) {
  const cleaned = String(raw || '').replace(/^data:[^,]*,/, '').trim()
  if (!cleaned) return null
  const buf = Buffer.from(cleaned, 'base64')
  if (buf.byteLength === 0 || buf.byteLength > MAX_AUDIO_BYTES) throw new Error('MCP 返回音频大小超出限制（≤64MB）')
  return buf
}

function defaultAllowedAudioDirs() {
  const home = String(process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh')
  return [join(home, 'tts-qwen3', 'voices'), join(home, 'agents', 'tts-mcp-out'), tmpdir()]
}

function isInsideAllowedDirs(targetPath, allowedDirs) {
  const dirs = (Array.isArray(allowedDirs) && allowedDirs.length > 0) ? allowedDirs : defaultAllowedAudioDirs()
  const realTarget = realpathSync(targetPath)
  for (const dir of dirs) {
    if (!dir) continue
    let realDir
    try { realDir = realpathSync(dir) } catch { realDir = resolve(dir) }
    const normTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget
    const normDir = process.platform === 'win32' ? realDir.toLowerCase() : realDir
    if (normTarget === normDir || normTarget.startsWith(normDir + sep)) return true
  }
  return false
}

function readAudioFileSafe(filePath, { allowLocalFile = false, allowedDirs = [] } = {}) {
  if (!allowLocalFile) {
    throw new Error('远端 HTTP MCP 服务不允许返回本机 file_path，请返回 audio base64 数据块')
  }
  const p = String(filePath || '').trim()
  // 统一报错文案，避免通过差异化报错探测宿主机文件是否存在
  const genericErr = 'MCP 返回的本地音频文件不可访问、不在允许目录内或不是有效音频格式（wav/mp3/flac/ogg/silk）'
  if (!p || p.includes('\0') || !existsSync(p)) throw new Error(genericErr)
  let st
  try {
    if (!isInsideAllowedDirs(p, allowedDirs)) throw new Error(genericErr)
    st = statSync(p)
  } catch {
    throw new Error(genericErr)
  }
  if (!st.isFile() || st.size <= 0 || st.size > MAX_AUDIO_BYTES) throw new Error(genericErr)
  const buf = readFileSync(p)
  const fmt = sniffAudio(buf)
  if (!fmt || fmt === 'text') throw new Error(genericErr)
  return buf
}

/** 从 MCP tools/call 返回结构中提取音频 Buffer。 */
export async function extractAudioFromMcpResult(result, opts = {}) {
  if (!result || typeof result !== 'object') throw new Error('MCP 工具返回为空')
  if (result.isError === true) {
    const errMsg = Array.isArray(result.content) ? result.content.map((c) => c && c.text).filter(Boolean).join(' ') : JSON.stringify(result)
    throw new Error('MCP 工具报错：' + String(errMsg).slice(0, 300))
  }
  const blocks = Array.isArray(result.content) ? result.content : []
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'audio' && typeof b.data === 'string') return decodeAudioFromBase64(b.data)
    if (b.type === 'resource' && b.resource && typeof b.resource.blob === 'string') return decodeAudioFromBase64(b.resource.blob)
  }
  // 检查 JSON 文本返回（常见于自定义 Python FastMCP 工具）
  for (const b of blocks) {
    if (!b || b.type !== 'text' || typeof b.text !== 'string') continue
    const trimmed = b.text.trim()
    if (trimmed.startsWith('data:audio/')) return decodeAudioFromBase64(trimmed)
    if (trimmed.startsWith('{')) {
      let j = null
      try { j = JSON.parse(trimmed) } catch { j = null }
      if (j && typeof j === 'object') {
        const b64 = j.audio_base64 || j.wav_base64 || j.audioBase64 || (typeof j.audio === 'string' && !/^https?:\/\//i.test(j.audio) && j.audio.length > 100 ? j.audio : '')
        if (b64) return decodeAudioFromBase64(b64)
        const fpath = j.file_path || j.filePath || j.audio_path || j.audioPath || j.path || j.output_path
        if (typeof fpath === 'string' && fpath.trim()) return readAudioFileSafe(fpath, opts)
      }
    }
    if (opts.allowLocalFile && !trimmed.includes('\n') && existsSync(trimmed)) return readAudioFileSafe(trimmed, opts)
  }
  throw new Error('MCP 工具没有返回可识别的音频（请返回 audio 块 base64，或 JSON 中的 audio_base64 / file_path）')
}

/** 调用用户本地 CUDA 语音 MCP 工具合成一段文本。 */
export async function callMcpTts(cfg, payload) {
  const spec = validateMcpCfg(cfg)
  const runner = spec.transport === 'stdio' ? runStdioMcp : runHttpMcp
  const allowLocalFile = spec.transport === 'stdio' || spec.isLoopback
  const allowedDirs = Array.isArray(payload && payload.allowedDirs) ? payload.allowedDirs : []
  return await runner(spec, async ({ call }) => {
    let toolName = String((cfg && cfg.mcpTool) || '').trim()
    if (!toolName) {
      const list = await call('tools/list', {})
      const tools = Array.isArray(list && list.tools) ? list.tools : []
      const hit = tools.find((t) => /tts|synth|speak|speech|voice|audio/i.test(String(t && t.name || ''))) || tools[0]
      if (!hit || !hit.name) throw new Error('该 MCP 服务没有任何可用工具')
      toolName = hit.name
    }
    const args = {
      text: String(payload.text || ''),
      ...(payload.mode ? { mode: payload.mode } : {}),
      ...(payload.model ? { model: payload.model } : {}),
      ...(payload.language ? { language: payload.language } : {}),
      ...(payload.refAudio ? { ref_audio: payload.refAudio } : {}),
      ...(payload.refText ? { ref_text: payload.refText } : {}),
      ...(payload.instructions ? { instructions: payload.instructions, prompt: payload.instructions } : {}),
      ...(Number(payload.speed) > 0 ? { speed: Number(payload.speed) } : {}),
    }
    const res = await call('tools/call', { name: toolName, arguments: args })
    const buffer = await extractAudioFromMcpResult(res, { allowLocalFile, allowedDirs })
    return { buffer, toolName }
  })
}
