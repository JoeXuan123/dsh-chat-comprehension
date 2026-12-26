/**
 * url.js — 链接的判别、白名单与归一化。**零依赖叶子**，谁都能用。
 *
 * 从 fetch.js 拆出来的：`direct-url.js` 和 `fetch.js` 都要用，放在任何一边都会成环。
 * 三个函数看起来琐碎，但每一条规则都有事故背景（见各自的注释），所以它们值得单独一个文件
 * —— 改这里的规则等于改"什么算同一条视频"，不该埋在取流代码中间。
 */

/** 是不是 http(s) 链接。其它一切（含 file://、裸路径）都按本地文件处理。 */
export function isHttpUrl(value) {
  if (typeof value !== 'string') return false;
  if (!/^https?:\/\//i.test(value.trim())) return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** IPv4 保留/内网网段：[基址, 前缀长度]。 */
const V4_BLOCKS = [
  [0x00000000, 8], [0x0a000000, 8], [0x64400000, 10], [0x7f000000, 8],
  [0xa9fe0000, 16], [0xac100000, 12], [0xc0000000, 24], [0xc0000200, 24],
  [0xc0586300, 24], [0xc0a80000, 16], [0xc6120000, 15], [0xc6336400, 24],
  [0xcb007100, 24], [0xe0000000, 4], [0xf0000000, 4],
]

/** 单标签/本机域名：公网不会用这些名字。 */
const PRIVATE_NAME = [
  /^localhost$/i, /\.localhost$/i, /\.local$/i, /\.internal$/i, /\.home\.arpa$/i,
]

/** 去掉方括号与尾随点，再转小写；`localhost.` 与 `[::1]` 都要能识别。 */
export function normalizeHost(hostname) {
  return String(hostname).trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
}

function v4IsPrivate(ip) {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const n = ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
  return V4_BLOCKS.some(([base, bits]) => (n >>> (32 - bits)) === (base >>> (32 - bits)))
}

/** 把 v6 地址展开成 8 个 16 位组；支持 `::` 与带点分尾的映射地址。 */
export function expandV6(raw) {
  let ip = normalizeHost(raw).replace(/%.*$/, '')
  if (!ip) return null
  const tail = ip.match(/:(\d+\.\d+\.\d+\.\d+)$/)
  if (tail) {
    const oct = tail[1].split('.').map(Number)
    if (oct.length !== 4 || oct.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
    const hi = ((oct[0] << 8) | oct[1]).toString(16)
    const lo = ((oct[2] << 8) | oct[3]).toString(16)
    ip = `${ip.slice(0, -tail[1].length)}${hi}:${lo}`
  }
  const parts = ip.split('::')
  if (parts.length > 2) return null
  const parsePart = (seg) => {
    if (seg === '') return []
    const items = seg.split(':')
    const nums = []
    for (const g of items) {
      if (!/^[0-9a-f]{1,4}$/i.test(g)) return null
      nums.push(parseInt(g, 16))
    }
    return nums
  }
  if (parts.length === 2) {
    const left = parsePart(parts[0])
    const right = parsePart(parts[1])
    if (!left || !right) return null
    const fill = 8 - (left.length + right.length)
    return fill < 1 ? null : [...left, ...Array(fill).fill(0), ...right]
  }
  const groups = parsePart(parts[0])
  return groups && groups.length === 8 ? groups : null
}

function v4FromPair(hi, lo) {
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`
}

function v6IsPrivate(raw) {
  const g = expandV6(raw)
  if (!g || g.some((x) => !Number.isInteger(x))) return false
  if (g.every((x) => x === 0)) return true
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true
  if ((g[0] & 0xffc0) === 0xfe80) return true
  if ((g[0] & 0xffc0) === 0xfec0) return true
  if ((g[0] & 0xfe00) === 0xfc00) return true
  if ((g[0] & 0xff00) === 0xff00) return true
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true
  // IPv4-mapped (::ffff:0:0/96) & IPv4-compatible (::/96)
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    return v4IsPrivate(v4FromPair(g[6], g[7]))
  }
  // IPv4-translated (::ffff:0:0:0/96, RFC 2765)
  if (g.slice(0, 4).every((x) => x === 0) && g[4] === 0xffff && g[5] === 0) {
    return v4IsPrivate(v4FromPair(g[6], g[7]))
  }
  // NAT64 well-known (64:ff9b::/96) & local-use (64:ff9b:1::/48)
  if (g[0] === 0x0064 && g[1] === 0xff9b) {
    if (g[2] === 1) return true
    if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return v4IsPrivate(v4FromPair(g[6], g[7]))
    }
  }
  // 6to4 (2002::/16) embedding IPv4 in g[1..2]
  if (g[0] === 0x2002) {
    return v4IsPrivate(v4FromPair(g[1], g[2]))
  }
  return false
}

/** 一个字面地址是否属于内网/保留网段。 */
export function isPrivateAddress(raw) {
  const host = normalizeHost(raw)
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return v4IsPrivate(host)
  if (host.includes(':')) return v6IsPrivate(host)
  return false
}

function hostIsPrivateLiteral(hostname) {
  const host = normalizeHost(hostname)
  if (!host) return true
  if (isPrivateAddress(host)) return true
  if (PRIVATE_NAME.some((re) => re.test(host))) return true
  if (!host.includes('.') && !host.includes(':')) return true
  return false
}

/**
 * 允许的链接：只放 http(s)，且**拒绝内网地址**。
 * 理由不是洁癖 —— yt-dlp 会把链接交给 ffmpeg，一个 169.254.169.254 就能把云元数据读出来。
 */
export function assertFetchableUrl(raw) {
  const value = String(raw).trim()
  if (!isHttpUrl(value)) {
    throw new Error('only http(s) links are fetched; for a local file pass the path directly')
  }
  const { hostname } = new URL(value)
  if (hostIsPrivateLiteral(hostname)) {
    throw new Error(`refusing to fetch a private/loopback host: ${hostname}`)
  }
  return value
}

/**
 * 在 `assertFetchableUrl` 之外，把域名解析出的每个地址再判一遍。
 * 这样 `http://evil.example/`（A 记录指向 127.0.0.1）也不会被送去 yt-dlp。
 * DNS rebinding 与 yt-dlp 自己跟随的 30x 仍在本层视野之外，属于已知残留风险。
 */
export async function assertFetchableUrlResolved(raw, { lookup } = {}) {
  const value = assertFetchableUrl(raw)
  const host = normalizeHost(new URL(value).hostname)
  if (isPrivateAddress(host)) {
    throw new Error(`refusing to fetch a private/loopback host: ${host}`)
  }
  const resolve = lookup ?? (await import('node:dns')).promises.lookup
  let addrs
  try {
    addrs = await resolve(host, { all: true, verbatim: true })
  } catch {
    return value
  }
  for (const entry of Array.isArray(addrs) ? addrs : [addrs]) {
    const addr = typeof entry === 'string' ? entry : entry?.address
    if (addr && isPrivateAddress(addr)) {
      throw new Error(`refusing to fetch ${host}: it resolves to a private host (${addr})`)
    }
  }
  return value
}

/**
 * 归一化链接，用来做缓存键。
 * 去掉站外跟踪参数（B 站会带一长串 spm_id_from），但**保留 `p`**（分P），否则不同 P 会撞同一个键。
 */
export function normalizeUrl(raw) {
  try {
    const url = new URL(String(raw).trim());
    url.hash = '';
    const drop = [];
    for (const key of url.searchParams.keys()) {
      if (/^(spm_id_from|vd_source|share_source|share_medium|share_plat|share_tag|timestamp|unique_k|from_source|from_spmid|bbid|ts)$/i.test(key)) {
        drop.push(key);
      }
    }
    for (const key of drop) url.searchParams.delete(key);
    url.hostname = url.hostname.toLowerCase();
    return url.toString();
  } catch {
    return String(raw).trim();
  }
}
