/**
 * qq-cards.mjs —— 把 QQ 里分享的小程序卡片（B站 分享等）翻成模型能用的文字。
 *
 * 为什么需要它（2026-10-30）：QQ 官方机器人收到小程序卡片时，`content` 只有一句
 * 「[卡片消息] 小程序 摘要: …」，真正的标题 / 跳转链接在事件的 `ark_data`（或引用里的
 * `msg_elements[].ark_data`）里。QQ 网关只把 `content` 交给模型，于是链接被整个丢掉。
 *
 * 这里只做三件事：从卡片里找 B站 链接 / BV 号；把 b23.tv 短链解开成视频地址
 * （只跟随 B站 自己的域名）；拼一段补充文字。网关补丁在访问控制之后调用它。
 * 卡片字段官方没给 B站 的样例，所以每张卡片都留一份到本机（不含 QQ openid），方便核对。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const SHORT_HOSTS = /^(b23\.tv|bili2233\.cn|bili22\.cn|bili33\.cn|bili23\.cn)$/i
const BILI_HOSTS = /(^|\.)bilibili\.com$/i
const BV_RE = /\b(BV1[0-9A-Za-z]{9})\b/
const AV_RE = /(?:^|[^A-Za-z0-9])av(\d{3,12})(?![0-9])/i
const URL_RE = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/gi
const MAX_TEXT = 200

const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'

/** 深度收集卡片里的所有字符串（字段名一起带上，方便挑标题）。 */
function collectStrings(value, out, key = '', depth = 0) {
  if (depth > 6 || out.length > 400 || value === null || value === undefined) return out
  if (typeof value === 'string') {
    // 有的字段本身是 JSON 字符串（老的 ark meta 就是这样）
    const trimmed = value.trim()
    if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && trimmed.length < 20000) {
      try { collectStrings(JSON.parse(trimmed), out, key, depth + 1); return out } catch { /* 不是 JSON */ }
    }
    out.push({ key: String(key).toLowerCase(), value })
    return out
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      // [{ key: 'title', value: '…' }] 这种 kv 列表
      if (item && typeof item === 'object' && typeof item.key === 'string' && 'value' in item) collectStrings(item.value, out, item.key, depth + 1)
      else collectStrings(item, out, key, depth + 1)
    }
    return out
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) collectStrings(v, out, k, depth + 1)
  }
  return out
}

/**
 * 收集一条消息里所有「可能是卡片」的载荷。
 *
 * QQ 官方事件里**没有** ark_data 这个字段（SDK 类型只有 content / msg_elements / attachments /
 * message_scene.ext）。卡片信息可能出现在这些地方，所以全部收进来：
 *   - message.raw.ark_data / raw.ark（老样例 / 未来字段）
 *   - message_scene.ext[]（QQ 把分享场景的扩展信息放这里，常常就是 b23 链接）
 *   - msg_elements[].content、attachments[].url
 */
export function findArks(message) {
  const raw = message && typeof message === 'object' ? (message.raw || {}) : {}
  const arks = []
  if (raw.ark_data) arks.push(raw.ark_data)
  if (raw.ark) arks.push(raw.ark)
  const elements = Array.isArray(message && message.msgElements) ? message.msgElements
    : (Array.isArray(raw.msg_elements) ? raw.msg_elements : [])
  for (const el of elements) {
    if (el && el.ark_data) arks.push(el.ark_data)
    if (el && el.ark) arks.push(el.ark)
  }
  return arks
}

/**
 * 把一条消息里所有「可能带链接的文本」摊平：正文、场景扩展、元素、附件地址。
 * 不挑形状 —— 只要有 URL / BV 就捞出来。
 */
