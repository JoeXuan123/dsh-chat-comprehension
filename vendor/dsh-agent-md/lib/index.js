/**
 * dsh-agent-md —— 宿主半：人格文件服务 + 系统提示注入 + 同源 HTTP API。
 *
 * 注入机制（关键）：
 *   `systemPrompt.context({ text: (context) => ... })` 的 **text 是函数**，每次装配
 *   提示词都会被调用，并且拿到 `context.agent`；`context.agent.session.header.cwd`
 *   就是该会话的工作目录。于是「同一个 DSH 里，不同项目不同人格」是天然成立的——
 *   不需要任何会话钩子，也没有缓存过期问题。
 *
 * 渲染语义：DSH 把 context 段materialize 成一条 user 角色尾消息，且**只在渲染
 * 文本变化时**重新追加 —— 所以改完 AGENT.md 会在下一个回合生效，而稳定前缀
 * （系统提示 + 历史）的缓存不会被无谓打断。
 *
 * 本文件只 import node: 内置模块与同目录 ./persona.js（本地 link: 安装时 Node
 * 以真实路径解析，裸包名会解析失败）。
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, promises as fs } from 'node:fs'
import path from 'node:path'

import {
  MAX_FILE_BYTES,
  agentsRoot,
  buildTemplate,
  composePersona,
  displayNameFor,
  ensureDirs,
  fileInfo,
  globalPath,
  isEffectivelyEmpty,
  listProjects,
  listTemplates,
  listWorkspaces,
  normalizePathKey,
  isInsideAgentsRoot,
  normalizeText,
  projectsDir,
  readTextFile,
  registerProject,
  resolveProjectPersona,
  slugFor,
  statePath,
  writeTextFile,
} from './persona.js'
import { bindQqPeer, parsePeerKey, qqStatus, readBindings, readQqPeers, readQqPrefs, resetQqPeerSession, syncQqMemoryWithPeers, syncQqModelOverride, syncQqPresetOverride, unbindQqPeer } from './qq.js'
import {
  composeChatPersona,
  listChats,
  readChatPersona,
  removeChatPersona,
  peerKeyForSession,
  resolveChatPersonaForSession,
  saveChatPersona,
  syncChatRegistry,
  readQqSessions,
} from './chat-persona.js'
import { chatModelForSession, globalModel, listChatModels, readChatModels, removeChatModel, saveChatModel } from './chat-models.js'
import { chatWorkspaceOf, listChatWorkspaces, saveChatWorkspace } from './chat-workspaces.js'
import {
  DEFAULT_QQ_PRESET,
  chatPresetOf,
  isValidPresetId,
  listDshPresets,
  readCompanionPreset,
  resolveEffectiveDefaultPreset,
  resolveEffectivePeerPreset,
  resolveFallbackPreset,
  saveChatPreset,
  sessionPresetOf,
} from './chat-presets.js'

export const name = 'agent-md'

/**
 * 声明式依赖：只有 systemPrompt（注入）是必需的。
 * webServer 走可选读取（ctx.get）——它只服务「设置页的同源 API」，在 headless
 * 宿主（QQ / 微信 / TUI 这类没有网页的 profile）里根本不注册这个服务；把它写成
 * 必需依赖会让整个插件在那些 profile 里一直挂在「等待服务」状态，注入也不生效。
 * sessions 同样走可选读取：它用于反向解析「某个会话的工作目录」，
 * 缺失时设置页退化成「只能编辑已登记项目」，注入本身完全不受影响。
 */
export const inject = ['systemPrompt']

/** 同源 API 前缀（浏览器半侧 fetch 它）。 */
const API_PREFIX = '/api/agent-md'

/** 默认配置。 */
const DEFAULT_CONFIG = {
  enabled: true,
  includeGlobal: false,
  projectPersonaEnabled: true,
  // 按 QQ 会话分开的人格 / 模型（2026-11-07）
  chatPersonaEnabled: true,
  chatModelEnabled: true,
  localNames: ['AGENT.md'],
  showInSettings: true,
}

/** 内存态配置（启动时从 statePath() 读回）。 */
let config = { ...DEFAULT_CONFIG }

/** 合法人格文件名：只允许 .md 结尾的安全字符名，挡掉 .bat / authorized_keys 等。 */
const LEGAL_LOCAL_NAME = /^[A-Za-z0-9._-]{1,64}\.md$/

export function sanitizeLocalNames(list) {
  if (!Array.isArray(list)) return null
  // 显式传空数组 [] 表示关闭「优先读项目内 AGENT.md」，不能落成 null 回退默认
  if (list.length === 0) return []
  const names = list.filter((n) => typeof n === 'string' && LEGAL_LOCAL_NAME.test(n.trim())).map((n) => n.trim())
  return names.length > 0 ? names.slice(0, 5) : null
}

/** 同源闸：挡住浏览器跨源发起的请求；无 Origin 的本机客户端放行，Electron 桌面端需带 x-companion-client。 */
export function sameOrigin(req) {
  const headers = req.headers ?? {}
  const site = String(headers['sec-fetch-site'] || '').trim().toLowerCase()
  if (site === 'cross-site' || site === 'same-site') return false
  const origin = String(headers.origin || '').trim()
  if (origin === '') return true
  if (origin === 'null' || /^(file|app|dsh):/i.test(origin)) {
    return String(headers['x-companion-client'] || '') === '1'
  }
  try {
    const parsed = new URL(origin)
    if (!/^https?:$/.test(parsed.protocol)) return false
    return Boolean(headers.host) && parsed.host === headers.host
  } catch { return false }
}

/** DSH 0.3.0 远程访问权限检查：若宿主提供 peer 身份，只放行 owner。 */
export function isOwnerPeer(peer) {
  if (!peer || typeof peer !== 'object') return true
  const kind = peer.principal && typeof peer.principal.kind === 'string' ? peer.principal.kind : ''
  return kind === '' || kind === 'owner'
}

/** POST 写接口只接受 application/json，挡掉不触发预检的跨源简单请求。 */
export function isJsonRequest(req) {
  return String(req.headers?.['content-type'] || '').toLowerCase().startsWith('application/json')
}


/**
 * 浏览器半侧的握手回执。
 *
 * 页面一打开设置页就会 fetch `/state`，所以「最近一次 /state 请求」就是
 * 「客户端 bundle 真的被服务给页面、并且页面真的连上了宿主」的硬证据。
 * 这既是我交付时的自检信号，也是用户排障时的第一手线索：面板顶部会据此
 * 显示「本页已连接宿主」，页面没连上时能一眼看出来。
 */
const bridge = { lastSeen: null, count: 0, userAgent: '', build: 'v0.2.0' }

/**
 * 注入记录：每次装配系统提示词时，把人数组件**实际吐出的内容**记一行。
 *
 * 「人格到底生效了没有」是这份插件最容易被误解的问题，而它唯一的硬证据就是这次
 * 装配实际注入了什么。记录写在 `<base>/inject-log.jsonl`（文本没变就不重复记），
 * 设置页显示最后几条——排障不用再靠猜。
 */
const injectLog = []
let injectLogLast = ''

function injectLogPath() {
  return path.join(agentsRoot(), 'inject-log.jsonl')
}

function recordInjection(entry) {
  try {
    const line = JSON.stringify(entry)
    if (line === injectLogLast) return
    injectLogLast = line
    injectLog.push(entry)
    while (injectLog.length > 20) injectLog.shift()
    appendFileSync(injectLogPath(), `${line}\n`, 'utf8')
    const raw = readTextFile(injectLogPath())
    if (raw !== null) {
      const lines = raw.split('\n').filter((l) => l.trim() !== '')
      if (lines.length > 200) writeTextFile(injectLogPath(), `${lines.slice(-100).join('\n')}\n`)
    }
  } catch {
    // 记录失败绝不能影响装配
  }
}

