/**
 * net.mjs —— 安装前的网速探测 + 镜像选择。
 *
 * 目的：装 Python 包 / 下载工具时，别在慢的外网源上干等。
 *   1. 同时对几个候选源发一个小请求，量「首字节时间 + 吞吐」；
 *   2. 按速度排序，选最快的那个；
 *   3. 结果缓存 10 分钟（同一个进程内别反复探）。
 *
 * 只用 node: 内置能力，不额外依赖。
 */

const CACHE_MS = 10 * 60_000
let cache = null

/** 测一个 URL：返回 { ok, ms, kbps, bytes, error }。只读前 ~64KB，超时就放弃。 */
export async function probe(url, { timeoutMs = 6000, maxBytes = 64 * 1024 } = {}) {
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const r = await fetch(url, { signal: controller.signal, redirect: 'follow' })
    if (!r.ok) {
      try { await r.body?.cancel?.() } catch { /* ignore */ }
      return { ok: false, ms: Date.now() - started, kbps: 0, bytes: 0, error: 'HTTP ' + r.status }
    }
    let read = 0
    if (r.body) {
      const reader = r.body.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          read += value ? value.length : 0
          if (read >= maxBytes) break
        }
      } finally {
        try { await reader.cancel() } catch { /* ignore */ }
      }
    }
    const ms = Date.now() - started
    const kbps = ms > 0 ? Math.round((read / 1024) / (ms / 1000)) : 0
    return { ok: true, ms, kbps, bytes: read }
  } catch (error) {
    return { ok: false, ms: Date.now() - started, kbps: 0, bytes: 0, error: String((error && error.message) || error) }
  } finally {
    clearTimeout(timer)
  }
}

/** PyPI 兼容镜像候选（按国内常见程度排列）。 */
export const PIP_MIRRORS = [
  { id: 'pypi', label: 'PyPI 官方', url: 'https://pypi.org/simple', foreign: true },
  { id: 'tuna', label: '清华', url: 'https://pypi.tuna.tsinghua.edu.cn/simple', foreign: false },
  { id: 'ustc', label: '中科大', url: 'https://mirrors.ustc.edu.cn/pypi/simple', foreign: false },
  { id: 'aliyun', label: '阿里云', url: 'https://mirrors.aliyun.com/pypi/simple', foreign: false },
]

/**
 * 选出最快的 PyPI 镜像。
 * 规则：国内镜像只要「能通」就优先于外网；外网明显快（>2.5 倍）时才用外网。
 * @returns {{ url: string, label: string, reason: string, results: Array<object> }}
 */
export async function pickPipMirror({ force = false, log = () => {} } = {}) {
  const now = Date.now()
  if (!force && cache && now - cache.at < CACHE_MS) return cache.value
  log('正在测网速（选一个最快的 PyPI 镜像）…')
  const results = await Promise.all(PIP_MIRRORS.map(async (m) => {
    const r = await probe(m.url + '/', { timeoutMs: 5000 })
    return { ...m, ...r }
  }))
  const dom = results.filter((r) => !r.foreign && r.ok).sort((a, b) => b.kbps - a.kbps)
  const foreign = results.filter((r) => r.foreign && r.ok).sort((a, b) => b.kbps - a.kbps)
  let chosen = null
  let reason = ''
  if (dom.length && foreign.length) {
    if (foreign[0].kbps > dom[0].kbps * 2.5) { chosen = foreign[0]; reason = '外网明显更快（' + foreign[0].kbps + ' KB/s）' }
    else { chosen = dom[0]; reason = '国内镜像优先（' + dom[0].kbps + ' KB/s）' }
  } else if (dom.length) { chosen = dom[0]; reason = '只有国内镜像可用（' + dom[0].kbps + ' KB/s）' }
  else if (foreign.length) { chosen = foreign[0]; reason = '国内镜像不通，用外网（' + foreign[0].kbps + ' KB/s）' }
  else { chosen = { url: PIP_MIRRORS[1].url, label: PIP_MIRRORS[1].label, kbps: 0 }; reason = '都测不出速度，默认清华源' }
  const value = {
    url: chosen.url,
    label: chosen.label,
    reason,
    kbps: chosen.kbps || 0,
    results: results.map((r) => ({ label: r.label, ok: r.ok, ms: r.ms, kbps: r.kbps })),
  }
  log('镜像：' + value.label + '（' + value.reason + '）')
  cache = { at: now, value }
  return value
}

/** 清掉缓存（换网络后想重新测时用）。 */
export function clearNetCache() { cache = null }

/** 一次性网速快照，给页面显示。 */
export async function speedSnapshot() {
  const r = await Promise.all(PIP_MIRRORS.map(async (m) => ({ label: m.label, ...(await probe(m.url + '/', { timeoutMs: 4000 })) })))
  return r
}