export function collectSources(message) {
  const out = []
  const push = (v, where) => {
    if (typeof v === 'string' && v.trim() !== '') out.push({ where, value: v })
  }
  const raw = message && typeof message === 'object' ? (message.raw || {}) : {}
  push(message && message.content, 'content')
  push(raw.content, 'raw.content')
  const scenes = []
  if (raw.message_scene && typeof raw.message_scene === 'object') scenes.push(raw.message_scene)
  if (message && message.messageScene && typeof message.messageScene === 'object') scenes.push(message.messageScene)
  for (const scene of scenes) {
    if (Array.isArray(scene.ext)) for (const e of scene.ext) push(e, 'message_scene.ext')
    push(scene.source, 'message_scene.source')
  }
  const elements = Array.isArray(message && message.msgElements) ? message.msgElements
    : (Array.isArray(raw.msg_elements) ? raw.msg_elements : [])
  for (const el of elements) {
    if (!el || typeof el !== 'object') continue
    push(el.content, 'msg_elements.content')
    for (const a of Array.isArray(el.attachments) ? el.attachments : []) {
      if (a && typeof a === 'object') { push(a.url, 'attachment.url'); push(a.voice_wav_url, 'attachment.voice') }
    }
  }
  for (const a of Array.isArray(raw.attachments) ? raw.attachments : []) {
    if (a && typeof a === 'object') push(a.url, 'attachment.url')
  }
  return out
}

function cleanUrl(u) {
  let s = String(u).replace(/&amp;/g, '&').replace(/[.,!?;:'"]+$/, '')
  while (s.endsWith(')') && (s.match(/\(/g) || []).length < (s.match(/\)/g) || []).length) s = s.slice(0, -1)
  while (s.endsWith(']') && (s.match(/\[/g) || []).length < (s.match(/\]/g) || []).length) s = s.slice(0, -1)
  return s
}

/** 从一张卡片里挑出标题 / 描述 / 来源 / 所有链接 / BV。 */
export function parseArk(ark) {
  const strings = collectStrings(ark, [])
  const pick = (...keys) => {
    for (const k of keys) {
      const hit = strings.find((s) => s.key === k && s.value.trim() !== '')
      if (hit) return hit.value.trim()
    }
    return ''
  }
  const urls = []
  let bvid = ''
  let aid = ''
  for (const { value } of strings) {
    for (const m of value.matchAll(URL_RE)) urls.push(cleanUrl(m[0]))
    if (!bvid) { const b = value.match(BV_RE); if (b) bvid = b[1] }
    if (!aid) { const a = value.match(AV_RE); if (a && /bilibili|av/i.test(value)) aid = a[1] }
  }
  const source = pick('source', 'tag', 'app', 'appname', 'title_source', 'host_name')
  const desc = pick('desc', 'description', 'summary')
  // 老式卡片的 title 是 App 名（「哔哩哔哩」），真正的视频标题在 desc 里
  let title = pick('title', 'desc', 'prompt', 'summary')
  if (/^(哔哩哔哩|bilibili|b站)$/i.test(title) && desc && desc !== title) title = desc
  const prompt = pick('prompt')
  const type = pick('ark_type', 'app', 'view')
  const isBili = /哔哩哔哩|bilibili|b站|b23\.tv|bili2233/i.test([source, title, prompt, type, ...urls].join(' ')) || Boolean(bvid)
  return { title, desc, source, prompt, type, urls: [...new Set(urls)], bvid, aid, isBili }
}

function videoUrlFrom(text) {
  const s = String(text || '')
  const bv = s.match(BV_RE)
  if (bv) {
    const part = s.match(/[?&]p=(\d{1,4})\b/)
    return 'https://www.bilibili.com/video/' + bv[1] + (part && part[1] !== '1' ? '?p=' + part[1] : '')
  }
  const ep = s.match(/bilibili\.com\/bangumi\/play\/((?:ep|ss)\d+)/i)
  if (ep) return 'https://www.bilibili.com/bangumi/play/' + ep[1]
  const av = s.match(/bilibili\.com\/video\/av(\d+)/i)
  if (av) return 'https://www.bilibili.com/video/av' + av[1]
  return ''
}

/**
 * 解开 b23.tv 这类短链：只跟随 B站 自己的域名，最多 5 跳，每跳 8 秒。
 * 不在白名单里的域名一律不访问（防止卡片被用来让机器人访问任意地址）。
 */
export async function resolveShortLink(url, { fetchImpl = fetch } = {}) {
  let current = url
  for (let hop = 0; hop < 5; hop++) {
    let parsed
    try { parsed = new URL(current) } catch { return '' }
    if (!/^https?:$/.test(parsed.protocol)) return ''
    const direct = videoUrlFrom(current)
    if (direct && BILI_HOSTS.test(parsed.hostname)) return direct
    if (!SHORT_HOSTS.test(parsed.hostname) && !BILI_HOSTS.test(parsed.hostname)) return ''
    let res
    try {
      res = await fetchImpl(current, { method: 'GET', redirect: 'manual', headers: { 'user-agent': MOBILE_UA }, signal: AbortSignal.timeout(8000) })
    } catch {
      return ''
    }
    const location = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : ''
    try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel() } catch { /* ignore */ }
    if (!location || res.status < 300 || res.status >= 400) return ''
    try {
      current = new URL(location, current).toString()
    } catch {
      return ''
    }
  }
  return videoUrlFrom(current)
}

/** 找出一张卡片对应的 B站 视频地址；找不到返回 ''。 */
export async function biliUrlFromCard(card, opts = {}) {
  if (card.bvid) return 'https://www.bilibili.com/video/' + card.bvid
  for (const u of card.urls) {
    const direct = videoUrlFrom(u)
    if (direct) return direct
  }
  for (const u of card.urls) {
    let host = ''
    try { host = new URL(u).hostname } catch { continue }
    if (SHORT_HOSTS.test(host) || BILI_HOSTS.test(host)) {
      const resolved = await resolveShortLink(u, opts)
      if (resolved) return resolved
    }
  }
  if (card.aid) return 'https://www.bilibili.com/video/av' + card.aid
  return ''
}

const clip = (s) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > MAX_TEXT ? t.slice(0, MAX_TEXT) + '…' : t
}