/** 读配置（失败回默认：坏掉的配置不能让插件整个失效）。 */
function loadConfig() {
  const raw = readTextFile(statePath())
  if (raw === null) return
  try {
    const parsed = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object') return
    if (typeof parsed.enabled === 'boolean') config.enabled = parsed.enabled
    // 全局人格已移除：无论旧配置写什么，都强制不注入。
    config.includeGlobal = false
    if (typeof parsed.projectPersonaEnabled === 'boolean') config.projectPersonaEnabled = parsed.projectPersonaEnabled
    if (typeof parsed.chatPersonaEnabled === 'boolean') config.chatPersonaEnabled = parsed.chatPersonaEnabled
    if (typeof parsed.chatModelEnabled === 'boolean') config.chatModelEnabled = parsed.chatModelEnabled
    if (typeof parsed.showInSettings === 'boolean') config.showInSettings = parsed.showInSettings
    const names = sanitizeLocalNames(parsed.localNames)
    if (names !== null) config.localNames = names
  } catch {
    // 损坏 → 保持默认
  }
}

/** 写配置（原子写）。 */
async function persistConfig() {
  try {
    await fs.mkdir(path.dirname(statePath()), { recursive: true })
    const tmp = `${statePath()}.tmp-${process.pid}`
    await fs.writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
    await fs.rename(tmp, statePath())
  } catch (error) {
    console.error(`[agent-md] 配置写入失败: ${String((error && error.message) || error)}`)
  }
}

/** 在系统文件管理器中选中一个文件（跨平台）。 */
function openInFileManager(filePath) {
  const dir = path.dirname(filePath)
  const plat = process.platform
  const cmd = plat === 'win32' ? 'explorer' : plat === 'darwin' ? 'open' : 'xdg-open'
  const args = plat === 'win32'
    ? ['/select,', filePath]
    : plat === 'darwin'
      ? ['-R', filePath]
      : [dir]
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' })
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // 已经退出
      }
      resolve()
    }, 3000)
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

/**
 * 弹一个系统「选择文件夹」对话框，返回选中的目录（取消返回空串）。
 *
 * 为什么要它：设置页里「项目人格」原本只能从**登记过的**工作区里挑，用户想让
 * 任意目录有自己的人格时无路可走。浏览器拿不到原生目录选择器，所以这一步由宿主
 * （Node 侧）代劳。三条平台分支各用系统自带工具，没有额外依赖。
 */
function pickFolder() {
  return new Promise((resolve, reject) => {
    const plat = process.platform
    let cmd
    let args
    if (plat === 'win32') {
      cmd = 'powershell'
      args = [
        '-NoProfile',
        '-STA',
        '-Command',
        // ① [Console]::OutputEncoding 必须先设成 UTF-8：否则中文路径（例 D:\肥鱼）会以
        //    控制台代码页（CP936）吐出来，Node 侧按 UTF-8 解码就变成乱码。
        // ② -STA 是 WinForms 对话框的要求，缺了会直接抛。
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms | Out-Null; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = '选择要用项目人格的工作目录'; $d.ShowNewFolderButton = $true; if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }",
      ]
    } else if (plat === 'darwin') {
      cmd = 'osascript'
      args = ['-e', 'POSIX path of (choose folder with prompt "选择要用项目人格的工作目录")']
    } else {
      cmd = 'zenity'
      args = ['--file-selection', '--directory', '--title=选择要用项目人格的工作目录']
    }
    let child
    try {
      child = spawn(cmd, args, { windowsHide: true })
    } catch (error) {
      reject(error)
      return
    }
    let out = ''
    child.stdout?.on('data', (chunk) => {
      out += String(chunk)
    })
    child.on('error', reject)
    child.on('exit', () => {
      resolve(out.trim())
    })
  })
}

/** JSON 响应。 */function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  const bytes = Buffer.from(text, 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(bytes.length),
    'cache-control': 'no-store',
  })
  res.end(bytes)
}

/** 读 JSON 请求体（上限略高于单文件上限，留出 JSON 包装的余量）。 */
function readBody(req, maxBytes = MAX_FILE_BYTES + 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    const fail = (err) => { if (!done) { done = true; reject(err) } }
    req.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > maxBytes) {
        fail(Object.assign(new Error('请求体过大'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        const parsed = text.trim() === '' ? {} : JSON.parse(text)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('请求体必须是 JSON 对象'), { status: 400 }))
          return
        }
        resolve(parsed)
      } catch (error) {
        reject(Object.assign(new Error('请求体不是有效 JSON'), { status: 400 }))
      }
    })
    req.on('error', fail)
  })
}

/** 从 URL 里取 query 参数。 */
function queryOf(req) {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost')
    return url.searchParams
  } catch {
    return new URLSearchParams()
  }
}

/** 一个人格文件的完整状态（含正文，供设置页编辑器使用）。 */
function personaFileDetail(file, label) {
  const raw = readTextFile(file)
  return {
    ...fileInfo(file, label),
    content: raw === null ? '' : normalizeText(raw),
  }
}

