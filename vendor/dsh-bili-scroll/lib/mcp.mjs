/**
 * lib/mcp.mjs —— 一个极小的 MCP stdio 客户端（只做我们需要的三件事）
 * ============================================================================
 * 为什么不用 `@deepseek-ai/dsh-mcp-client`：那是个"把 MCP 挂成 dsh 工具"的完整插件，
 * 而我们要的是**插件内部自己起这个 Python MCP**（用户选了 A 方案：装完就能用，
 * Python 路径和登录都在设置页里，不用去改 profile 的 patch）。
 *
 * 协议就三句话：`initialize` → `notifications/initialized` → `tools/call`，
 * stdio 上是**一行一个 JSON-RPC**。
 * ============================================================================
 */
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'

// 报给对端的身份：版本号**从 package.json 读**，别手写（手写的那份永远追不上发版）
const PKG = (() => { try { return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) } catch { return {} } })()

export class McpClient {
  constructor({ command, args = [], cwd, env, log = () => {}, initTimeoutMs = 60000 }) {
    this.cfg = { command, args, cwd, env, log, initTimeoutMs }
    this.proc = null
    this.ready = false
    this.buf = ''
    this.nextId = 1
    this.pending = new Map()
    this.stderr = ''
    this.starting = null
  }

  get running() { return Boolean(this.proc && this.ready) }

  async start() {
    if (this.starting) return this.starting
    if (this.proc && this.ready) return
    this.starting = (async () => {
      const { command, args, cwd, env, log, initTimeoutMs } = this.cfg
      this.buf = ''
      this.stderr = ''
      this.ready = false
      const proc = spawn(command, args, {
        cwd,
        env: { ...process.env, ...(env || {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      this.proc = proc
      const failPending = (err) => {
        for (const [, p] of this.pending) p.reject(err)
        this.pending.clear()
      }
      proc.stdin?.on('error', () => { /* spawn ENOENT / EPIPE 由 proc error/exit 统一接管 */ })
      proc.stdout?.setEncoding('utf8')
      proc.stdout?.on('data', (chunk) => { if (this.proc === proc) this.#onData(chunk) })
      proc.stderr?.setEncoding('utf8')
      proc.stderr?.on('data', (c) => { if (this.proc === proc) this.stderr = (this.stderr + c).slice(-4000) })
      proc.on('error', (e) => {
        log(`MCP 子进程启动失败：${e?.message ?? e}`)
        if (this.proc === proc) {
          this.proc = null
          this.ready = false
        }
        failPending(new Error(`MCP 子进程启动失败：${e?.message ?? e}`))
      })
      proc.on('exit', (code) => {
        log(`MCP 子进程退出（code=${code}）`)
        if (this.proc === proc) {
          this.proc = null
          this.ready = false
        }
        failPending(new Error(`MCP 子进程退出（code=${code}）${this.stderr ? '：' + this.stderr.slice(-300) : ''}`))
      })
      try {
        await this.#request('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: PKG.name || 'dsh-bili-scroll', version: PKG.version || '0.0.0' },
        }, initTimeoutMs)
        if (this.proc !== proc) throw new Error('MCP 子进程在初始化期间已退出')
        this.#notify('notifications/initialized', {})
        this.ready = true
        log('MCP 已就绪')
      } catch (e) {
        if (this.proc === proc) {
          this.proc = null
          this.ready = false
        }
        try { proc.kill() } catch { /* 已经没了 */ }
        failPending(e)
        throw e
      }
    })()
    try { await this.starting } finally { this.starting = null }
  }

  stop() {
    const proc = this.proc
    this.proc = null
    this.ready = false
    for (const [, p] of this.pending) p.reject(new Error('MCP 客户端已停止'))
    this.pending.clear()
    try { proc?.kill() } catch { /* 已经没了 */ }
  }

  /** 调一个 MCP 工具：能解析成 JSON 就返回对象，否则返回字符串 */
  async call(name, args = {}, opts = {}) {
    return (await this.callRaw(name, args, opts)).json
  }

  /** 同 call，但保留图片块：返回 { json, images }，images 每项是 { data, mimeType } */
  async callRaw(name, args = {}, { timeoutMs = 180000, signal } = {}) {
    await this.start()
    const result = await this.#request('tools/call', { name, arguments: args }, timeoutMs, signal)
    const blocks = result?.content ?? []
    const text = blocks.map((c) => c?.text ?? '').filter(Boolean).join('\n').trim()
    if (result?.isError) throw new Error(text || `MCP 工具 ${name} 报错`)
    const images = blocks
      .filter((c) => c?.type === 'image' && c?.data)
      .map((c) => ({ data: c.data, mimeType: c.mimeType || c.mime_type || 'image/jpeg' }))
    let json = {}
    try { json = text ? JSON.parse(text) : {} } catch { json = text }
    return { json, images }
  }

  #onData(chunk) {
    this.buf += chunk
    let idx
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim()
      this.buf = this.buf.slice(idx + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }   // 非 JSON 行（有些库会往 stdout 打日志）忽略
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) p.reject(new Error(msg.error?.message ? String(msg.error.message) : JSON.stringify(msg.error)))
        else p.resolve(msg.result)
      }
    }
  }

  #send(obj) {
    if (!this.proc?.stdin?.writable) throw new Error('MCP 子进程不在运行')
    this.proc.stdin.write(JSON.stringify(obj) + '\n')
  }

  #notify(method, params) { this.#send({ jsonrpc: '2.0', method, params }) }

  #request(method, params, timeoutMs = 60000, signal) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error(`MCP ${method} 已取消`))
        return
      }
      const cleanup = () => {
        clearTimeout(timer)
        this.pending.delete(id)
        signal?.removeEventListener?.('abort', onAbort)
      }
      const onAbort = () => {
        cleanup()
        reject(new Error(`MCP ${method} 已取消`))
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(new Error(`MCP ${method} 超时（${timeoutMs}ms）${this.stderr ? '：' + this.stderr.slice(-200) : ''}`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (v) => { cleanup(); resolve(v) },
        reject: (e) => { cleanup(); reject(e) },
      })
      signal?.addEventListener?.('abort', onAbort, { once: true })
      try { this.#send({ jsonrpc: '2.0', id, method, params }) } catch (e) {
        cleanup(); reject(e)
      }
    })
  }
}