/**
 * 主入口：给网关中间件用。返回要追加到消息正文里的文字；没有卡片返回 null。
 * @param {object} message  qqbot SDK 的 message（含 raw / msgElements / content）
 * @param {{ storyboard?: boolean, captureFile?: string, fetchImpl?: Function, now?: () => string }} opts
 */
export async function expandCards(message, opts = {}) {
  const contentText = String((message && message.content) || '')
  const sources = collectSources(message)
  const arks = findArks(message)
  // 群里常见的是「回复那张卡片 + @机器人」：卡片本身只在引用（msg_elements）里，正文只有一句 @
  const quotedText = sources.filter((x) => x.where === 'msg_elements.content').map((x) => x.value).join('\n')
  const CARD_RE = /\[卡片消息\]|小程序|\[分享\]|\[链接\]|ark/i
  const quoted = CARD_RE.test(quotedText)
  const cardish = CARD_RE.test(contentText) || quoted || arks.length > 0
  const isBiliCard = /哔哩哔哩|bilibili|b站|b23\.tv/i.test(contentText + '\n' + quotedText) || arks.some((a) => parseArk(a).isBili)

  // 从所有来源里捞 URL / BV（卡片正文、message_scene.ext、msg_elements…）
  const urls = []
  let bvid = ''
  const urlOf = []
  for (const { where, value } of sources) {
    for (const m of value.matchAll(URL_RE)) { const u = cleanUrl(m[0]); urls.push(u); urlOf.push({ url: u, where }) }
    if (!bvid) { const b = value.match(BV_RE); if (b) bvid = b[1] }
  }
  for (const ark of arks) {
    const card = parseArk(ark)
    for (const u of card.urls) { urls.push(u); urlOf.push({ url: u, where: 'ark' }) }
    if (!bvid && card.bvid) bvid = card.bvid
  }
  // 卡片里的封面图 / 图标地址不算「链接」：只留可能指向视频的地址
  const IMAGE_HOSTS = /(^|\.)(ugcimg\.cn|gtimg\.cn|qpic\.cn|qlogo\.cn|nt\.qq\.com\.cn|hdslb\.com)$/i
  const linkish = (u) => { try { const h = new URL(u).hostname; return !IMAGE_HOSTS.test(h) && !/\.(png|jpe?g|gif|webp)(\?|$)/i.test(u) } catch { return false } }
  const uniq = [...new Set(urls)].filter(linkish)

  if (uniq.length === 0 && bvid === '' && !cardish) return null

  const lines = []
  const results = []

  // ① 直接的 B站 地址 / BV 号：不用解短链
  let videoUrl = ''
  for (const u of uniq) {
    const direct = videoUrlFrom(u)
    if (direct) { videoUrl = direct; break }
  }
  if (videoUrl === '' && bvid !== '') videoUrl = 'https://www.bilibili.com/video/' + bvid

  // ② 短链（b23.tv 等）：解开
  if (videoUrl === '') {
    for (const item of urlOf) {
      let host = ''
      try { host = new URL(item.url).hostname } catch { continue }
      if (!SHORT_HOSTS.test(host) && !BILI_HOSTS.test(host)) continue
      const resolved = await resolveShortLink(item.url, opts)
      if (resolved) { videoUrl = resolved; break }
    }
  }

  if (videoUrl !== '') {
    const title = (() => {
      for (const ark of arks) { const t = clip(parseArk(ark).title); if (t) return t }
      return ''
    })()
    results.push({ kind: 'bili', title, url: videoUrl, sources: uniq.slice(0, 5) })
    lines.push('[QQ 分享卡片] 哔哩哔哩' + (title ? '：《' + title + '》' : '') + '\n视频链接：' + videoUrl
      + (opts.storyboard ? '\n（这是对方分享的 B站 视频；要看画面和台词，直接用 video_storyboard 打开这个链接，不需要再向对方要 BV 号。）' : ''))
  } else if (cardish) {
    // 卡片在，但真的没有链接：说清楚，别让模型去猜标题（用户选的是「只认链接，不按标题搜」）
    const title = (() => {
      for (const ark of arks) { const t = clip(parseArk(ark).title); if (t) return t }
      const m = (quotedText + '\n' + contentText).match(/title:\s*([^\n]+)/i) || (quotedText + '\n' + contentText).match(/摘要:\s*(?:\[QQ小程序\])?([^\n]+)/)
      return m ? clip(m[1]) : ''
    })()
    results.push({ kind: 'card-no-link', bili: isBiliCard, quoted, title, sources: uniq.slice(0, 5), where: sources.map((x) => x.where) })
    lines.push('[QQ 分享卡片]' + (isBiliCard ? ' 哔哩哔哩' : '') + (title && !/^(哔哩哔哩|bilibili)$/i.test(title) ? '：' + title : '') + (quoted ? '（对方引用的那张）' : '')
      + '\n（QQ 发来的这张卡片里没有视频链接或 BV 号，打不开。请对方把 b23.tv 链接或 BV 号直接打字发过来；不要按标题去搜、也不要猜视频内容。）')
  }

  if (opts.captureFile && results.length > 0) {
    try {
      const safe = {
        at: typeof opts.now === 'function' ? opts.now() : new Date().toISOString(),
        msgType: message && (message.msgType ?? (message.raw && message.raw.message_type)),
        content: clip(contentText),
        sources: sources.map((x) => ({ where: x.where, value: clip(x.value) })),
        arks,
        results,
      }
      mkdirSync(dirname(opts.captureFile), { recursive: true })
      writeFileSync(opts.captureFile, JSON.stringify(safe, null, 2), { encoding: 'utf8', mode: 0o600 })
    } catch { /* 留档失败不影响消息 */ }
  }
  return lines.length ? lines.join('\n') : null
}