export function apply(ctx) {
  ensureDirs()
  loadConfig()

  /** 会话 id → 工作目录（会话服务缺失时返回空串）。 */
  const cwdOfSession = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return ''
    const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : ctx.sessions
    if (sessions === undefined || sessions === null || typeof sessions.get !== 'function') return ''
    try {
      const session = sessions.get(sessionId)
      const cwd = session?.header?.cwd
      return typeof cwd === 'string' ? cwd : ''
    } catch {
      return ''
    }
  }

  /**
   * 会话服务里「最近活跃的那个会话」。
   *
   * 设置页弹层是全局的，某些 DSH 版本不给 `settings.section` 传 sessionId，
   * 于是「当前工作目录」解析成空、面板直接死路。这里退一步：从会话服务里挑一个
   * 最近活跃且有 cwd 的会话，作为**兜底**（面板会标明这是兜底值，不是当前会话）。
   */
  const recentSession = () => {
    const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : ctx.sessions
    if (sessions === null || sessions === undefined || typeof sessions.list !== 'function') return null
    try {
      const list = sessions.list()
      if (!Array.isArray(list)) return null
      let best = null
      for (const session of list) {
        const cwd = session?.header?.cwd
        if (typeof cwd !== 'string' || cwd === '') continue
        const stamp = String(session?.header?.updatedAt ?? session?.header?.createdAt ?? session?.updatedAt ?? session?.createdAt ?? '')
        if (best === null || stamp > best.stamp) {
          best = { stamp, cwd, id: String(session?.header?.id ?? session?.id ?? '') }
        }
      }
      return best
    } catch {
      return null
    }
  }

  /**
   * 把「这一回合实际会注入什么」说成人话。
   *
   * ⚠️ 早先的设置页横幅只看 `current.resolved`（项目人格解析结果），于是「只写了
   * 全局人格」的用户会看到「尚未写入任何人格」——明明写了、也确实注入了。这里把
   * 全局与项目一起算，并且把「两个开关都关着」这种配置错误直说。
   */
  const describeEffective = (composed, cwd) => {
    if (!config.enabled) return { kind: 'off', label: '总开关已关闭 · 人格未注入' }
    const sources = Array.isArray(composed.sources) ? composed.sources : []
    if (sources.length === 0) {
      let why = '还没有写过人格（写一份即生效）'
      if (!config.includeGlobal && !config.projectPersonaEnabled) {
        why = '两个开关都关着（全局人格一起注入 / 启用项目人格）——当前不会注入任何人格'
      } else if (cwd === '') {
        why = '没解析到工作目录，且全局人格是空的'
      } else if (!config.includeGlobal) {
        why = '已关闭全局人格注入，且这个工作区没有项目人格'
      } else if (!config.projectPersonaEnabled) {
        why = '已关闭项目人格，且全局人格是空的'
      }
      return { kind: 'none', label: why }
    }
    const head = sources[0]
    const kind = head.label === '项目' ? (head.kind === 'local' ? 'local' : 'project') : 'global'
    const name = kind === 'local' ? '项目内 AGENT.md' : kind === 'project' ? '项目人格' : '全局人格'
    return {
      kind,
      chars: composed.text.length,
      sources,
      label: `${name} · ${head.path}（${head.chars} 字）`,
      extra: sources.slice(1).map((s) => (s.label === '全局' ? '＋（叠加）全局人格' : '＋（叠加）项目人格')),
    }
  }

  // 网关补丁 v4 每确定一个 QQ 会话就更新 qq-peers.json；把它同步进按聊天分组的记忆清单（v1 总表也在这里迁成 v2）
  ctx.effect(() => {
    const tick = () => { try { syncQqMemoryWithPeers() } catch (error) { console.warn('[agent-md] QQ 记忆分组同步失败：' + String((error && error.message) || error)) } }
    tick()
    const timer = setInterval(tick, 5000)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  }, 'dsh-agent-md: qq memory per chat')

  // ---- 1. 人格注入 ------------------------------------------------------
  ctx.effect(() => {
    try {
      return ctx.systemPrompt.context({
        name: 'agent-md:persona',
        // 200 段之后（VCP 视觉协议 200 之后、记忆快照之后）：人格是「你是谁」，
        // 放在能力说明之后更贴近用户消息，同时不与既有段抢位。
        // required: true 让聊天模式（chat，includeRuntimeContext: false）也能正常注入 QQ/项目人格；
        // blank（空白模式）在下方显式返回空串，保证空白模式零人格注入。
        order: 260,
        required: true,
        text: (context) => {
          if (!config.enabled) return ''
          const session = context?.agent?.session || context?.session || null
          let activePreset = ''
          try {
            const ap = typeof ctx.get === 'function' ? ctx.get('agentPresets') : ctx.agentPresets
            if (ap && session && typeof ap.presetForSession === 'function') {
              const projected = ap.presetForSession(session)
              if (typeof projected === 'string' && projected.trim() !== '') activePreset = projected.trim()
            }
            if (activePreset === '' && ap && context?.agent?.ctx && typeof ap.composedPreset === 'function') {
              const composedPreset = ap.composedPreset(context.agent.ctx)
              if (typeof composedPreset === 'string' && composedPreset.trim() !== '') activePreset = composedPreset.trim()
            }
          } catch { /* ignore */ }
          if (activePreset === '' && typeof session?.header?.agentPreset === 'string') {
            activePreset = session.header.agentPreset.trim()
          }
          if (activePreset === 'blank') return ''
          const cwd = context?.agent?.session?.header?.cwd
          const resolvedCwd = typeof cwd === 'string' ? cwd : ''
          const sessionId = String(context?.agent?.id || context?.agent?.session?.id || '')
          // 这个会话是 QQ 接进来的、并且单独写了人格 ⇒ 用它（替代项目人格），不同群/私聊互不干扰
          if (config.chatPersonaEnabled !== false && sessionId !== '') {
            try {
              const chat = resolveChatPersonaForSession(sessionId)
              if (chat !== null) {
                const text = composeChatPersona(chat)
                if (text !== '') {
                  recordInjection({ at: new Date().toISOString(), cwd: resolvedCwd, sessionId, chatPeer: chat.peerKey, chars: text.length, sources: [{ label: 'QQ 会话', path: chat.path, chars: chat.chars, kind: 'chat' }] })
                  return text
                }
              }
            } catch { /* 会话人格坏了不能影响项目人格 */ }
          }
          const composed = composePersona({ cwd: resolvedCwd, config })
          // 留痕：这一回合到底注入了什么（文本没变就不重复记）
          if (composed.text !== '') {
            recordInjection({ at: new Date().toISOString(), cwd: resolvedCwd, chars: composed.text.length, sources: composed.sources })
          }
          return composed.text
        },
      })
    } catch (error) {
      // 幂等保护：DSH 的 loader 曾把插件在无 scope 标签的 ctx 上装配两次，
      // 同名重复注册会抛 "already registered"；命中时跳过，别连带 API 一起失效。
      if (error instanceof Error && error.message.includes('already registered')) {
        console.warn('[agent-md] agent-md:persona 已注册，跳过重复注册')
        return () => {}
      }
      throw error
    }
  }, 'dsh-agent-md: persona context')

  // ---- 1b. 按 QQ 会话指定模型（agent 创建时应用一次，只影响这个会话） ----------
  ctx.effect(() => {
    const handler = ({ agent }) => {
      try {
        if (!config.chatModelEnabled || config.enabled === false) return
        const sessionId = String(agent?.id || '')
        if (sessionId === '') return
        // 会话专属模型优先；普通会话不套用「QQ 默认模型」——
        // 那个默认值只该影响接入 QQ 的对话（用户明确要求：网页里别的对话不要被换掉）。
        const peerKey = peerKeyForSession(sessionId)
        if (peerKey !== '') {
          try { syncQqMemoryWithPeers() } catch { /* 不阻断会话创建 */ }
        }
        const wanted = chatModelForSession(sessionId) || (peerKey !== '' ? globalModel() : null)
        if (wanted === null) return
        const current = typeof agent.model?.current === 'function' ? agent.model.current() : undefined
        if (current !== undefined && current.provider === wanted.provider && current.model === wanted.model) return
        agent.model.select(wanted.reasoningEffort === undefined
          ? { provider: wanted.provider, model: wanted.model }
          : { provider: wanted.provider, model: wanted.model, reasoningEffort: wanted.reasoningEffort })
        console.log(`[agent-md] 会话 ${sessionId.slice(0, 20)}… 使用指定模型 ${wanted.provider}/${wanted.model}`)
      } catch (error) {
        console.warn('[agent-md] 应用会话模型失败：' + String((error && error.message) || error))
      }
    }
    const off = ctx.on('agent/created', handler, { global: true })
    return typeof off === 'function' ? off : () => {}
  }, 'dsh-agent-md: chat model per session')

  // ---- 2. 同源 API（仅网页宿主有 webServer；headless 宿主跳过） ------------
  // webServer 是可选依赖：它只服务设置页。cordis 里没写进 inject 的服务，ctx.get 与
  // ctx.webServer 都拿不到（回 undefined / 抛异常），所以只能走 ctx.inject 延迟注册——
  // 服务在这个宿主里永远不出现时，回调根本不会执行，插件照常只做人格注入。
  const apiRoute = {
    kind: 'prefix',
    path: API_PREFIX,
    handler: async (req, res, peer) => {
      if (!isOwnerPeer(peer)) return sendJson(res, 403, { error: '仅允许本机所有者访问' })
      if (!sameOrigin(req)) return sendJson(res, 403, { error: '跨源请求已拒绝' })
      if (req.method === 'POST' && !isJsonRequest(req)) return sendJson(res, 415, { error: '只接受 application/json 请求体' })
      const route = (req.url ?? '').split('?')[0].slice(API_PREFIX.length) || '/'
      try {
        if (route === '/state' && req.method === 'GET') {
          // 记录这次握手：这是「页面真的连上了」的证据（自检与排障都用它）
          bridge.lastSeen = new Date().toISOString()
          bridge.count += 1
          const ua = req.headers !== undefined && req.headers !== null ? req.headers['user-agent'] : ''
          if (typeof ua === 'string' && ua !== '') bridge.userAgent = ua.slice(0, 160)

          const query = queryOf(req)
          let sessionId = query.get('session') ?? ''
          let cwd = cwdOfSession(sessionId)
          let cwdSource = cwd === '' ? 'none' : 'session'
          // 会话不可解析时允许显式传 path（设置页里手选一个项目）
          if (cwd === '') {
            const explicit = query.get('path') ?? ''
            if (explicit !== '') {
              cwd = explicit
              cwdSource = 'path'
            }
          }
          // 再退一步：用「最近活跃会话」的工作目录兜底，别让面板变成死路
          if (cwd === '') {
            const recent = recentSession()
            if (recent !== null && recent !== undefined) {
              cwd = recent.cwd
              cwdSource = 'recent'
              if (sessionId === '') sessionId = recent.id
            }
          }
          if (cwd !== '') registerProject(cwd, { active: true })
          const resolved = cwd === '' ? null : resolveProjectPersona(cwd, config.localNames)
          const stored = cwd === '' ? null : slugFor(cwd)
          const composed = composePersona({ cwd, config })
          const roster = await listDshPresets(ctx)
          return sendJson(res, 200, {
            enabled: config.enabled,
            includeGlobal: config.includeGlobal,
            projectPersonaEnabled: config.projectPersonaEnabled,
            localNames: config.localNames,
            showInSettings: config.showInSettings,
            baseDir: agentsRoot(),
            statePath: statePath(),
            global: personaFileDetail(globalPath(), '全局人格'),
            // 「这一回合实际会注入什么」的结论（全局 + 项目一起算）
            effective: describeEffective(composed, cwd),
            bridge: { lastSeen: bridge.lastSeen, count: bridge.count, build: bridge.build },
            current: {
              sessionId,
              cwd,
              cwdSource,
              displayName: cwd === '' ? '' : displayNameFor(cwd),
              projectFile: stored === null ? '' : stored.path,
              projectFileExists: stored === null ? false : readTextFile(stored.path) !== null,
              projectContent: stored === null ? '' : normalizeText(readTextFile(stored.path) ?? ''),
              resolved: resolved === null
                ? null
                : { kind: resolved.kind, path: resolved.path, chars: normalizeText(resolved.content).trim().length },
            },
            projects: listProjects(),
            // 本机所有工作区（不只是登记过的）：设置页的项目下拉用它
            workspaces: listWorkspaces(),
            injectLog: injectLog.slice(-5).reverse(),
            templates: listTemplates(),
            // QQ 网关联动：这个进程有没有加载网关、记下了哪些 QQ 账号、绑到了哪个对话
            qq: qqStatus(ctx, roster),
          })
        }

        if (route === '/save' && req.method === 'POST') {
          const body = await readBody(req)
          const scope = String(body.scope ?? '')
          const mode = String(body.mode ?? 'save')
          const content = typeof body.content === 'string' ? body.content : ''

          /** 写一个受管人格文件（带 .bak 备份）。 */
          const writeManaged = async (file) => {
            if (!isInsideAgentsRoot(file) && path.resolve(file) !== path.resolve(globalPath())) {
              throw Object.assign(new Error('目标路径不在人格目录内，已拒绝'), { status: 400 })
            }
            if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) {
              throw Object.assign(new Error(`内容超过上限 ${Math.round(MAX_FILE_BYTES / 1024)} KB`), { status: 413 })
            }
            const normalized = normalizeText(content)
            if (mode === 'delete') {
              try {
                await fs.unlink(file)
              } catch {
                // 本来就不存在
              }
              return
            }
            if (mode === 'revert') {
              try {
                await fs.writeFile(file, '', 'utf8')
              } catch {
                // 文件不存在即已是空
              }
              return
            }
            // 备份上一次内容（丢了也能救回来；只留一份 .bak）
            const previous = readTextFile(file)
            if (previous !== null && previous.trim() !== '') {
              try {
                await fs.mkdir(path.dirname(file), { recursive: true })
                await fs.writeFile(`${file}.bak`, previous, 'utf8')
              } catch {
                // 备份失败不阻断保存
              }
            }
            await fs.mkdir(path.dirname(file), { recursive: true })
            const tmp = `${file}.tmp-${process.pid}`
            await fs.writeFile(tmp, normalized, 'utf8')
            await fs.rename(tmp, file)
          }

          /** 删掉项目内 AGENT.md（只允许删除我们探测到的那份）。 */
          const removeLocal = async (cwd) => {
            const names = config.localNames.length > 0 ? config.localNames : DEFAULT_CONFIG.localNames
            for (const n of names) {
              const candidate = path.join(cwd, n)
              if (readTextFile(candidate) !== null) {
                await fs.unlink(candidate)
                return candidate
              }
            }
            throw Object.assign(new Error('项目内没有找到可删除的 AGENT.md'), { status: 404 })
          }

          if (scope === 'global') {
            return sendJson(res, 410, { error: '全局人格已移除；只支持项目人格' })
          }

          if (scope === 'project') {
            const cwd = String(body.cwd ?? '').trim()
            const kind = String(body.kind ?? 'stored')
            if (cwd === '') throw Object.assign(new Error('缺少 cwd'), { status: 400 })
            registerProject(cwd, { active: true })
            if (kind === 'local') {
              if (mode === 'revert' || mode === 'delete') {
                const deleted = await removeLocal(cwd)
                return sendJson(res, 200, { saved: true, file: deleted, scope, kind, deleted: true })
              }
              const name = config.localNames[0] || DEFAULT_CONFIG.localNames[0]
              if (!LEGAL_LOCAL_NAME.test(name)) {
                throw Object.assign(new Error(`非法人格文件名: ${name}`), { status: 400 })
              }
              const target = path.join(cwd, name)
              try { await fs.access(path.dirname(target)) } catch {
                throw Object.assign(new Error('目标目录不存在，不会自动创建'), { status: 400 })
              }
              if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) {
                throw Object.assign(new Error(`内容超过上限 ${Math.round(MAX_FILE_BYTES / 1024)} KB`), { status: 413 })
              }
              const previous = readTextFile(target)
              if (previous !== null && previous.trim() !== '') {
                try {
                  await fs.writeFile(`${target}.bak`, previous, 'utf8')
                } catch {
                  // 忽略
                }
              }
              const tmpLocal = `${target}.tmp-${process.pid}`
              await fs.writeFile(tmpLocal, normalizeText(content), 'utf8')
              await fs.rename(tmpLocal, target)
              return sendJson(res, 200, { saved: true, file: target, scope, kind })
            }
            const file = slugFor(cwd).path
            await writeManaged(file)
            return sendJson(res, 200, { saved: true, file, scope, kind: 'stored' })
          }

          if (scope === 'template') {
            const id = String(body.id ?? '').replace(/[^0-9a-zA-Z\u4e00-\u9fa5._-]/g, '')
            if (id === '') throw Object.assign(new Error('缺少模板 id'), { status: 400 })
            const file = path.join(agentsRoot(), 'templates', `${id}.md`)
            await writeManaged(file)
            return sendJson(res, 200, { saved: true, file, scope })
          }

          throw Object.assign(new Error(`未知 scope: ${scope}`), { status: 400 })
        }

        if (route === '/create' && req.method === 'POST') {
          const body = await readBody(req)
          const scope = String(body.scope ?? 'global')
          const overwrite = body.overwrite === true
          if (scope === 'global') {
            return sendJson(res, 410, { error: '全局人格已移除；只支持项目人格' })
          }
          if (scope === 'project') {
            const cwd = String(body.cwd ?? '').trim()
            if (cwd === '') throw Object.assign(new Error('缺少 cwd'), { status: 400 })
            const kind = String(body.kind ?? 'stored')
            if (kind === 'local') {
              if (!path.isAbsolute(cwd)) throw Object.assign(new Error('项目目录必须是绝对路径'), { status: 400 })
              try {
                const st = await fs.stat(cwd)
                if (!st.isDirectory()) throw new Error('not dir')
              } catch {
                throw Object.assign(new Error('目标目录不存在，不会自动创建'), { status: 400 })
              }
            }
            registerProject(cwd, { active: true })
            const localName = config.localNames[0] || DEFAULT_CONFIG.localNames[0]
            const file = kind === 'local' ? path.join(cwd, localName) : slugFor(cwd).path
            if (!overwrite && readTextFile(file) !== null && !isEffectivelyEmpty(readTextFile(file) ?? '')) {
              return sendJson(res, 200, { created: false, reason: 'exists', file })
            }
            writeTextFile(file, buildTemplate('project', displayNameFor(cwd)))
            return sendJson(res, 200, { created: true, file, kind })
          }
          if (scope === 'template') {
            const id = String(body.id ?? '').trim().replace(/[^0-9a-zA-Z\u4e00-\u9fa5._-]/g, '')
            if (id === '') throw Object.assign(new Error('缺少模板名'), { status: 400 })
            const file = path.join(agentsRoot(), 'templates', `${id}.md`)
            if (!overwrite && readTextFile(file) !== null) {
              return sendJson(res, 200, { created: false, reason: 'exists', file })
            }
            writeTextFile(file, buildTemplate('project', id))
            return sendJson(res, 200, { created: true, file })
          }
          throw Object.assign(new Error(`未知 scope: ${scope}`), { status: 400 })
        }

        if (route === '/config' && req.method === 'POST') {
          const body = await readBody(req)
          if (typeof body.enabled === 'boolean') config.enabled = body.enabled
          // 全局人格已移除：忽略外部的 includeGlobal 写入。
    config.includeGlobal = false
          if (typeof body.projectPersonaEnabled === 'boolean') config.projectPersonaEnabled = body.projectPersonaEnabled
          if (typeof body.showInSettings === 'boolean') config.showInSettings = body.showInSettings
          if (Array.isArray(body.localNames)) {
            const names = sanitizeLocalNames(body.localNames)
            config.localNames = names !== null ? names : DEFAULT_CONFIG.localNames
          }
          await persistConfig()
          return sendJson(res, 200, { ok: true, config: { ...config } })
        }

        if (route === '/open' && req.method === 'POST') {
          const body = await readBody(req)
          if (/^\\\\/.test(String(body.cwd ?? '')) || /^\\\\/.test(String(body.path ?? ''))) {
            throw Object.assign(new Error('不允许 UNC 路径'), { status: 400 })
          }
          const scope = String(body.scope ?? 'global')
          let target = ''
          if (scope === 'global') {
            return sendJson(res, 410, { error: '全局人格已移除；只支持项目人格' })
          } else if (scope === 'project') {
            const cwd = String(body.cwd ?? '').trim()
            if (cwd === '') throw Object.assign(new Error('缺少 cwd'), { status: 400 })
            const kind = String(body.kind ?? 'stored')
            if (kind === 'local') {
              if (!path.isAbsolute(cwd)) throw Object.assign(new Error('项目目录必须是绝对路径'), { status: 400 })
              try {
                const st = await fs.stat(cwd)
                if (!st.isDirectory()) throw new Error('not dir')
              } catch {
                throw Object.assign(new Error('目标目录不存在'), { status: 400 })
              }
              target = path.join(cwd, config.localNames[0] || DEFAULT_CONFIG.localNames[0])
              if (readTextFile(target) === null) writeTextFile(target, buildTemplate('project', displayNameFor(cwd)))
            } else {
              target = slugFor(cwd).path
              if (readTextFile(target) === null) writeTextFile(target, buildTemplate('project', displayNameFor(cwd)))
            }
          } else if (scope === 'template') {
            const id = String(body.id ?? '').trim().replace(/[^0-9a-zA-Z\u4e00-\u9fa5._-]/g, '')
            target = path.join(agentsRoot(), 'templates', `${id}.md`)
          } else if (scope === 'dir') {
            target = projectsDir()
          } else {
            throw Object.assign(new Error(`未知 scope: ${scope}`), { status: 400 })
          }
          try {
            await openInFileManager(target)
            return sendJson(res, 200, { opened: target })
          } catch (error) {
            return sendJson(res, 500, { error: `无法打开文件管理器：${String((error && error.message) || error)}` })
          }
        }

        // 项目/会话两级登记：设置页用它把「当前会话」之外的会话也拉进来
        if (route === '/register' && req.method === 'POST') {
          const body = await readBody(req)
          const cwd = String(body.cwd ?? '').trim()
          if (cwd === '') throw Object.assign(new Error('缺少 cwd'), { status: 400 })
          const registry = registerProject(cwd, { active: body.active === true })
          return sendJson(res, 200, { ok: true, registry, slug: slugFor(cwd) })
        }

        // 系统「选择文件夹」：让任意目录都能成为项目人格的归属
        if (route === '/pick' && req.method === 'POST') {
          try {
            const picked = await pickFolder()
            if (picked === '') return sendJson(res, 200, { picked: '', cancelled: true })
            registerProject(picked, { active: false })
            return sendJson(res, 200, { picked, cancelled: false, slug: slugFor(picked) })
          } catch (error) {
            return sendJson(res, 500, { error: `打不开系统文件夹选择器：${String((error && error.message) || error)}；可以直接把路径粘到输入框里。` })
          }
        }

        // ---- QQ 网关联动 ------------------------------------------------
        // 网关（@tencent-connect/dsh-qqbot）只有在**本进程**里跑，才能和网页
        // 共享同一个 live agent：QQ 消息进这个对话、这个对话的回复再发回 QQ。
        // 绑定关系落在网关自己的 prefs（~/.dsh-qqbot/model-prefs.json）里。
        // ---- 按 QQ 会话分开的人格 / 模型（2026-11-07）----
        if (route === '/chats' && req.method === 'GET') {
          syncChatRegistry()
          const roster = await listDshPresets(ctx)
          const savedDefaultPreset = readCompanionPreset().agentPreset
          const providers = (() => {
            try {
              const list = typeof ctx.llm?.listProviders === 'function' ? ctx.llm.listProviders() : []
              return (Array.isArray(list) ? list : []).map((p) => ({ id: p.id ?? p.provider ?? p.name ?? '', label: p.label ?? p.name ?? p.id ?? '' }))
            } catch { return [] }
          })()
          const models = {}
          for (const p of providers) {
            try {
              const list = await (typeof ctx.llm?.listModels === 'function' ? ctx.llm.listModels(p.id) : [])
              models[p.id] = (Array.isArray(list) ? list : []).map((m) => ({ id: m.id ?? m.model ?? '', label: m.label ?? m.name ?? m.id ?? '' }))
            } catch { models[p.id] = [] }
          }
          return sendJson(res, 200, {
            enabled: config.chatPersonaEnabled !== false,
            modelEnabled: config.chatModelEnabled !== false,
            dshVersion: roster.dshVersion || '',
            presetEra: roster.presetEra || '',
            defaultPreset: resolveFallbackPreset(roster),
            savedDefaultPreset,
            effectiveDefaultPreset: resolveEffectiveDefaultPreset(roster, savedDefaultPreset),
            unavailable: roster.unavailable || {},
            presets: roster.presets,
            chats: enrichChatRows(ctx, roster, savedDefaultPreset),
            models: listChatModels(),
            workspaces: (() => { try { return listWorkspaces() } catch { return [] } })(),
            providers,
            providerModels: models,
            dedupe: {},
          })
        }
        if (route === '/chats/persona' && req.method === 'POST') {
          const body = await readBody(req)
          const peerKey = String(body.peerKey || '')
          if (typeof body.text !== 'string') throw Object.assign(new Error('缺少 text'), { status: 400 })
          const saved = saveChatPersona(peerKey, body.text)
          const roster = await listDshPresets(ctx)
          return sendJson(res, 200, { ok: true, ...saved, chats: enrichChatRows(ctx, roster) })
        }
        if (route === '/chats/persona/delete' && req.method === 'POST') {
          const body = await readBody(req)
          const removed = removeChatPersona(String(body.peerKey || ''))
          const roster = await listDshPresets(ctx)
          return sendJson(res, 200, { ...removed, chats: enrichChatRows(ctx, roster) })
        }
        if (route === '/chats/workspace' && req.method === 'POST') {
          const body = await readBody(req)
          const peerKey = String(body.peerKey || '')
          const before = chatWorkspaceOf(peerKey)
          const saved = saveChatWorkspace(peerKey, String(body.cwd || ''))
          // 只写文件不够：已经存在的 QQ 会话还是会 resume 回旧目录。
          // 让网关把会话 fork / 重建到新工作区，下一次消息就落在这里。
          // 值没变就不折腾会话（避免同一个工作区被反复重建）。
          const applied = saved.cwd === before ? { ok: true, unchanged: true } : await resetQqPeerSession(ctx, peerKey)
          const roster = await listDshPresets(ctx)
          return sendJson(res, 200, {
            ...saved,
            applied,
            chats: enrichChatRows(ctx, roster),
          })
        }
        if (route === '/chats/preset' && req.method === 'POST') {
          const body = await readBody(req)
          const peerKey = String(body.peerKey || '').trim()
          if (parsePeerKey(peerKey) === null) throw Object.assign(new Error('非法或缺少 peerKey'), { status: 400 })
          const wanted = String(body.agentPreset ?? '').trim()
          if (wanted !== '' && !isValidPresetId(wanted)) {
            throw Object.assign(new Error(`非法的模式 ID：${wanted.slice(0, 64)}`), { status: 400 })
          }
          const roster = await listDshPresets(ctx)
          if (wanted !== '' && roster.supported) {
            const found = roster.presets.find((p) => p.id === wanted)
            if (!found) {
              if (roster.unavailable && Object.hasOwn(roster.unavailable, wanted)) {
                const name = roster.unavailable[wanted]?.label || wanted
                throw Object.assign(new Error(`模式「${name}」在当前 DSH 版本默认隐藏，如需使用请先在 DSH「设置 → 会话模式 → 高级设置」中开启`), { status: 400 })
              }
              throw Object.assign(new Error(`DSH 里没有模式：${wanted}`), { status: 400 })
            }
            if (found.broken) throw Object.assign(new Error(`模式 ${wanted} 加载失败：${found.broken}`), { status: 400 })
          }
          const saved = saveChatPreset(peerKey, wanted)
          const sync = await syncQqPresetOverride(ctx, peerKey, saved.agentPreset)
          const savedDefaultPreset = readCompanionPreset().agentPreset
          return sendJson(res, 200, {
            ok: true,
            peerKey,
            agentPreset: saved.agentPreset,
            effectiveAgentPreset: resolveEffectivePeerPreset(peerKey, roster, savedDefaultPreset),
            synced: sync.ok,
            via: sync.via,
            chats: enrichChatRows(ctx, roster, savedDefaultPreset),
          })
        }
        if (route === '/chats/new-session' && req.method === 'POST') {
          const body = await readBody(req)
          const peerKey = String(body.peerKey ?? '').trim()
          if (peerKey !== '' && parsePeerKey(peerKey) === null) {
            throw Object.assign(new Error(`不是合法的 QQ peer key：${peerKey}`), { status: 400 })
          }
          const roster = await listDshPresets(ctx)
          const savedDefaultPreset = readCompanionPreset().agentPreset
          const requestedPreset = String(body.agentPreset ?? '').trim()
          let targetPreset = ''
          if (requestedPreset !== '') {
            if (!isValidPresetId(requestedPreset)) {
              throw Object.assign(new Error(`非法的模式 ID：${requestedPreset.slice(0, 64)}`), { status: 400 })
            }
            if (roster.supported) {
              const found = roster.presets.find((p) => p.id === requestedPreset)
              if (!found) {
                if (roster.unavailable && Object.hasOwn(roster.unavailable, requestedPreset)) {
                  const name = roster.unavailable[requestedPreset]?.label || requestedPreset
                  throw Object.assign(new Error(`模式「${name}」在当前 DSH 版本默认隐藏，如需使用请先在 DSH「设置 → 会话模式 → 高级设置」中开启`), { status: 400 })
                }
                throw Object.assign(new Error(`DSH 里没有模式：${requestedPreset}`), { status: 400 })
              }
              if (found.broken) throw Object.assign(new Error(`模式 ${requestedPreset} 加载失败：${found.broken}`), { status: 400 })
            }
            targetPreset = requestedPreset
          } else {
            targetPreset = peerKey !== ''
              ? resolveEffectivePeerPreset(peerKey, roster, savedDefaultPreset)
              : resolveEffectiveDefaultPreset(roster, savedDefaultPreset)
          }

          const requestedWorkspaceId = String(body.workspaceId ?? '').trim()
          const requestedCwd = String(body.cwd ?? '').trim()
          if (requestedCwd !== '') {
            if (/^\\\\/.test(requestedCwd) || /[\r\n\0]/.test(requestedCwd) || !path.isAbsolute(requestedCwd)) {
              throw Object.assign(new Error('cwd 必须是合法的绝对路径'), { status: 400 })
            }
          }
          const created = await createDshSessionForChat(ctx, {
            peerKey,
            cwd: requestedCwd,
            workspaceId: requestedWorkspaceId,
            agentPreset: targetPreset,
            roster,
          })

          let boundResult = null
          if (peerKey !== '') {
            const perPeerModel = readChatModels()[peerKey]
            const modelPick = (perPeerModel && perPeerModel.provider && perPeerModel.model)
              ? perPeerModel
              : globalModel()
            if (modelPick) applySessionModelNow(ctx, created.sessionId, modelPick)
            boundResult = await bindQqPeer(ctx, {
              peerKey,
              sessionId: created.sessionId,
              cwd: created.cwd,
            })
          }

          return sendJson(res, 200, {
            ok: true,
            sessionId: created.sessionId,
            agentPreset: created.agentPreset,
            cwd: created.cwd,
            bound: peerKey !== '',
            ...(peerKey !== '' ? {
              peerKey,
              previousSessionId: boundResult.previousSessionId,
              reload: boundResult.reload?.ok === true,
              reloadDetail: boundResult.reload,
              qq: qqStatus(ctx, roster),
              chats: enrichChatRows(ctx, roster, savedDefaultPreset),
            } : {}),
          })
        }
        if (route === '/chats/model' && req.method === 'POST') {
          const body = await readBody(req)
          const peerKey = String(body.peerKey || '')
          const provider = String(body.provider || '').trim()
          const model = String(body.model || '').trim()
          // 先确认这个模型 DSH 里真有：选错了别默默存下、到对话时才静默退回默认
          const known = await knownModel(ctx, provider, model)
          if (known === false) throw Object.assign(new Error(`DSH 里没有模型 ${provider}/${model}（provider 没启用或模型名不对）`), { status: 400 })
          const saved = saveChatModel(peerKey, { provider, model, reasoningEffort: body.reasoningEffort })
          // 1) 与运行中 QQ 网关 ModelResolver 同步 per-peer 覆盖（避免直写磁盘被内存 PrefsStore 覆写/复活）
          const sync = await syncQqModelOverride(ctx, peerKey, saved.selection)
          // 2) 若网关未直接切活会话（如桌面打开的绑定会话或老版补丁），立刻对 live agent 换上
          const applied = sync.switched || applyChatModelNow(ctx, peerKey, saved.selection)
          return sendJson(res, 200, { ...saved, routed: sync.ok, applied, models: listChatModels() })
        }
        if (route === '/chats/model/delete' && req.method === 'POST') {
          const body = await readBody(req)
          const peerKey = String(body.peerKey || '')
          const removed = removeChatModel(peerKey)
          // 1) 同步清除 ModelResolver 内存与磁盘覆盖，防止旧覆盖被复活
          const sync = await syncQqModelOverride(ctx, peerKey, null)
          // 2) 删除单聊模型覆盖后，将当前活跃会话切回默认模型（网关有效默认 > QQ 全局默认 > 宿主默认）
          const fallbackRoute = sync.effectiveRoute || resolveDefaultRouteForChat(ctx)
          const reverted = sync.switched || (fallbackRoute !== null && applyChatModelNow(ctx, peerKey, fallbackRoute))
          return sendJson(res, 200, {
            ...removed,
            routed: sync.ok,
            applied: reverted,
            effectiveRoute: fallbackRoute,
            models: listChatModels(),
          })
        }
        if (route === '/qq' && req.method === 'GET') {
          const roster = await listDshPresets(ctx)
          return sendJson(res, 200, { qq: qqStatus(ctx, roster) })
        }

        if (route === '/qq/bind' && req.method === 'POST') {
          const body = await readBody(req)
          const sessionId = String(body.sessionId ?? '').trim()
          if (!/^[A-Za-z0-9._:-]{1,160}$/.test(sessionId)) {
            throw Object.assign(new Error('缺少或非法的 sessionId'), { status: 400 })
          }
          const roster = await listDshPresets(ctx)
          const status = qqStatus(ctx, roster)
          if (status.installed !== true) {
            throw Object.assign(new Error('这个 DSH 进程没有加载 QQ 网关（@tencent-connect/dsh-qqbot）——先把网关装进网页 profile 并重启，再来绑定。'), { status: 409 })
          }
          const peers = Array.isArray(status.peers) ? status.peers : []
          let peerKey = String(body.peerKey ?? '').trim()
          if (peerKey === '') {
            const c2c = peers.filter((p) => p.scope === 'c2c')
            if (c2c.length === 1) {
              peerKey = c2c[0].key
            } else if (c2c.length === 0) {
              throw Object.assign(new Error('还没有记录到你的 QQ 账号：先在 QQ 里给机器人发一条消息（或发 /new），让网关把账号落盘，再回来绑定。'), { status: 409 })
            } else {
              throw Object.assign(new Error('有多个 QQ 私聊账号，请在界面上指定要绑定的那一个。'), { status: 409 })
            }
          }
          const info = parsePeerKey(peerKey)
          if (info === null) throw Object.assign(new Error(`不是合法的 QQ peer key：${peerKey}`), { status: 400 })
          const result = await bindQqPeer(ctx, { peerKey: info.key, sessionId, cwd: String(body.cwd ?? '').trim() })
          return sendJson(res, 200, {
            ok: result.reload.ok === true,
            bound: true,
            peerKey,
            sessionId,
            previousSessionId: result.previousSessionId,
            reload: result.reload,
            qq: qqStatus(ctx, roster),
          })
        }

        if (route === '/qq/unbind' && req.method === 'POST') {
          const body = await readBody(req)
          const roster = await listDshPresets(ctx)
          const status = qqStatus(ctx, roster)
          let peerKey = String(body.peerKey ?? '').trim()
          if (peerKey === '') {
            const bound = (Array.isArray(status.peers) ? status.peers : []).filter((p) => p.binding !== null && p.binding !== undefined)
            if (bound.length === 1) {
              peerKey = bound[0].key
            } else if (bound.length === 0) {
              return sendJson(res, 200, { ok: true, unbound: false, reason: 'not-bound', qq: status })
            } else {
              throw Object.assign(new Error('有多条绑定，请指定要解除的那一个。'), { status: 400 })
            }
          }
          if (parsePeerKey(peerKey) === null) throw Object.assign(new Error(`不是合法的 QQ peer key：${peerKey}`), { status: 400 })
          const result = await unbindQqPeer(ctx, peerKey)
          return sendJson(res, 200, {
            ok: result.reload.ok === true,
            unbound: result.record !== null,
            peerKey,
            restoredSessionId: result.restoredSessionId,
            reload: result.reload,
            qq: qqStatus(ctx, roster),
          })
        }

        return sendJson(res, 404, { error: `未知接口: ${route}` })
      } catch (error) {
        const status = typeof error?.status === 'number' ? error.status : 500
        return sendJson(res, status, { error: String((error && error.message) || error) })
      }
    },
  }
  // 注册绑在 ctx.effect 上：插件重载/禁用时自动摘掉路由，否则 webserver 会以
  // "duplicate prefix route" 拒绝下一次注册。
  const attachApi = (target) => { target.effect(() => target.webServer.register(apiRoute)) }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], attachApi)
  } else if (ctx.webServer !== undefined && ctx.webServer !== null) {
    // 测试替身没有 inject，只挂了属性：直接挂，保持断言可以观察路由
    attachApi(ctx)
  }

  ctx.logger?.info?.(`AGENT.md 人格配置：${config.enabled ? '开' : '关'}（全局 ${globalPath()}；项目目录 ${projectsDir()}）`)
}

/** 供测试使用：把配置重置为默认（不落盘）。 */
export function __resetConfigForTest() {
  config = { ...DEFAULT_CONFIG }
}

// global removed 1793149026


/** provider/model 在 DSH 里存在吗？true/false；查不了（老宿主）返回 null，不拦。 */
async function knownModel(ctx, provider, model) {
  if (!provider || !model) return false
  try {
    const llm = typeof ctx.get === 'function' ? ctx.get('llm') : null
    if (!llm || typeof llm.listModels !== 'function') return null
    const list = await llm.listModels(provider)
    return Array.isArray(list) ? list.some((m) => (m && (m.id || m.model)) === model) : null
  } catch {
    return false
  }
}

/** 解析 QQ 会话回退默认模型：先 QQ 默认模型(companion-model.json)，再宿主 agentDefaultModel。 */
function resolveDefaultRouteForChat(ctx) {
  const qqDefault = globalModel()
  if (qqDefault !== null) return qqDefault
  try {
    const adm = typeof ctx?.get === 'function' ? ctx.get('agentDefaultModel') : ctx?.agentDefaultModel
    const sel = adm && typeof adm.currentSelection === 'function' ? adm.currentSelection() : null
    const provider = String(sel?.provider || '').trim()
    const model = String(sel?.model || '').trim()
    if (provider && model) {
      const reasoningEffort = String(sel?.reasoningEffort || '').trim()
      return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
    }
  } catch { /* ignore */ }
  return null
}

/** 给这个 QQ 聊天正在用的对话立刻换模型；返回是否换上了。 */
function applyChatModelNow(ctx, peerKey, selection) {
  try {
    const row = readQqPeers()[peerKey]
    const bound = readBindings().find((b) => b.peerKey === peerKey)
    // 网关还没写过 qq-peers.json 时，退回绑定记录 / 网关自己的 sessionIds，别让「立刻切换」白点
    const sessionId = (row && row.current) || (bound && bound.sessionId) || readQqSessions()[peerKey] || ''
    let agents = null
    try { agents = typeof ctx.get === 'function' ? ctx.get('agents') : null } catch { agents = null }
    if (!agents) { try { agents = ctx.agents || null } catch { agents = null } }
    const agent = sessionId && agents && typeof agents.get === 'function' ? agents.get(sessionId) : null
    if (!agent || !agent.model || typeof agent.model.select !== 'function') return false
    const pick = selection && selection.provider ? selection : null
    if (!pick) return false
    agent.model.select(pick.reasoningEffort ? { provider: pick.provider, model: pick.model, reasoningEffort: pick.reasoningEffort } : { provider: pick.provider, model: pick.model })
    return true
  } catch (error) {
    console.warn('[agent-md] 立即切换会话模型失败：' + String((error && error.message) || error))
    return false
  }
}

/** 对指定 sessionId 的活跃 agent 立即应用模型选择；返回是否成功。 */
function applySessionModelNow(ctx, sessionId, selection) {
  try {
    if (!sessionId || !selection || !selection.provider || !selection.model) return false
    let agents = null
    try { agents = typeof ctx.get === 'function' ? ctx.get('agents') : null } catch { agents = null }
    if (!agents) { try { agents = ctx.agents || null } catch { agents = null } }
    const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : null
    if (!agent || !agent.model || typeof agent.model.select !== 'function') return false
    agent.model.select(selection.reasoningEffort
      ? { provider: selection.provider, model: selection.model, reasoningEffort: selection.reasoningEffort }
      : { provider: selection.provider, model: selection.model })
    return true
  } catch {
    return false
  }
}

/** 给 listChats() 补上工作区、模式覆盖、生效模式与活跃会话模式。 */
function enrichChatRows(ctx, roster = null, savedDefaultPreset = readCompanionPreset().agentPreset) {
  const prefs = readQqPrefs()
  return listChats().map((c) => {
    const override = chatPresetOf(c.peerKey) || (typeof prefs.presets[c.peerKey] === 'string' ? prefs.presets[c.peerKey].trim() : '')
    const overrideUsable = override !== '' && (!roster || roster.supported !== true || (Array.isArray(roster.presets) && roster.presets.some((p) => p.id === override && !p.broken)))
    const effectiveAgentPreset = overrideUsable
      ? override
      : resolveEffectivePeerPreset(c.peerKey, roster, savedDefaultPreset)
    return {
      ...c,
      cwd: chatWorkspaceOf(c.peerKey),
      agentPreset: override,
      effectiveAgentPreset,
      sessionAgentPreset: sessionPresetOf(ctx, c.sessionId),
    }
  })
}

/** 读宿主 Workspace 实体的目录路径（兼容 DSH 0.2/0.3 ws.path 与 DSH 0.4+ environments.mainDirectory）。 */
function workspaceEntityPath(registry, ws) {
  if (!ws || typeof ws !== 'object') return ''
  if (typeof ws.path === 'string' && ws.path.trim() !== '') return ws.path.trim()
  if (typeof ws.defaultEnvironmentId === 'string' && ws.defaultEnvironmentId !== '' && registry?.environments?.mainDirectory) {
    try {
      const dir = registry.environments.mainDirectory(ws.defaultEnvironmentId)
      if (typeof dir === 'string' && dir.trim() !== '') return dir.trim()
    } catch { /* ignore */ }
  }
  return ''
}

/**
 * 按指定 DSH 模式（agentPreset）与工作区/目录创建一个全新会话：
 *   1. 优先走宿主 `sessionController.create({ workspaceId | cwd, agentPreset })`（Web/Desktop）；
 *   2. 缺失 sessionController 时（如 headless）退回 `agents.create` + `agentPresets.mount`。
 */
async function createDshSessionForChat(ctx, { peerKey = '', cwd = '', workspaceId = '', agentPreset = '', roster = null } = {}) {
  const registry = (() => {
    try { return (typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : ctx.workspaceRegistry) || null } catch { return null }
  })()

  let resolvedWorkspaceId = ''
  let resolvedCwd = String(cwd || '').trim()

  if (workspaceId) {
    let ws = null
    if (registry && typeof registry.get === 'function') {
      try { ws = registry.get(workspaceId) || null } catch { ws = null }
    }
    if (!ws && registry && typeof registry.list === 'function') {
      try {
        ws = (registry.list() || []).find((item) => item && String(item.id || '') === workspaceId) || null
      } catch { ws = null }
    }
    if (ws) {
      resolvedWorkspaceId = String(ws.id || workspaceId)
      const wsPath = workspaceEntityPath(registry, ws)
      if (wsPath !== '') resolvedCwd = wsPath
    } else if (!registry || (typeof registry.get !== 'function' && typeof registry.list !== 'function')) {
      // 宿主未暴露 workspaceRegistry 时原样透传 workspaceId 给 sessionController.create
      resolvedWorkspaceId = workspaceId
    }
  }

  if (resolvedCwd === '' && peerKey !== '') {
    resolvedCwd = chatWorkspaceOf(peerKey) || qqStatus(ctx, roster).gatewayCwd || ''
  }
  if (resolvedCwd === '') {
    const existing = listWorkspaces()
    resolvedCwd = (existing[0] && existing[0].cwd) || process.cwd()
  }

  // 若未传 workspaceId，尽量匹配或创建对应工作区，让新会话立刻出现在 DSH 左侧工作区列表中
  if (resolvedWorkspaceId === '' && resolvedCwd !== '' && registry) {
    const wantKey = normalizePathKey(resolvedCwd)
    if (typeof registry.list === 'function') {
      try {
        for (const ws of registry.list() || []) {
          const wsPath = workspaceEntityPath(registry, ws)
          if (wsPath && normalizePathKey(wsPath) === wantKey) {
            resolvedWorkspaceId = String(ws.id || '')
            resolvedCwd = wsPath
            break
          }
        }
      } catch { /* ignore */ }
    }
    if (resolvedWorkspaceId === '' && typeof registry.create === 'function') {
      try {
        await fs.mkdir(resolvedCwd, { recursive: true })
        const createdWs = await registry.create(resolvedCwd)
        if (createdWs && createdWs.id) resolvedWorkspaceId = String(createdWs.id)
      } catch { /* 建工作区失败不阻断，直接用 cwd 建会话 */ }
    }
  }

  const usePreset = Boolean(roster && roster.supported && agentPreset)

  // 1) 首选：sessionController.create（自动处理 workspace attach、preset resolve/mount 与持久化）
  let sessionController = null
  try { sessionController = (typeof ctx.get === 'function' ? ctx.get('sessionController') : ctx.sessionController) || null } catch { sessionController = null }
  if (sessionController && typeof sessionController.create === 'function') {
    const req = {
      ...(resolvedWorkspaceId !== '' ? { workspaceId: resolvedWorkspaceId } : { cwd: resolvedCwd }),
      ...(usePreset ? { agentPreset } : {}),
    }
    const created = await sessionController.create(req)
    return {
      sessionId: String(created.sessionId),
      agentPreset: typeof created.agentPreset === 'string' ? created.agentPreset : (usePreset ? agentPreset : ''),
      cwd: resolvedCwd,
    }
  }

  // 2) 兜底：无 sessionController 时走 agents.create + agentPresets.mount
  let agents = null
  try { agents = (typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents) || null } catch { agents = null }
  if (!agents || typeof agents.create !== 'function') {
    throw Object.assign(new Error('当前 DSH 宿主不支持创建会话（缺少 sessionController / agents 服务）'), { status: 503 })
  }
  await fs.mkdir(resolvedCwd, { recursive: true })
  const sessionId = `session-${randomUUID()}`
  let presetId = ''
  let setup = undefined
  if (usePreset) {
    const ap = (typeof ctx.get === 'function' ? ctx.get('agentPresets') : ctx.agentPresets) || null
    if (ap && typeof ap.resolve === 'function' && typeof ap.mount === 'function') {
      const resolved = await ap.resolve(agentPreset)
      if (resolved && resolved.broken) throw Object.assign(new Error(`模式 ${agentPreset} 加载失败：${resolved.broken}`), { status: 400 })
      presetId = String((resolved && resolved.id) || agentPreset)
      setup = async (agentCtx) => {
        await ap.mount(agentCtx, presetId)
      }
    }
  }
  const route = resolveDefaultRouteForChat(ctx) || { provider: 'deepseek-official', model: 'deepseek-flash' }
  await agents.create({
    sessionId,
    agentOptions: route,
    meta: {
      cwd: resolvedCwd,
      ...(presetId !== '' ? { agentPreset: presetId } : {}),
    },
    ...(setup ? { setup } : {}),
  })
  return {
    sessionId,
    agentPreset: presetId,
    cwd: resolvedCwd,
  }
}

