/**
 * dsh-chat-comprehension —— 浏览器半侧：主界面左侧栏一个图标 + 一整页「陪伴」。
 *
 * 页面不自己实现引擎：人格/QQ 走 dsh-agent-md 的接口，B站 走 dsh-bili-scroll 的接口，
 * 记忆走 dsh-world 的接口与 /api/companion/state。这里只负责把它们拼成一个入口。
 */
window.__ModuleLoader__.load({
  id: 'dsh-chat-comprehension',
  factory: function (require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useMemo, useCallback } = React

    const AG = '/api/agent-md'
    const BILI = '/api/bili-duty'
    const CC = '/api/companion'
    const WORLD = '/dsh-world'

    let CTX = null
    let CLIENT_CONN = null

    function service(name) {
      if (!CTX) return null
      try {
        if (typeof CTX.get === 'function') {
          const found = CTX.get(name)
          if (found !== undefined && found !== null) return found
        }
        const direct = CTX[name]
        return direct === undefined ? null : direct
      } catch {
        return null
      }
    }

    async function request(url, options) {
      const opts = options || {}
      // 自定义头：跨站网页发不出来（要先过 CORS 预检），桌面端即使来源头不一样也能证明是本页面
      const headers = { 'x-companion-client': '1', ...(opts.headers || {}) }
      const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...opts, headers })
      const text = await res.text()
      let body = null
      try { body = text === '' ? null : JSON.parse(text) } catch { body = null }
      if (!res.ok) {
        const error = new Error((body && (body.error || body.message)) || ('HTTP ' + res.status))
        error.status = res.status
        throw error
      }
      return body
    }
    const get = (url) => request(url)
    const post = (url, body) => request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    })

    // @tencent-connect/dsh-qqbot 0.5.6+ 把绑定接口迁移到宿主 /api 共享 RPC 通道（/api/dsh-qqbot/bind），
    // 旧版 0.5.3–0.5.5 用裸路由 /qqbot/im-qqbot/bind。两套协议自动探测兼容。
    const QQ_BIND_RPC_ENDPOINT = 'dsh-qqbot/bind'
    function isRouteMissingError(error) {
      if (!error) return false
      if (error.status === 404 || error.status === 405) return true
      const msg = String(error.message || error)
      return /\b404\b|not found|HTTP 404/i.test(msg)
    }
    async function qqBindRpc(method, payload = {}) {
      const conn = CLIENT_CONN || service('connection')
      if (conn && conn.rpc && typeof conn.rpc.call === 'function') {
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        const timer = controller ? setTimeout(() => controller.abort(), 10000) : null
        try {
          const result = await conn.rpc.call('/api', QQ_BIND_RPC_ENDPOINT, { method, payload }, controller ? controller.signal : undefined)
          if (result && typeof result === 'object' && 'ok' in result) {
            if (result.ok) return result.value
            const err = new Error((result.error && result.error.message) || '请求失败')
            err.rpcCode = result.error && result.error.code
            err.isRpcResponse = true
            throw err
          }
        } catch (error) {
          if (error && (error.isRpcResponse || isRouteMissingError(error))) throw error
          // connection.rpc.call 签名不兼容或暂不可用时，尝试直接 POST 信封
        } finally {
          if (timer) clearTimeout(timer)
        }
      }
      const rpcId = 'cc-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
      const resp = await post('/api/' + QQ_BIND_RPC_ENDPOINT, {
        type: 'client-request',
        rpcId,
        method: QQ_BIND_RPC_ENDPOINT,
        payload: { method, payload },
      })
      if (resp && resp.type === 'server-response' && resp.result && typeof resp.result === 'object') {
        if (resp.result.ok) return resp.result.value
        const err = new Error((resp.result.error && resp.result.error.message) || '请求失败')
        err.rpcCode = resp.result.error && resp.result.error.code
        err.isRpcResponse = true
        throw err
      }
      throw new Error('无效的 QQ 网关响应')
    }
    async function fetchQqBindState() {
      try {
        return await qqBindRpc('bind.state', {})
      } catch (error) {
        if (error && error.isRpcResponse) throw error
      }
      return await get('/qqbot/im-qqbot/bind')
    }
    async function requestQqBindRefresh() {
      try {
        return await qqBindRpc('bind.refresh', {})
      } catch (error) {
        if (error && error.isRpcResponse) throw error
      }
      return await post('/qqbot/im-qqbot/bind/refresh', {})
    }

    // 合并 /setup/plan（实时探测结果）与 /setup/status（安装进度/日志）：
    // 没点过「一键安装全部」前，/setup/status 的 steps 全是初始 pending，必须以 /setup/plan 为准，
    // 否则会出现标题显示「核心依赖全部就绪」而下面 7 项全标「未装」的矛盾。
    function resolveSetupRows(setupPlan, setupState) {
      const plan = Array.isArray(setupPlan) ? setupPlan : []
      const planById = new Map(plan.map((p) => [p.id, p]))
      const ran = Boolean(setupState && (setupState.running || setupState.startedAt || setupState.finishedAt))
      if (ran && Array.isArray(setupState.steps) && setupState.steps.length) {
        return setupState.steps.map((row) => {
          if (setupState.running) return row
          const probed = planById.get(row.id)
          if (!probed) return row
          if (probed.ok && row.state !== 'ok') {
            return { ...row, state: 'ok', detail: row.detail || '已就绪' }
          }
          if (!probed.ok && row.id !== 'net' && row.state === 'ok') {
            return { ...row, state: 'pending', detail: '' }
          }
          return row
        })
      }
      if (plan.length) {
        return plan.map((p) => ({
          id: p.id,
          label: p.label,
          required: p.required,
          optional: p.optional,
          state: p.ok ? 'ok' : (p.id === 'net' ? 'idle' : 'pending'),
          detail: p.ok ? '已就绪' : '',
        }))
      }
      return (setupState && Array.isArray(setupState.steps)) ? setupState.steps : []
    }
    function setupStepBadgeText(row, pendingLabel) {
      const state = (row && row.state) || 'pending'
      if (state === 'ok') return '就绪'
      if (state === 'running') return '安装中…'
      if (state === 'failed') return '失败'
      if (state === 'skipped') return '跳过'
      if (state === 'idle') return '待测'
      if (row && row.optional) return '可选'
      return pendingLabel || '未装'
    }

    const THEME_PRESETS = {
      'cyber-mint': {
        id: 'cyber-mint', name: '青绿浅色（默认）', desc: '浅色背景 · 青绿与品红强调色',
        dark: false, swatch: 'linear-gradient(135deg, #00d2ff, #26f0b0 52%, #ff4fd8)',
        defaults: { opacity: 0.72, blur: 22, saturate: 165, gloss: 0.68, radius: 22, glow: 0.55, fontSize: 13.5 },
      },
      'sky-glass': {
        id: 'sky-glass', name: '天蓝浅色', desc: '浅色背景 · 蓝青渐变强调色',
        dark: false, swatch: 'linear-gradient(135deg, #38bdf8, #34d399 55%, #818cf8)',
        defaults: { opacity: 0.76, blur: 24, saturate: 175, gloss: 0.75, radius: 24, glow: 0.42, fontSize: 13.5 },
      },
      'sakura-breeze': {
        id: 'sakura-breeze', name: '粉紫浅色', desc: '浅色背景 · 粉紫与青色强调色',
        dark: false, swatch: 'linear-gradient(135deg, #ff58b8, #a78bfa 50%, #22d3ee)',
        defaults: { opacity: 0.74, blur: 22, saturate: 170, gloss: 0.70, radius: 22, glow: 0.58, fontSize: 13.5 },
      },
      'neon-night': {
        id: 'neon-night', name: '深色夜空', desc: '深色背景 · 青绿与品红高亮',
        dark: true, swatch: 'linear-gradient(135deg, #0f172a, #00e5ff 52%, #ff3ed1)',
        defaults: { opacity: 0.58, blur: 24, saturate: 185, gloss: 0.55, radius: 22, glow: 0.72, fontSize: 13.5 },
      },
    }
    const DEFAULT_THEME = { preset: 'cyber-mint', ...THEME_PRESETS['cyber-mint'].defaults }

    function themeStyleVars(t) {
      const cfg = { ...DEFAULT_THEME, ...(t || {}) }
      const num = (v, def) => {
        if (v === '' || v === null || v === undefined) return def
        const n = Number(v)
        return Number.isFinite(n) ? n : def
      }
      const op = Math.max(0.25, Math.min(0.96, num(cfg.opacity, 0.72)))
      const blur = Math.max(0, Math.min(40, num(cfg.blur, 22)))
      const sat = Math.max(100, Math.min(240, num(cfg.saturate, 165)))
      const gloss = Math.max(0, Math.min(1, num(cfg.gloss, 0.68)))
      const rad = Math.max(10, Math.min(32, num(cfg.radius, 22)))
      const glow = Math.max(0, Math.min(1, num(cfg.glow, 0.55)))
      const fs = Math.max(12, Math.min(16, num(cfg.fontSize, 13.5)))
      return {
        '--lg-opacity': String(op),
        '--lg-sunken-opacity': String(Math.max(0.18, Math.min(0.88, op * 0.72))),
        '--lg-blur': blur + 'px',
        '--lg-saturate': sat + '%',
        '--lg-gloss': String(gloss),
        '--lg-radius': rad + 'px',
        '--lg-radius-xl': Math.min(36, rad + 6) + 'px',
        '--lg-radius-md': Math.max(10, Math.round(rad * 0.64)) + 'px',
        '--lg-radius-sm': Math.max(8, Math.round(rad * 0.5)) + 'px',
        '--lg-glow': String(glow),
        '--lg-font': fs + 'px',
      }
    }

    const CSS = `
      .dc-root {
        --lg-opacity: 0.72; --lg-sunken-opacity: 0.52; --lg-blur: 22px; --lg-saturate: 165%;
        --lg-gloss: 0.68; --lg-radius: 22px; --lg-radius-xl: 28px; --lg-radius-md: 14px; --lg-radius-sm: 11px;
        --lg-glow: 0.55; --lg-font: 13.5px;
        --cy-sans: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "HarmonyOS Sans SC", "Noto Sans SC", "Microsoft YaHei", system-ui, sans-serif;
        --cy-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
        /* 默认：薄荷赛博（鲜艳赛博朋克 + 小清新 + 苹果液态玻璃） */
        --cy-bg: #eef9ff;
        --cy-panel-rgb: 255, 255, 255;
        --cy-sunken-rgb: 242, 250, 255;
        --cy-panel-solid: #ffffff;
        --cy-panel: rgba(var(--cy-panel-rgb), var(--lg-opacity));
        --cy-sunken: rgba(var(--cy-sunken-rgb), var(--lg-sunken-opacity));
        --cy-line: rgba(15, 23, 42, .09);
        --cy-line-strong: rgba(0, 180, 235, .42);
        --cy-text: #0f172a; --cy-dim: #334155; --cy-faint: #64748b;
        --cy-cyan: #00a8e8; --cy-cyan-soft: rgba(0, 196, 255, .14);
        --cy-magenta: #ec38bc; --cy-magenta-soft: rgba(236, 56, 188, .12);
        --cy-mint: #0ec98a; --cy-yellow: #b45309; --cy-green: #059669; --cy-red: #e11d48;
        --cy-pre-bg: rgba(15, 23, 42, .88); --cy-pre-fg: #a5f3fc;
        --cy-hero-bg: linear-gradient(135deg, rgba(0, 210, 255, .20), rgba(38, 240, 176, .18) 46%, rgba(255, 79, 216, .16));
        --cy-btn-primary: linear-gradient(135deg, #00c6ff 0%, #26d9b3 46%, #ec4899 100%);
        --cy-btn-primary-fg: #ffffff;
        --cy-canvas:
          radial-gradient(760px 520px at 8% -6%, rgba(0, 212, 255, .32), transparent 62%),
          radial-gradient(680px 540px at 96% 4%, rgba(255, 79, 216, .24), transparent 58%),
          radial-gradient(720px 560px at 52% 96%, rgba(32, 236, 174, .28), transparent 60%),
          linear-gradient(155deg, #edfaff 0%, #f5f2ff 50%, #ecfff7 100%);
        color-scheme: light; height: 100%; overflow: auto; color: var(--cy-text);
        font-family: var(--cy-sans); font-size: var(--lg-font);
        -webkit-font-smoothing: antialiased; text-rendering: optimizeLegibility;
        background: var(--cy-canvas);
        scrollbar-color: rgba(0, 168, 232, .35) transparent; scrollbar-width: thin;
      }
      .dc-root[data-theme="sky-glass"] {
        --cy-cyan: #0284c7; --cy-magenta: #6366f1; --cy-mint: #10b981;
        --cy-btn-primary: linear-gradient(135deg, #0ea5e9 0%, #2dd4bf 55%, #6366f1 100%);
        --cy-hero-bg: linear-gradient(135deg, rgba(14, 165, 233, .18), rgba(52, 211, 153, .14) 55%, rgba(129, 140, 248, .16));
        --cy-canvas:
          radial-gradient(820px 540px at 12% -8%, rgba(56, 189, 248, .30), transparent 60%),
          radial-gradient(720px 520px at 92% 10%, rgba(129, 140, 248, .22), transparent 58%),
          radial-gradient(680px 500px at 45% 98%, rgba(52, 211, 153, .22), transparent 60%),
          linear-gradient(160deg, #f0f9ff 0%, #f5f7ff 52%, #effef8 100%);
      }
      .dc-root[data-theme="sakura-breeze"] {
        --cy-cyan: #0891b2; --cy-magenta: #ec4899; --cy-mint: #14b8a6;
        --cy-line-strong: rgba(236, 72, 153, .38);
        --cy-btn-primary: linear-gradient(135deg, #ff5db1 0%, #a855f7 52%, #06b6d4 100%);
        --cy-hero-bg: linear-gradient(135deg, rgba(255, 93, 177, .20), rgba(168, 85, 247, .15) 50%, rgba(34, 211, 238, .18));
        --cy-canvas:
          radial-gradient(760px 540px at 10% -6%, rgba(255, 112, 188, .30), transparent 60%),
          radial-gradient(720px 540px at 94% 6%, rgba(34, 211, 238, .26), transparent 58%),
          radial-gradient(720px 540px at 50% 98%, rgba(192, 132, 252, .24), transparent 60%),
          linear-gradient(155deg, #fff3fa 0%, #f6f1ff 50%, #edfdff 100%);
      }
      .dc-root[data-theme="neon-night"] {
        color-scheme: dark;
        --cy-bg: #0b1024;
        --cy-panel-rgb: 20, 27, 54;
        --cy-sunken-rgb: 12, 17, 38;
        --cy-panel-solid: #161d3a;
        --cy-line: rgba(255, 255, 255, .14);
        --cy-line-strong: rgba(0, 229, 255, .48);
        --cy-text: #f1f7ff; --cy-dim: #b6c5e8; --cy-faint: #8b9cc4;
        --cy-cyan: #22e8ff; --cy-cyan-soft: rgba(34, 232, 255, .16);
        --cy-magenta: #ff52d9; --cy-magenta-soft: rgba(255, 82, 217, .18);
        --cy-mint: #34f5c5; --cy-yellow: #fde047; --cy-green: #34f5c5; --cy-red: #fb7185;
        --cy-pre-bg: rgba(6, 10, 24, .78); --cy-pre-fg: #a5f3fc;
        --cy-btn-primary: linear-gradient(135deg, #00e5ff 0%, #34f5c5 48%, #ff4fd8 100%);
        --cy-btn-primary-fg: #071022;
        --cy-hero-bg: linear-gradient(135deg, rgba(0, 229, 255, .20), rgba(52, 245, 197, .14) 50%, rgba(255, 79, 216, .20));
        --cy-canvas:
          radial-gradient(820px 540px at 8% -10%, rgba(0, 229, 255, .26), transparent 60%),
          radial-gradient(760px 540px at 96% 8%, rgba(255, 79, 216, .24), transparent 58%),
          radial-gradient(740px 540px at 48% 102%, rgba(52, 245, 197, .20), transparent 60%),
          linear-gradient(160deg, #0a1024 0%, #121233 52%, #0a1929 100%);
      }

      .dc-root :focus-visible { outline: 2px solid var(--cy-cyan); outline-offset: 2px; }
      .dc-root ::selection { background: rgba(0, 200, 255, .25); }
      .dc-page { max-width: 1120px; margin: 0 auto; padding: 22px 26px 72px; }

      /* Apple Liquid Glass 核心容器质感：折射高光边 + 饱和度增强毛玻璃 + 柔彩赛博光晕 */
      .dc-glass, .dc-card, .dc-hero, .dc-tabs {
        backdrop-filter: blur(var(--lg-blur)) saturate(var(--lg-saturate));
        -webkit-backdrop-filter: blur(var(--lg-blur)) saturate(var(--lg-saturate));
      }
      .dc-hero { position: relative; overflow: hidden; border-radius: var(--lg-radius-xl); padding: 22px 26px 20px; color: var(--cy-text);
        background: var(--cy-hero-bg), var(--cy-panel);
        border: 1px solid rgba(255, 255, 255, calc(.35 + var(--lg-gloss) * .45));
        box-shadow:
          inset 0 1.5px 0 rgba(255, 255, 255, calc(var(--lg-gloss) * .9)),
          inset 0 -1px 0 rgba(255, 255, 255, calc(var(--lg-gloss) * .25)),
          0 20px 44px -24px rgba(15, 23, 42, .22),
          0 0 calc(36px * var(--lg-glow)) -10px rgba(0, 208, 255, calc(.48 * var(--lg-glow))); }
      .dc-hero::before { content: ""; position: absolute; left: 0; right: 0; top: 0; height: 2.5px; pointer-events: none;
        background: linear-gradient(90deg, rgba(0, 212, 255, .9), rgba(38, 240, 176, .9) 48%, rgba(255, 79, 216, .9)); opacity: calc(.4 + var(--lg-glow) * .6); }
      .dc-hero-top { display: flex; align-items: center; gap: 14px; position: relative; z-index: 1; }
      .dc-avatar { width: 52px; height: 52px; border-radius: 17px; display: grid; place-items: center; color: #fff; flex: 0 0 auto;
        background: var(--cy-btn-primary);
        box-shadow: inset 0 1px 1px rgba(255, 255, 255, .65), 0 10px 24px -8px rgba(0, 198, 255, calc(.55 * var(--lg-glow) + .2)); }
      .dc-hero h1 { margin: 0; font-size: 21px; font-weight: 700; letter-spacing: -0.02em; color: var(--cy-text); }
      .dc-hero p { margin: 4px 0 0; font-size: 12.5px; color: var(--cy-dim); }
      .dc-chips { display: flex; flex-wrap: wrap; gap: 7px; margin-top: 14px; position: relative; z-index: 1; }
      .dc-chip { display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px; border-radius: 999px; font-size: 11.5px;
        background: var(--cy-sunken); border: 1px solid rgba(255, 255, 255, calc(.25 + var(--lg-gloss) * .35));
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, calc(var(--lg-gloss) * .6)); color: var(--cy-text); }
      .dc-chip b { font-weight: 600; color: var(--cy-cyan); }
      .dc-dot { width: 7px; height: 7px; border-radius: 50%; background: #94a3b8; }
      .dc-dot.ok { background: var(--cy-mint); box-shadow: 0 0 8px rgba(16, 217, 152, .7); }
      .dc-dot.warn { background: #f59e0b; box-shadow: 0 0 8px rgba(245, 158, 11, .6); }
      .dc-hero-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; position: relative; z-index: 1; }

      .dc-tabs { display: flex; gap: 4px; margin: 18px 0 16px; padding: 5px; border-radius: 999px; width: fit-content; max-width: 100%;
        box-sizing: border-box; overflow-x: auto; scrollbar-width: none;
        background: var(--cy-panel); border: 1px solid rgba(255, 255, 255, calc(.3 + var(--lg-gloss) * .45));
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, calc(var(--lg-gloss) * .75)), 0 10px 26px -16px rgba(15, 23, 42, .20); }
      .dc-tabs::-webkit-scrollbar { display: none; }
      .dc-tab { flex: 0 0 auto; white-space: nowrap; border: 1px solid transparent; background: transparent; color: var(--cy-dim); font: inherit; font-size: 12.5px; font-weight: 500;
        padding: 7px 15px; border-radius: 999px; cursor: pointer; transition: color .16s, background .16s, box-shadow .16s, transform .12s; }
      .dc-tab:hover { color: var(--cy-text); background: var(--cy-cyan-soft); }
      .dc-tab[aria-selected=true] { color: var(--cy-btn-primary-fg); font-weight: 600;
        background: var(--cy-btn-primary);
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, .45), 0 6px 18px -6px rgba(0, 198, 255, calc(.65 * var(--lg-glow) + .2)); }

      .dc-grid { display: grid; gap: 14px; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); }
      .dc-grid.two { grid-template-columns: repeat(auto-fit, minmax(min(320px, 100%), 1fr)); }
      .dc-card { position: relative; min-width: 0; overflow: hidden;
        background: var(--cy-panel);
        border: 1px solid rgba(255, 255, 255, calc(.32 + var(--lg-gloss) * .48));
        border-radius: var(--lg-radius); padding: 18px 20px;
        box-shadow:
          inset 0 1.5px 0 rgba(255, 255, 255, calc(var(--lg-gloss) * .88)),
          inset 0 -1px 0 rgba(255, 255, 255, calc(var(--lg-gloss) * .22)),
          0 14px 34px -20px rgba(15, 23, 42, .18),
          0 0 calc(22px * var(--lg-glow)) -12px rgba(0, 200, 255, calc(.45 * var(--lg-glow)));
        transition: border-color .2s, box-shadow .2s, transform .18s; }
      .dc-card::before { content: ""; position: absolute; inset: 0; pointer-events: none; border-radius: inherit;
        background: linear-gradient(155deg, rgba(255, 255, 255, calc(var(--lg-gloss) * .32)) 0%, rgba(255, 255, 255, 0) 42%); }
      .dc-card:hover { border-color: var(--cy-line-strong);
        box-shadow:
          inset 0 1.5px 0 rgba(255, 255, 255, calc(var(--lg-gloss) * .95)),
          0 18px 40px -22px rgba(15, 23, 42, .22),
          0 0 calc(30px * var(--lg-glow)) -10px rgba(0, 208, 255, calc(.65 * var(--lg-glow))); }
      .dc-card > * { position: relative; z-index: 1; }
      .dc-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 13px; flex-wrap: wrap; }
      .dc-card-title { font-size: 14.5px; font-weight: 650; letter-spacing: -0.01em; color: var(--cy-text); }
      .dc-card-sub { margin-top: 3px; font-size: 12px; color: var(--cy-faint); line-height: 1.55; }
      .dc-metric { font-size: 30px; font-weight: 750; letter-spacing: -0.03em; line-height: 1.1; overflow-wrap: anywhere;
        background: var(--cy-btn-primary); -webkit-background-clip: text; background-clip: text; color: transparent; }
      .dc-metric[data-loading] { background: none; color: var(--cy-faint); }
      .dc-metric small { font-size: 13px; font-weight: 600; color: var(--cy-magenta); -webkit-text-fill-color: var(--cy-magenta); margin-left: 4px; }
      .dc-metric-label { margin-top: 7px; font-size: 12px; color: var(--cy-dim); }
      .dc-row { display: flex; align-items: center; gap: 9px; flex-wrap: wrap; }
      .dc-spread { display: flex; align-items: center; justify-content: space-between; gap: 10px; }

      .dc-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px;
        border: 1px solid var(--cy-line);
        background: var(--cy-sunken); color: var(--cy-text); font: inherit; font-size: 12.5px; font-weight: 550;
        padding: 8px 14px; border-radius: var(--lg-radius-md); cursor: pointer; white-space: nowrap;
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, calc(var(--lg-gloss) * .6));
        transition: background .15s, box-shadow .15s, transform .12s, border-color .15s; }
      .dc-btn:hover:not([disabled]) { border-color: var(--cy-line-strong); background: var(--cy-cyan-soft);
        box-shadow: 0 6px 16px -8px rgba(0, 198, 255, calc(.55 * var(--lg-glow) + .15)); }
      .dc-btn:active:not([disabled]) { transform: scale(.97); }
      .dc-btn[data-kind=primary] { color: var(--cy-btn-primary-fg); font-weight: 650; border-color: transparent;
        background: var(--cy-btn-primary);
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, .45), 0 8px 20px -8px rgba(0, 198, 255, calc(.75 * var(--lg-glow) + .2)); }
      .dc-btn[data-kind=primary]:hover:not([disabled]) { filter: brightness(1.06);
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, .55), 0 10px 24px -6px rgba(236, 72, 153, calc(.65 * var(--lg-glow) + .2)); }
      .dc-btn[data-kind=ghost] { background: transparent; border-color: transparent; box-shadow: none; color: var(--cy-dim); }
      .dc-btn[data-kind=ghost]:hover:not([disabled]) { background: var(--cy-cyan-soft); color: var(--cy-text); }
      .dc-btn[data-kind=danger] { color: var(--cy-red); border-color: rgba(225, 29, 72, .35); background: rgba(225, 29, 72, .08); }
      .dc-btn[data-kind=danger]:hover:not([disabled]) { background: rgba(225, 29, 72, .16); }
      .dc-btn[disabled] { opacity: .42; cursor: not-allowed; box-shadow: none; }

      .dc-input, .dc-textarea, .dc-select { width: 100%; box-sizing: border-box; font: inherit; font-size: 13px; color: var(--cy-text);
        background: var(--cy-sunken); border: 1px solid var(--cy-line); border-radius: var(--lg-radius-sm); padding: 9px 12px;
        transition: border-color .15s, box-shadow .15s, background .15s; }
      .dc-input::placeholder, .dc-textarea::placeholder { color: var(--cy-faint); opacity: .78; }
      .dc-select option { background: var(--cy-panel-solid); color: var(--cy-text); }
      .dc-row > .dc-input, .dc-row > .dc-select { flex: 1 1 140px; }
      .dc-row > .dc-input[data-narrow], .dc-row > .dc-select[data-narrow] { flex: 0 0 auto; }
      .dc-input[disabled], .dc-textarea[disabled], .dc-select[disabled] { opacity: .5; cursor: not-allowed; }
      .dc-input[type=file] { padding: 6px 8px; cursor: pointer; }
      .dc-input[type=file]::file-selector-button { margin-right: 10px; padding: 6px 12px; border-radius: var(--lg-radius-sm); border: 1px solid var(--cy-line-strong);
        background: var(--cy-cyan-soft); color: var(--cy-text); font: inherit; cursor: pointer; }
      .dc-input[type=range] { padding: 0; background: transparent; border: 0; accent-color: var(--cy-cyan); cursor: pointer; }
      .dc-textarea { min-height: 220px; line-height: 1.7; resize: vertical; }
      .dc-input:focus, .dc-textarea:focus, .dc-select:focus { outline: none; border-color: var(--cy-cyan); box-shadow: 0 0 0 3px var(--cy-cyan-soft); }
      .dc-label { display: block; font-size: 12px; font-weight: 550; color: var(--cy-dim); margin: 12px 0 6px; }
      .dc-note { font-size: 12px; color: var(--cy-faint); line-height: 1.65; }
      .dc-note code, .dc-code { font-family: var(--cy-mono); }

      .dc-switch { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 11px 0;
        border-bottom: 1px solid var(--cy-line); }
      .dc-switch:last-child { border-bottom: 0; }
      .dc-switch-label { font-size: 13px; font-weight: 500; color: var(--cy-text); }
      .dc-switch-note { margin-top: 2px; font-size: 11.5px; color: var(--cy-faint); line-height: 1.5; }
      .dc-toggle { flex: 0 0 auto; width: 46px; height: 27px; border-radius: 999px; padding: 0; cursor: pointer; position: relative;
        border: 1px solid var(--cy-line); background: rgba(148, 163, 184, .28); transition: background .22s, border-color .22s, box-shadow .22s; }
      .dc-toggle[aria-checked=true] { background: var(--cy-btn-primary); border-color: transparent; box-shadow: 0 0 14px -3px rgba(0, 198, 255, .7); }
      .dc-toggle i { position: absolute; top: 2px; left: 2px; width: 21px; height: 21px; border-radius: 50%; background: #fff;
        box-shadow: 0 2px 5px rgba(15, 23, 42, .25); transition: left .22s cubic-bezier(.3, .7, .4, 1.2); }
      .dc-toggle[aria-checked=true] i { left: 21px; }
      .dc-toggle[disabled] { opacity: .4; cursor: not-allowed; }
      .dc-switch-ctl { display: inline-flex; align-items: center; gap: 9px; flex: 0 0 auto; }
      .dc-switch-state { min-width: 14px; text-align: right; font-size: 11px; font-weight: 650; color: var(--cy-faint); }
      .dc-switch-state[data-on] { color: var(--cy-cyan); }

      .dc-seg { display: inline-flex; padding: 4px; gap: 4px; border-radius: 999px; background: var(--cy-sunken); border: 1px solid var(--cy-line); }
      .dc-seg-btn { border: 0; background: transparent; color: var(--cy-dim); font: inherit; font-size: 12.5px; font-weight: 550;
        padding: 7px 14px; border-radius: 999px; cursor: pointer; transition: background .16s, color .16s, box-shadow .16s; }
      .dc-seg-btn[data-active] { background: var(--cy-btn-primary); color: var(--cy-btn-primary-fg);
        box-shadow: 0 4px 12px -4px rgba(0, 198, 255, .6); }

      .dc-meme-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; margin-top: 10px; }
      .dc-meme-card { background: var(--cy-sunken); border: 1px solid var(--cy-line); border-radius: 14px; padding: 8px; display: flex; flex-direction: column; gap: 6px; }
      .dc-meme-thumb { width: 100%; height: 120px; object-fit: contain; border-radius: 10px; background: rgba(15, 23, 42, .06); }
      .dc-meme-meta { min-width: 0; }
      .dc-meme-meta .dc-item-title { font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .dc-meme-card .dc-row { gap: 6px; }
      .dc-meme-upload { margin-top: 12px; padding: 12px; border: 1px dashed var(--cy-line-strong); border-radius: 14px; }

      .dc-block { background: var(--cy-sunken); border: 1px solid var(--cy-line); border-radius: 16px; overflow: hidden; transition: border-color .15s; }
      .dc-block[data-on] { border-color: var(--cy-cyan); background: var(--cy-cyan-soft); }
      .dc-block-head { display: flex; align-items: center; gap: 10px; padding: 11px 13px; cursor: pointer; }
      .dc-block-head:hover { background: var(--cy-cyan-soft); }
      .dc-caret { width: 12px; flex: 0 0 auto; font-size: 11px; color: var(--cy-magenta); transition: transform .18s; }
      .dc-caret[data-open] { transform: rotate(90deg); }
      .dc-block-body { padding: 2px 13px 13px 35px; display: flex; flex-direction: column; gap: 6px; }
      .dc-list { display: flex; flex-direction: column; gap: 10px; }
      .dc-stepgrid { display: grid; gap: 9px; grid-template-columns: repeat(auto-fit, minmax(165px, 1fr)); }
      .dc-stepcard { display: flex; flex-direction: column; gap: 5px; padding: 10px 12px; border-radius: 14px;
        background: var(--cy-sunken); border: 1px solid var(--cy-line); cursor: pointer; min-width: 0; transition: border-color .15s; }
      .dc-stepcard:hover { border-color: var(--cy-cyan); }
      .dc-stepcard[data-state='running'] { border-color: var(--cy-cyan); box-shadow: 0 0 0 1px var(--cy-cyan) inset; }
      .dc-stepcard[data-state='failed'] { border-color: rgba(245, 158, 11, .65); }
      .dc-stepcard[data-state='ok'] { border-color: rgba(16, 185, 129, .45); }
      .dc-stepcard .dc-step-name { font-size: 12.5px; font-weight: 550; color: var(--cy-text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .dc-stepcard .dc-step-meta { font-size: 11px; color: var(--cy-faint); display: flex; gap: 6px; align-items: center; }

      .dc-checks { display: grid; gap: 9px; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); }
      .dc-env { display: flex; flex-direction: column; gap: 14px; }
      .dc-span-all { grid-column: 1 / -1; }
      .dc-item { display: flex; align-items: center; gap: 11px; padding: 11px 13px; border-radius: 15px; background: var(--cy-sunken); border: 1px solid var(--cy-line); }
      .dc-item[data-on] { border-color: var(--cy-cyan); }
      .dc-item[data-off] .dc-item-title { color: var(--cy-faint); }
      .dc-item-main { flex: 1; min-width: 0; }
      .dc-item-title { font-size: 13px; font-weight: 550; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--cy-text); }
      .dc-item-sub { margin-top: 2px; font-size: 11.5px; color: var(--cy-faint); overflow-wrap: anywhere; }
      .dc-code { display: block; margin-top: 5px; font-size: 11px; word-break: break-all; color: var(--cy-magenta); }
      .dc-badge { display: inline-flex; align-items: center; padding: 3px 9px; border-radius: 999px; font-size: 11px; font-weight: 550; white-space: nowrap;
        background: var(--cy-sunken); border: 1px solid var(--cy-line); color: var(--cy-dim); }
      .dc-badge[data-tone=ok] { background: rgba(16, 185, 129, .14); border-color: rgba(16, 185, 129, .38); color: var(--cy-green); }
      .dc-badge[data-tone=warn] { background: rgba(245, 158, 11, .14); border-color: rgba(245, 158, 11, .42); color: var(--cy-yellow); }
      .dc-badge[data-tone=err] { background: rgba(225, 29, 72, .12); border-color: rgba(225, 29, 72, .40); color: var(--cy-red); }

      .dc-guide { display: grid; gap: 11px; grid-template-columns: repeat(auto-fit, minmax(215px, 1fr)); }
      .dc-guide-step { display: flex; flex-direction: column; gap: 7px; padding: 13px 14px; border-radius: 16px;
        background: var(--cy-sunken); border: 1px solid var(--cy-line); transition: border-color .16s; }
      .dc-guide-step[data-done] { border-color: rgba(16, 185, 129, .42); background: rgba(16, 185, 129, .06); }
      .dc-flow { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-bottom: 10px; font-size: 11.5px; color: var(--cy-dim); }
      .dc-flow-pill { padding: 4px 10px; border-radius: 999px; border: 1px solid var(--cy-line); background: var(--cy-sunken); }
      .dc-flow-pill[data-done] { border-color: rgba(16, 185, 129, .45); color: var(--cy-green); background: rgba(16, 185, 129, .10); }
      .dc-flow-pill[data-active] { border-color: var(--cy-cyan); color: var(--cy-cyan); background: var(--cy-cyan-soft); }

      .dc-pre { margin: 0; padding: 13px 14px; border-radius: 14px; max-height: 250px; overflow: auto; white-space: pre-wrap; word-break: break-word;
        font-family: var(--cy-mono); font-size: 11.5px; line-height: 1.65; color: var(--cy-pre-fg);
        background: var(--cy-pre-bg); border: 1px solid var(--cy-line); }
      .dc-qr-wrap { position: relative; display: inline-block; margin-top: 12px; }
      .dc-qr { display: block; width: 168px; height: 168px; border-radius: 20px; background: #fff; padding: 10px;
        border: 1px solid var(--cy-line-strong); box-shadow: 0 12px 28px -12px rgba(0, 198, 255, .45); transition: opacity .2s; }
      .dc-qr-wrap[data-stale] .dc-qr { opacity: .18; box-shadow: none; }
      .dc-qr-mask { position: absolute; inset: 0; display: grid; place-items: center; text-align: center; padding: 16px; font-size: 12.5px; font-weight: 700; color: var(--cy-magenta); }

      .dc-banner { display: flex; align-items: flex-start; gap: 8px; padding: 10px 14px; border-radius: 14px; margin-bottom: 10px; font-size: 12.5px; line-height: 1.55;
        background: rgba(245, 158, 11, .11); border: 1px solid rgba(245, 158, 11, .35); color: var(--cy-yellow); }
      .dc-banner::before { content: "!"; flex: 0 0 auto; font-weight: 800; }
      .dc-banner[data-tone=err] { background: rgba(225, 29, 72, .10); border-color: rgba(225, 29, 72, .38); color: var(--cy-red); }
      .dc-banner[data-tone=ok] { background: rgba(16, 185, 129, .10); border-color: rgba(16, 185, 129, .36); color: var(--cy-green); }
      .dc-banner[data-tone=ok]::before { content: "✓"; }
      .dc-banner[data-tone=info] { background: var(--cy-cyan-soft); border-color: var(--cy-line-strong); color: var(--cy-text); }
      .dc-banner[data-tone=info]::before { content: "✦"; color: var(--cy-cyan); }

      .dc-state-dot { width: 9px; height: 9px; border-radius: 50%; background: var(--cy-red); box-shadow: 0 0 8px rgba(225, 29, 72, .45); flex: 0 0 auto; align-self: flex-start; margin-top: 5px; }
      .dc-state-dot[data-ok] { background: var(--cy-mint); box-shadow: 0 0 8px rgba(16, 217, 152, .65); }
      .dc-empty { padding: 22px 10px; text-align: center; font-size: 12.5px; color: var(--cy-faint); }
      .dc-toast { position: fixed; right: 24px; bottom: 24px; z-index: 80; max-width: min(420px, calc(100vw - 48px)); padding: 12px 16px; border-radius: 16px;
        font-size: 12.5px; line-height: 1.5; cursor: pointer; text-align: left; font-family: inherit; color: var(--cy-text);
        background: var(--cy-panel); border: 1px solid var(--cy-line-strong);
        backdrop-filter: blur(var(--lg-blur)) saturate(var(--lg-saturate));
        box-shadow: 0 18px 40px -16px rgba(15, 23, 42, .35); }
      .dc-toast[data-tone=err] { color: var(--cy-red); border-color: rgba(225, 29, 72, .5); }
      .dc-toast[data-tone=ok] { color: var(--cy-green); border-color: rgba(16, 185, 129, .5); }
      .dc-split { display: grid; gap: 16px; grid-template-columns: minmax(0, 1.55fr) minmax(290px, 1fr); align-items: start; }

      /* 首次独立引导页 */
      .dc-onboard-wrap { max-width: 920px; margin: 18px auto 60px; padding: 0 20px; display: flex; flex-direction: column; gap: 16px; }
      .dc-onboard-steps { display: grid; gap: 10px; grid-template-columns: repeat(4, minmax(0, 1fr)); }
      .dc-onboard-tab { text-align: left; cursor: pointer; padding: 12px 14px; border-radius: var(--lg-radius-md); font: inherit;
        background: var(--cy-panel); border: 1px solid rgba(255, 255, 255, calc(.3 + var(--lg-gloss) * .45));
        backdrop-filter: blur(var(--lg-blur)) saturate(var(--lg-saturate));
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, calc(var(--lg-gloss) * .7));
        transition: border-color .16s, transform .14s, box-shadow .16s; color: var(--cy-text); }
      .dc-onboard-tab:hover { transform: translateY(-1px); border-color: var(--cy-line-strong); }
      .dc-onboard-tab[data-active] { border-color: var(--cy-cyan); box-shadow: 0 0 0 2px var(--cy-cyan-soft), 0 10px 26px -12px rgba(0, 198, 255, .45); }
      .dc-onboard-tab[data-done] { border-color: rgba(16, 185, 129, .45); }

      /* 外观调参页色板与滑块 */
      .dc-swatch-grid { display: grid; gap: 10px; grid-template-columns: repeat(auto-fit, minmax(195px, 1fr)); }
      .dc-swatch-card { text-align: left; cursor: pointer; padding: 12px; border-radius: 16px; font: inherit; color: var(--cy-text);
        background: var(--cy-sunken); border: 1.5px solid var(--cy-line); transition: border-color .16s, transform .12s; }
      .dc-swatch-card[data-active] { border-color: var(--cy-cyan); box-shadow: 0 0 0 2px var(--cy-cyan-soft); }
      .dc-swatch-bar { height: 34px; border-radius: 10px; margin-bottom: 8px; box-shadow: inset 0 1px 1px rgba(255, 255, 255, .55); }
      .dc-slider-row { display: flex; flex-direction: column; gap: 5px; padding: 8px 0; border-bottom: 1px solid var(--cy-line); }
      .dc-slider-row:last-child { border-bottom: 0; }
      .dc-slider-head { display: flex; justify-content: space-between; align-items: center; font-size: 12.5px; color: var(--cy-text); }
      .dc-slider-val { font-family: var(--cy-mono); font-size: 12px; color: var(--cy-cyan); font-weight: 600; }

      /* 平滑折叠展开动画（如「让 AI 分类 / 写描述」） */
      .dc-collapse { display: grid; grid-template-rows: 0fr; opacity: 0; transition: grid-template-rows .26s cubic-bezier(.22, 1, .36, 1), opacity .2s ease; }
      .dc-collapse[data-open] { grid-template-rows: 1fr; opacity: 1; }
      .dc-collapse-inner { overflow: hidden; min-height: 0; }

      @media (max-width: 860px) { .dc-split, .dc-onboard-steps { grid-template-columns: minmax(0, 1fr); } .dc-page { padding: 16px 14px 60px; } .dc-hero { padding: 18px 16px; } }
      @media (prefers-reduced-motion: reduce) { .dc-root *, .dc-toast { transition: none !important; } }
    `

    function Icon({ name, size = 16 }) {
      const common = { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, focusable: 'false', style: { display: 'block', flex: '0 0 auto' } }
      if (name === 'leaf') return h('svg', common, h('path', { d: 'M12 3C7.6 3 5 6.1 5 10.2c0 5.3 4.2 9.3 7 10.8 2.8-1.5 7-5.5 7-10.8C19 6.1 16.4 3 12 3Z' }), h('path', { d: 'M12 7v9M12 10.2c-1.6 0-3 1-3.4 2.6M12 12.6c1.5 0 2.8.9 3.2 2.4' }))
      if (name === 'spark') return h('svg', common, h('path', { d: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z' }), h('path', { d: 'M18.5 16.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8Z' }))
      if (name === 'chat') return h('svg', common, h('path', { d: 'M4 5.5h16v10H9l-4.5 3.5v-3.5H4z' }), h('path', { d: 'M8 9h8M8 12h5' }))
      if (name === 'memory') return h('svg', common, h('path', { d: 'M12 4c-4.4 0-8 3.6-8 8s3.6 8 8 8 8-3.6 8-8' }), h('path', { d: 'M12 8v5l3 2M18 3v5h-5' }))
      if (name === 'play') return h('svg', common, h('path', { d: 'M8 5.5l11 6.5-11 6.5z' }))
      if (name === 'qr') return h('svg', common, h('path', { d: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 14h2v2h-2zM14 18h2v2h-2zM18 18h2v2h-2z' }))
      if (name === 'check') return h('svg', common, h('path', { d: 'M4.5 12.5l5 5 10-11' }))
      if (name === 'refresh') return h('svg', common, h('path', { d: 'M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6' }))
      if (name === 'save') return h('svg', common, h('path', { d: 'M5 4.5h10l4 4v11H5z' }), h('path', { d: 'M8.5 4.5v5h7v-5' }))
      if (name === 'folder') return h('svg', common, h('path', { d: 'M3.5 7.5a2 2 0 0 1 2-2h3.2l1.8 2h8a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z' }))
      if (name === 'link') return h('svg', common, h('path', { d: 'M10 13a4 4 0 0 0 5.7 0l2.3-2.3a4 4 0 0 0-5.7-5.7L11 6.3M14 11a4 4 0 0 0-5.7 0L6 13.3a4 4 0 0 0 5.7 5.7l1.3-1.3' }))
      if (name === 'copy') return h('svg', common, h('path', { d: 'M9 9h11v11H9z' }), h('path', { d: 'M5 15V4h11' }))
      if (name === 'open') return h('svg', common, h('path', { d: 'M14 4h6v6M20 4l-9 9M18 13v6H5V6h6' }))
      if (name === 'search') return h('svg', common, h('circle', { cx: 11, cy: 11, r: 6 }), h('path', { d: 'M15.5 15.5L20 20' }))
      if (name === 'trash') return h('svg', common, h('path', { d: 'M4.5 6.5h15M9 6.5V4.5h6v2M7 6.5l1 13h8l1-13M10 10v6M14 10v6' }))
      return h('svg', common, h('circle', { cx: 12, cy: 12, r: 8 }))
    }

    function Btn({ children, onClick, disabled, kind, icon, title, label }) {
      return h('button', { type: 'button', className: 'dc-btn', 'data-kind': kind || 'default', disabled: Boolean(disabled), onClick, title, 'aria-label': label },
        icon ? h('span', { 'aria-hidden': true }, h(Icon, { name: icon, size: 14 })) : null, children)
    }

    function Card({ title, sub, actions, children, className, style }) {
      return h('section', { className: 'dc-card' + (className ? ' ' + className : ''), style, 'aria-label': typeof title === 'string' && title ? title : undefined },
        title || actions ? h('div', { className: 'dc-card-head' },
          h('div', null, h('div', { className: 'dc-card-title' }, title || ''), sub ? h('div', { className: 'dc-card-sub' }, sub) : null),
          actions || null) : null,
        children)
    }

    function Badge({ children, tone }) {
      return h('span', { className: 'dc-badge', 'data-tone': tone || 'neutral' }, children)
    }

    function Metric({ value, unit, label, loading }) {
      return h('div', null,
        h('div', { className: 'dc-metric', 'data-loading': loading ? '' : undefined }, loading ? '…' : String(value), !loading && unit ? h('small', null, unit) : null),
        h('div', { className: 'dc-metric-label' }, label))
    }

    function Switch({ on, onChange, disabled, label }) {
      return h('button', {
        className: 'dc-toggle', type: 'button', role: 'switch', 'aria-checked': on ? 'true' : 'false', 'aria-label': label,
        disabled: Boolean(disabled), onClick: () => onChange(!on),
      }, h('i', { 'aria-hidden': true }))
    }

    function ToggleRow({ label, note, on, onChange, disabled }) {
      return h('div', { className: 'dc-switch' },
        h('div', null, h('div', { className: 'dc-switch-label' }, label), note ? h('div', { className: 'dc-switch-note' }, note) : null),
        h('div', { className: 'dc-switch-ctl' },
          h('span', { className: 'dc-switch-state', 'data-on': on ? '' : undefined, 'aria-hidden': true }, on ? '开' : '关'),
          h(Switch, { on, onChange, disabled, label: typeof label === 'string' ? label : undefined })))
    }

    /**
     * 失焦才保存的输入框：只有内容真的改了才提交；没获得焦点时跟着服务端的值走，
     * 不会把还没读到的默认值写回去。回车 = 失焦（多行输入除外）。
     */
    function DraftField({ value, onCommit, normalize, multiline, disabled, className, style, ...rest }) {
      const shown = value === undefined || value === null ? '' : String(value)
      const [text, setText] = useState(shown)
      const focused = useRef(false)
      const cancelled = useRef(false)
      useEffect(() => { if (!focused.current) setText(shown) }, [shown])
      const commit = () => {
        focused.current = false
        if (cancelled.current) { cancelled.current = false; setText(shown); return }
        const next = normalize ? normalize(text) : text
        if (String(next) !== shown) onCommit(next)
        setText(String(next))
      }
      return h(multiline ? 'textarea' : 'input', {
        ...rest,
        className: className || (multiline ? 'dc-textarea' : 'dc-input'),
        style,
        disabled: Boolean(disabled),
        value: text,
        onFocus: () => { focused.current = true },
        onChange: (e) => setText(e.target.value),
        onBlur: commit,
        onKeyDown: multiline ? undefined : (e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
          if (e.key === 'Escape') { cancelled.current = true; e.currentTarget.blur() }
        },
      })
    }

    function fmtTime(value) {
      if (!value) return '—'
      const d = new Date(value)
      if (isNaN(d.getTime())) return String(value)
      const pad = (n) => (n < 10 ? '0' + n : '' + n)
      return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
    }

    function shortPath(p) {
      if (typeof p !== 'string' || p === '') return ''
      const parts = p.replace(/\\/g, '/').split('/').filter(Boolean)
      return parts.length <= 2 ? p : '…/' + parts.slice(-2).join('/')
    }

    /** 生成给 AI 的分类 / 描述提示词；批量导入时把图片路径也写进去（用户可以自己改）。 */
    function buildMemePrompt({ paths = [], tags = [] } = {}) {
      const list = Array.isArray(paths) ? paths.filter((x) => typeof x === 'string' && x !== '') : []
      const tagList = Array.isArray(tags) && tags.length ? tags.join('、') : '（目前还没有分类）'
      const shown = list.slice(0, 60)
      const lines = [
        '请帮我整理表情包图库。用 meme_list 查看图库，用 meme_update 给每张图补上分类 tag、描述 caption 和关键词 keywords；不要删除图片、不要改文件名。',
        '',
        '规则：',
        '1. 分类优先用图库里已有的：' + tagList + '；都不合适再用一个小写英文/拼音新分类（只能字母、数字、-、_，不要中文和空格）。',
        '2. 描述 caption 写一句很短的中文，具体说画面和情绪（例：得意闭眼握拳，好耶），方便模型判断什么时候发这张图；不要写文件名或路径。',
        '3. 关键词 keywords 用空格分隔 3–6 个中文词（画面元素、情绪、用法），方便以后搜。',
        '4. 用 meme_update 逐张改，一张改完再下一张；path 用 meme_list 返回的原样。',
        '5. 看不清或不确定的图片跳过，最后说明跳过了哪几张。',
        '',
        list.length
          ? '请处理下面这些新导入的图片（' + list.length + ' 张' + (list.length > shown.length ? '，先做前 ' + shown.length + ' 张' : '') + '）：\n' + shown.map((x) => '- ' + x).join('\n') + (list.length > shown.length ? '\n…（其余 ' + (list.length - shown.length) + ' 张按 meme_list 顺序继续）' : '')
          : '请先用 meme_list 找出「描述还是文件名」或明显缺描述的图片，按上面的规则补好。',
        '',
        '处理完告诉我一共改了几张、用了哪些分类。',
      ]
      return lines.join('\n')
    }

    // 百炼 Sambert 里的英文音色：拿来读中文只会回一个空 WAV
    const ENGLISH_SAMBERT = /^sambert-(betty|beth|cally|cindy|eva|donna|brian)-v\d/i

    // 语音表单里会提交的字段（和 /api/companion/tts/config 认的一致）
    const TTS_FORM_KEYS = [
      'provider', 'baseUrl', 'model', 'voice', 'language', 'workspace', 'localVoiceMode',
      'instructions', 'refAudio', 'refText', 'refLanguage', 'speed', 'sampleRate', 'timeoutSec',
      'customBody', 'customAudioField', 'qwenModel', 'qwenSource', 'qwenDevice', 'qwenPort',
      'qwenHost', 'qwenAutoStart', 'pipIndex', 'localEngines',
      'mcpTransport', 'mcpUrl', 'mcpCommand', 'mcpArgs', 'mcpCwd', 'mcpTool', 'customModelId',
    ]
    const MANAGED_LOCAL_IDS = ['qwen3-local', 'qwen3-vllm', 'cosyvoice', 'fish-speech', 'gpt-sovits']
    const CLONE_LOCAL_IDS = ['qwen3-local', 'qwen3-vllm', 'cosyvoice', 'fish-speech', 'gpt-sovits', 'mcp-local']
    const LOCAL_DUAL_MODE_IDS = ['qwen3-local', 'qwen3-vllm', 'cosyvoice', 'fish-speech', 'gpt-sovits', 'mcp-local']
    const PROMPT_CAPABLE_LOCAL_IDS = ['qwen3-local', 'qwen3-vllm', 'mcp-local']
    const PROMPT_INCONSISTENT_WARNING = '写提示词合成会导致每次合成效果不一致，建议使用样本克隆'
    const AIGENGTU_URL = 'https://aigengtu.com/'
    const HIDDEN_DOCTOR_IDS = new Set(['uv', 'venv', 'python', 'ffmpeg', 'yt-dlp', 'tts', 'storyboard', 'qq', 'qqbot-patch', 'engines', 'setup', 'video-tools'])

    function ttsConfigToForm(config) {
      const form = {}
      for (const key of TTS_FORM_KEYS) form[key] = config[key] === undefined || config[key] === null ? '' : config[key]
      form.provider = config.provider || 'off'
      form.language = config.language || 'Chinese'
      form.localVoiceMode = (PROMPT_CAPABLE_LOCAL_IDS.includes(form.provider) && config.localVoiceMode === 'prompt') ? 'prompt' : 'clone'
      form.mcpTransport = config.mcpTransport === 'stdio' ? 'stdio' : 'http'
      return form
    }

    function errText(error) {
      return String((error && error.message) || error)
    }

    function samePath(a, b) {
      const norm = (v) => String(v || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
      return norm(a) !== '' && norm(a) === norm(b)
    }

    /** 构造发往 /api/bili-duty/config 的载荷：显式清空的字段自动写入 clear 数组，避免被服务端空值保护静默忽略。 */
    function biliConfigPayload(patch) {
      const body = { ...(patch || {}) }
      const clear = Array.isArray(body.clear) ? body.clear.slice() : []
      for (const [k, v] of Object.entries(body)) {
        if (k === 'clear') continue
        if (v === '' || v === null || (Array.isArray(v) && v.length === 0)) {
          if (!clear.includes(k)) clear.push(k)
        }
      }
      if (clear.length) body.clear = clear
      return body
    }

    function useServiceList(name) {
      const [snap, setSnap] = useState(null)
      const source = (() => { const svc = service(name); return svc && svc.list ? svc.list : null })()
      useEffect(() => {
        if (!source) return undefined
        const read = () => { try { setSnap(source.getSnapshot()) } catch { setSnap(null) } }
        read()
        if (typeof source.subscribe !== 'function') return undefined
        let off = null
        try { off = source.subscribe(read) } catch { off = null }
        return () => { if (typeof off === 'function') { try { off() } catch { /* noop */ } } }
      }, [source])
      return snap
    }

    function CompanionIcon(props) {
      const size = props && props.size ? props.size : 20
      const active = Boolean(props && props.active)
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', style: { display: 'block', opacity: active ? 1 : 0.85 } },
        h('path', { d: 'M12 3C7.6 3 5 6.1 5 10.2c0 5.3 4.2 9.3 7 10.8 2.8-1.5 7-5.5 7-10.8C19 6.1 16.4 3 12 3Z', fill: active ? 'currentColor' : 'none', fillOpacity: active ? 0.16 : 0 }),
        h('path', { d: 'M12 7v9M12 10.2c-1.6 0-3 1-3.4 2.6M12 12.6c1.5 0 2.8.9 3.2 2.4' }))
    }

    const LOCAL_STATE_TEXT = {
      stopped: '未运行', starting: '启动中…', loading: '下载/加载模型中（首次较久）…', ready: '运行中', stopping: '停止中…', error: '出错了',
    }
    const SUIT_TONE = { recommended: 'ok', usable: 'neutral', warning: 'warn', unsupported: 'err' }

    /** 硬件 / CUDA 环境卡（精简排版：一行标签 + 一条推荐，可选提示默认折叠）。 */
    function HardwareCudaCard({ hardware, busy, onRefresh, onApplyBest, onCopy }) {
      const [showTips, setShowTips] = useState(false)
      if (!hardware) {
        return h(Card, {
          title: '显卡与 CUDA 环境',
          sub: '正在探测本机 GPU、NVIDIA 驱动、CUDA 版本与内存…',
          actions: h(Btn, { icon: 'refresh', disabled: busy['hw-refresh'], onClick: onRefresh }, '刷新'),
        }, h('div', { className: 'dc-empty' }, '体检中…'))
      }
      const gpus = Array.isArray(hardware.gpus) ? hardware.gpus : []
      const gpuLabel = gpus.length
        ? gpus.map((g) => `${g.name}（${g.vramTotalGb} GB · 驱动 ${g.driver || '?'}）`).join(' / ')
        : (hardware.mpsAvailable ? 'Apple Silicon MPS' : '无 NVIDIA 显卡（CPU）')
      const cudaLabel = hardware.driverCuda
        ? `CUDA ${hardware.driverCuda.raw}` + (hardware.nvccVersion ? ` · nvcc ${hardware.nvccVersion.raw}` : '')
        : (hardware.mpsAvailable ? 'MPS 加速' : '无 CUDA')
      const torch = hardware.torch || {}
      const checklist = Array.isArray(hardware.fixChecklist) ? hardware.fixChecklist : []
      const criticalItems = checklist.filter((x) => x && x.severity === 'error')
      const optionalItems = checklist.filter((x) => x && x.severity !== 'error')
      const warnings = Array.isArray(hardware.warnings) ? hardware.warnings : []
      return h(Card, {
        title: '显卡与 CUDA 环境',
        sub: '自动识别驱动支持的最高 CUDA 版本并匹配 PyTorch 轮子与国内镜像',
        actions: h('div', { className: 'dc-row' },
          h(Btn, { icon: 'spark', kind: 'primary', disabled: busy['apply-best'], onClick: onApplyBest }, '采用推荐方案'),
          h(Btn, { icon: 'refresh', disabled: busy['hw-refresh'], onClick: onRefresh }, busy['hw-refresh'] ? '检测中…' : '重新检测')),
      },
        h('div', { className: 'dc-row', style: { flexWrap: 'wrap', gap: '7px', marginBottom: '10px' } },
          h(Badge, { tone: gpus.length ? (torch.driverTooOld ? 'err' : 'ok') : (hardware.mpsAvailable ? 'ok' : 'warn') }, gpuLabel),
          h(Badge, { tone: torch.device === 'cuda' || torch.device === 'mps' ? 'ok' : 'neutral' }, 'PyTorch ' + (torch.tag || 'cpu').toUpperCase()),
          h(Badge, null, cudaLabel),
          h(Badge, null, `内存 ${hardware.ramGb || '?'} GB（空 ${hardware.freeRamGb || '?'} GB）`),
          hardware.freeDiskGb ? h(Badge, { tone: hardware.freeDiskGb < 10 ? 'warn' : 'neutral' }, `磁盘 ${hardware.freeDiskGb} GB`) : null),
        hardware.bestChoice ? h('div', { className: 'dc-banner', 'data-tone': 'ok', style: { marginBottom: warnings.length || criticalItems.length || optionalItems.length ? '8px' : 0 } },
          h('div', null,
            h('div', { style: { fontWeight: 650 } }, hardware.bestChoice.title),
            h('div', { style: { opacity: 0.9, marginTop: '2px' } }, hardware.bestChoice.reason))) : null,
        warnings.length ? h('div', { className: 'dc-note', style: { marginBottom: criticalItems.length || optionalItems.length ? '8px' : 0, color: 'var(--cy-yellow)' } }, '提示：' + warnings.join(' ')) : null,
        criticalItems.length ? h('div', { className: 'dc-list', style: { marginBottom: optionalItems.length ? '8px' : 0 } },
          criticalItems.map((item) => h('div', { key: item.id, className: 'dc-item' },
            h('span', { className: 'dc-state-dot' }),
            h('div', { className: 'dc-item-main' },
              h('div', { className: 'dc-item-title' }, item.title),
              h('div', { className: 'dc-item-sub' }, item.detail),
              item.command ? h('code', { className: 'dc-code' }, item.command) : null),
            h('div', { className: 'dc-row', style: { gap: '6px' } },
              item.command ? h(Btn, { icon: 'copy', onClick: () => onCopy(item.command, '命令') }, '复制命令') : null,
              item.url ? h(Btn, { icon: 'open', onClick: () => window.open(item.url, '_blank', 'noopener') }, '下载页') : null)))) : null,
        optionalItems.length ? h('div', null,
          h(Btn, { kind: 'ghost', onClick: () => setShowTips((v) => !v) }, showTips ? '收起可选环境建议' : `查看可选环境建议（${optionalItems.length} 项）`),
          showTips ? h('div', { className: 'dc-list', style: { marginTop: '8px' } },
            optionalItems.map((item) => h('div', { key: item.id, className: 'dc-item' },
              h('div', { className: 'dc-item-main' },
                h('div', { className: 'dc-item-title' }, item.title),
                h('div', { className: 'dc-item-sub' }, item.detail),
                item.command ? h('code', { className: 'dc-code' }, item.command) : null),
              h('div', { className: 'dc-row', style: { gap: '6px' } },
                item.command ? h(Btn, { icon: 'copy', onClick: () => onCopy(item.command, '命令') }, '复制') : null,
                item.url ? h(Btn, { icon: 'open', onClick: () => window.open(item.url, '_blank', 'noopener') }, '下载页') : null)))) : null) : null)
    }

    /** 统一的 5 引擎本地语音大模型托管卡：一键装环境（自动配 CUDA/镜像）→ 启动服务 → 试听。 */
    function LocalEngineManagerCard({ engineId, engineState, engCfg, form, editEng, editRoot, busy, onInstall, onCancel, onStart, onStop, logOpen, setLogOpen }) {
      const installed = Boolean(engineState && engineState.installed)
      const inst = (engineState && engineState.install) || { state: 'idle' }
      const srv = (engineState && engineState.server) || { state: 'stopped' }
      const suit = (engineState && engineState.suitability) || null
      const models = (engineState && Array.isArray(engineState.models)) ? engineState.models : []
      const running = ['starting', 'loading', 'ready'].includes(srv.state)
      const installing = inst.state === 'running'
      const ready = srv.state === 'ready'
      const log = String((installing || !srv.log ? inst.log : srv.log) || '').trim()
      const [advanced, setAdvanced] = useState(false)
      const name = (engineState && engineState.name) || engineId
      const unsupported = Boolean(suit && suit.level === 'unsupported')
      return h(Card, {
        title: `本机托管：${name}`,
        sub: !engineState ? '读取状态中…' : (installed ? '独立环境已装好 · 服务' + (LOCAL_STATE_TEXT[srv.state] || srv.state) : '还没装环境（点下面第 ① 步自动配 CUDA 与依赖）'),
        actions: suit ? h(Badge, { tone: SUIT_TONE[suit.level] || 'neutral' }, suit.badge) : null,
      },
        // 3 步傻瓜式流程图
        h('div', { className: 'dc-flow' },
          h('span', { className: 'dc-flow-pill', 'data-done': installed ? '' : undefined, 'data-active': installing ? '' : undefined }, (installed ? '✓ ' : '') + '① 一键装环境（自动配 CUDA）'),
          h('span', null, '→'),
          h('span', { className: 'dc-flow-pill', 'data-done': ready ? '' : undefined, 'data-active': running && !ready ? '' : undefined }, (ready ? '✓ ' : '') + '② 启动服务（自动下模型）'),
          h('span', null, '→'),
          h('span', { className: 'dc-flow-pill', 'data-done': ready ? '' : undefined }, '③ 点右侧「保存并试听」')),
        suit ? h('div', { className: 'dc-note', style: { marginBottom: '8px' } }, suit.reason) : null,
        installing ? h('div', { className: 'dc-banner', role: 'status' }, '正在安装：' + (inst.step || '准备中…') + (inst.torchTag ? `（PyTorch ${inst.torchTag.toUpperCase()}）` : '') + ' — 首次下载 PyTorch 与权重需几分钟，可随时展开日志查看。') : null,
        inst.state === 'error' ? h('div', { className: 'dc-banner', 'data-tone': 'err' }, '安装失败：' + (inst.step || '请展开下方日志查看原因；网络波动可直接再点一次继续')) : null,
        srv.state === 'error' && srv.error ? h('div', { className: 'dc-banner', 'data-tone': 'err' }, '服务异常：' + srv.error) : null,
        ready ? h('div', { className: 'dc-banner', 'data-tone': 'ok' }, `服务已就绪（${srv.baseUrl || ''}），直接点右侧「保存并试听」即可！`) : null,
        models.length ? h('div', null,
          h('label', { className: 'dc-label', htmlFor: 'dc-eng-model-' + engineId }, '模型版本'),
          h('select', {
            id: 'dc-eng-model-' + engineId, className: 'dc-select',
            value: engCfg.model || (models[0] && models[0].id) || '',
            onChange: (e) => editEng(engineId, 'model', e.target.value),
          }, models.map((m) => h('option', { key: m.id, value: m.id }, m.name + (m.size ? ' · ' + m.size : ''))))) : null,
        h('div', { className: 'dc-row', style: { gap: '10px', alignItems: 'flex-start' } },
          h('div', { style: { flex: '1 1 140px' } },
            h('label', { className: 'dc-label', htmlFor: 'dc-eng-dev-' + engineId }, '运行设备'),
            h('select', { id: 'dc-eng-dev-' + engineId, className: 'dc-select', value: engCfg.device || 'auto', onChange: (e) => editEng(engineId, 'device', e.target.value) },
              [['auto', '自动（推荐，按体检匹配）'], ['cuda', 'NVIDIA 显卡（CUDA）'], ['mps', '苹果芯片（MPS）'], ['cpu', '只用 CPU']].map(([v, l]) => h('option', { key: v, value: v }, l)))),
          h('div', { style: { flex: '1 1 140px' } },
            h('label', { className: 'dc-label', htmlFor: 'dc-eng-src-' + engineId }, '模型下载源'),
            h('select', { id: 'dc-eng-src-' + engineId, className: 'dc-select', value: engCfg.source || 'modelscope', onChange: (e) => editEng(engineId, 'source', e.target.value) },
              [['modelscope', 'ModelScope（国内最快，推荐）'], ['hf-mirror', 'HF 国内镜像（hf-mirror）'], ['huggingface', 'HuggingFace 官方']].map(([v, l]) => h('option', { key: v, value: v }, l)))),
          h('div', { style: { flex: '0 1 105px' } },
            h('label', { className: 'dc-label', htmlFor: 'dc-eng-port-' + engineId }, '端口'),
            h('input', { id: 'dc-eng-port-' + engineId, className: 'dc-input', type: 'number', min: 1024, max: 65535, value: String(engCfg.port || (engineState && engineState.defaultPort) || 8077), onChange: (e) => editEng(engineId, 'port', Number(e.target.value) || (engineState && engineState.defaultPort) || 8077) }))),
        h('div', { style: { marginTop: '6px' } },
          h(ToggleRow, { label: '跟着 DSH 一起自动启动', note: '开着的话，DSH 启动后自动在后台把语音服务拉起来，QQ 发语音不用等', on: engCfg.autoStart === true, onChange: (v) => editEng(engineId, 'autoStart', v) })),
        h('div', { className: 'dc-row', style: { marginTop: '10px', flexWrap: 'wrap' } },
          installing
            ? h(Btn, { icon: 'refresh', kind: 'danger', disabled: busy['eng-cancel'], onClick: () => onCancel(engineId) }, '取消安装')
            : h(Btn, { icon: 'save', kind: installed ? undefined : 'primary', disabled: unsupported || busy['eng-install'] || running, onClick: () => onInstall(engineId) }, installed ? '重装 / 修复环境' : '① 一键安装环境（自动配 CUDA）'),
          running
            ? h(Btn, { icon: 'check', kind: 'danger', disabled: busy['eng-stop'] || srv.state === 'stopping', onClick: () => onStop(engineId) }, '停止服务')
            : h(Btn, { icon: 'play', kind: 'primary', disabled: unsupported || !installed || busy['eng-start'] || installing, onClick: () => onStart(engineId) }, '② 保存并启动服务'),
          log ? h(Btn, { icon: 'open', kind: 'ghost', onClick: () => setLogOpen(!logOpen) }, logOpen ? '收起日志' : '看安装/运行日志') : null,
          h(Btn, { kind: 'ghost', onClick: () => setAdvanced((v) => !v) }, advanced ? '收起高级选项' : '高级选项（CUDA 轮子/镜像）')),
        advanced ? h('div', { style: { marginTop: '10px', paddingTop: '10px', borderTop: '1px solid var(--cy-line)' } },
          h('div', { className: 'dc-row', style: { gap: '10px', alignItems: 'flex-start' } },
            h('div', { style: { flex: '1 1 160px' } },
              h('label', { className: 'dc-label', style: { marginTop: 0 }, htmlFor: 'dc-eng-cuda-' + engineId }, 'PyTorch CUDA 轮子（默认自动）'),
              h('select', { id: 'dc-eng-cuda-' + engineId, className: 'dc-select', value: engCfg.cudaTag || 'auto', onChange: (e) => editEng(engineId, 'cudaTag', e.target.value) },
                [['auto', '自动按 NVIDIA 驱动匹配（推荐）'], ['cu128', 'CUDA 12.8（RTX 50 系）'], ['cu126', 'CUDA 12.6'], ['cu124', 'CUDA 12.4'], ['cu121', 'CUDA 12.1'], ['cu118', 'CUDA 11.8（老卡）'], ['cpu', '纯 CPU 轮子']].map(([v, l]) => h('option', { key: v, value: v }, l)))),
            h('div', { style: { flex: '2 1 200px' } },
              h('label', { className: 'dc-label', style: { marginTop: 0 }, htmlFor: 'dc-eng-pip-' + engineId }, '自定义 PyPI 镜像（留空则自动测速选最快国内源）'),
              h('input', { id: 'dc-eng-pip-' + engineId, className: 'dc-input', value: form.pipIndex || '', placeholder: '留空自动测速清华/中科大/阿里云', onChange: (e) => editRoot('pipIndex', e.target.value) }))),
          h(ToggleRow, { label: '对局域网开放（0.0.0.0）', note: '默认只监听 127.0.0.1；打开后局域网其它电脑/宿主机也能调用（请确认局域网可信）', on: engCfg.host === '0.0.0.0', onChange: (v) => editEng(engineId, 'host', v ? '0.0.0.0' : '127.0.0.1') })) : null,
        logOpen && log ? h('pre', { className: 'dc-pre', style: { marginTop: '10px', maxHeight: '240px' }, tabIndex: 0, 'aria-label': name + ' 日志' }, log.slice(-8000)) : null,
        h('div', { className: 'dc-note', style: { marginTop: '10px' } },
          '· 每个引擎装在独立虚拟环境里（' + ((engineState && engineState.root) || '$DSH_HOME/tts-engines') + '），互不干扰也不碰系统 Python。', h('br'),
          '· 启动新引擎时会自动停掉之前运行的其他本地语音引擎，防止同时占用显存/内存导致卡死。'))
    }

    function readFileAsDataUrl(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result || ''))
        reader.onerror = () => reject(reader.error || new Error('读不了这个文件'))
        reader.readAsDataURL(file)
      })
    }

    /** 角色声音：上传一段角色的声音 → Qwen3-TTS Base 直接克隆（不用训练）。 */
    function VoiceCloneCard({ list, current, busy, onCreate, onUse, onDelete, provider }) {
      const [name, setName] = useState('')
      const [refText, setRefText] = useState('')
      const [language, setLanguage] = useState('Chinese')
      const [file, setFile] = useState(null)
      const [fileNote, setFileNote] = useState('')
      const inputRef = useRef(null)
      const pick = (f) => {
        setFile(f || null)
        if (!f) { setFileNote(''); return }
        if (f.size > 20 * 1024 * 1024) { setFileNote('文件太大（' + Math.round(f.size / 1048576) + ' MB）；截一段 3–30 秒的就够'); return }
        setFileNote(f.name + ' · ' + Math.max(1, Math.round(f.size / 1024)) + ' KB')
        if (!name) setName(String(f.name).replace(/\.[^.]+$/, '').slice(0, 40))
      }
      const submit = async () => {
        if (!file || file.size > 20 * 1024 * 1024) return
        const ok = await onCreate({ name, refText, language, file })
        if (ok) { setFile(null); setFileNote(''); setRefText(''); setName(''); if (inputRef.current) inputRef.current.value = '' }
      }
      const voices = Array.isArray(list) ? list : []
      const cloneHint = provider === 'qwen3-vllm'
        ? '；vLLM-Omni 会自动切换为 Base 克隆模型（如果已在运行，请先点停止再启动）。'
        : provider === 'qwen3-local'
          ? '；内置 Qwen3-TTS 会自动切为 Base 模型，重启服务即可生效。'
          : provider === 'cosyvoice'
            ? '；CosyVoice 会自动走 /inference_zero_shot（带原文）或 /inference_instruct2（带风格指令）。'
            : provider === 'fish-speech'
              ? '；Fish-Speech 会把参考音频直接内联到合成请求中，立刻生效。'
              : '；GPT-SoVITS 会自动填入参考音频路径与参考文本，立刻生效。'
      return h(Card, { title: '角色声音（零样本克隆）', sub: '上传 3–30 秒角色声音，免训练直接模仿；支持全部 5 款本地语音引擎' },
        h('div', { className: 'dc-note' }, '要求：单人清晰说话、无背景音乐，3–30 秒（超过 30 秒自动截前 30 秒）。填上这段话的原文效果最像。'),
        h('label', { className: 'dc-label', htmlFor: 'dc-vc-file' }, '音频文件（wav / mp3 / m4a / ogg / flac）'),
        h('input', { id: 'dc-vc-file', ref: inputRef, className: 'dc-input', type: 'file', accept: 'audio/*,.wav,.mp3,.m4a,.ogg,.flac,.aac', onChange: (e) => pick(e.target.files && e.target.files[0]) }),
        fileNote ? h('div', { className: 'dc-note', style: { marginTop: '4px' } }, fileNote) : null,
        h('div', { className: 'dc-row', style: { gap: '10px', alignItems: 'flex-start' } },
          h('div', { style: { flex: '2 1 180px' } },
            h('label', { className: 'dc-label', htmlFor: 'dc-vc-name' }, '名字'),
            h('input', { id: 'dc-vc-name', className: 'dc-input', value: name, maxLength: 40, placeholder: '例：纳西妲', onChange: (e) => setName(e.target.value) })),
          h('div', { style: { flex: '1 1 120px' } },
            h('label', { className: 'dc-label', htmlFor: 'dc-vc-lang' }, '这段话的语言'),
            h('select', { id: 'dc-vc-lang', className: 'dc-select', value: language, onChange: (e) => setLanguage(e.target.value) },
              ['Chinese', 'English', 'Japanese', 'Korean', 'Cantonese', 'Auto'].map((x) => h('option', { key: x, value: x }, x))))),
        h('label', { className: 'dc-label', htmlFor: 'dc-vc-text' }, '这段音频说的原话（推荐填）'),
        h('textarea', { id: 'dc-vc-text', className: 'dc-textarea', style: { minHeight: '60px' }, value: refText, placeholder: '一字不差地写下音频里说的话', onChange: (e) => setRefText(e.target.value) }),
        h('div', { className: 'dc-row', style: { marginTop: '10px' } },
          h(Btn, { icon: 'save', kind: 'primary', disabled: !file || !name.trim() || busy['voice-create'] || (file && file.size > 20 * 1024 * 1024), onClick: submit }, busy['voice-create'] ? '处理中…' : '上传并制作')),
        h('div', { className: 'dc-label' }, '已有的角色声音'),
        voices.length ? h('div', { className: 'dc-list' }, voices.map((v) => h('div', { key: v.id, className: 'dc-item', 'data-on': current === v.id ? '' : undefined },
          h('div', { className: 'dc-item-main' },
            h('div', { className: 'dc-item-title' }, v.name + (current === v.id ? '（正在用）' : '')),
            h('div', { className: 'dc-item-sub' }, (v.seconds ? v.seconds.toFixed(1) + ' 秒' : '') + (v.truncated ? '（截到 30 秒）' : '') + ' · ' + (v.refText ? '有原文' : '没填原文：只模仿音色') + ' · ' + (v.language || 'Auto'))),
          h('div', { className: 'dc-row', style: { gap: '6px' } },
            current === v.id ? null : h(Btn, { icon: 'check', kind: 'primary', disabled: busy['voice-use'], onClick: () => onUse(v) }, '用这个声音'),
            h(Btn, { icon: 'refresh', kind: 'danger', label: '删除 ' + v.name, disabled: busy['voice-delete'], onClick: () => onDelete(v) }, '删除')))))
          : h('div', { className: 'dc-note' }, '还没有。上传一段之后会出现在这里。'),
        h('div', { className: 'dc-note', style: { marginTop: '10px' } },
          '· 点「用这个声音」会自动把当前选中的本地引擎配置好' + cloneHint, h('br'),
          '· 换好后点右侧「保存并试听」即可听效果；QQ 回复也会用这个声音。', h('br'),
          '· 只上传你有权使用的声音；不要用来冒充真人。'))
    }

    /** 双向本地 CUDA 语音 MCP 枢纽：对外开放标准 MCP 接口 + 管理本地 CUDA 自训权重模型。 */
    function LocalMcpHubCard({ mcpInfo, customModels, activeCustomId, busy, onCopy, onRefresh, onRegisterModel, onDeleteModel, onSelectModel, onDeselectModel }) {
      const [subTab, setSubTab] = useState('server')
      const [showJson, setShowJson] = useState(false)
      const [form, setForm] = useState({ id: '', name: '', engine: 'gpt-sovits', checkpointDir: '', gptWeights: '', sovitsWeights: '', baseUrl: '', refAudio: '', refText: '', notes: '' })
      const models = Array.isArray(customModels) ? customModels : []
      const tools = (mcpInfo && Array.isArray(mcpInfo.tools)) ? mcpInfo.tools : []
      const submitModel = async () => {
        if (!form.id.trim()) return
        const ok = await onRegisterModel(form)
        if (ok) setForm({ id: '', name: '', engine: 'gpt-sovits', checkpointDir: '', gptWeights: '', sovitsWeights: '', baseUrl: '', refAudio: '', refText: '', notes: '' })
      }
      return h(Card, {
        title: '本地 CUDA 语音 MCP 接口与自训模型',
        sub: '标准 MCP 双向通道：既可把你电脑上本地 CUDA 训练的语音模型注册进来，也可给 DSH / Cursor / 外部脚本直接调用',
        actions: h('div', { className: 'dc-row' },
          h('div', { className: 'dc-seg' },
            h('button', { type: 'button', className: 'dc-seg-btn', 'data-active': subTab === 'server' ? '' : undefined, onClick: () => setSubTab('server') }, '开放 MCP 接口'),
            h('button', { type: 'button', className: 'dc-seg-btn', 'data-active': subTab === 'models' ? '' : undefined, onClick: () => setSubTab('models') }, `自训模型 (${models.length})`)),
          h(Btn, { icon: 'refresh', kind: 'ghost', onClick: onRefresh }, '刷新')),
      },
        subTab === 'server' ? h('div', null,
          h('div', { className: 'dc-banner', 'data-tone': 'info' }, '支持 HTTP JSON-RPC 与 stdio 两种标准 MCP 接入方式：外部 Agent 或你的本地 CUDA 训练工作流可直接调用本插件探测显卡、注册微调权重、启停引擎与合成语音。'),
          mcpInfo ? h('div', { className: 'dc-list' },
            h('div', { className: 'dc-item' },
              h('div', { className: 'dc-item-main' },
                h('div', { className: 'dc-item-title' }, 'HTTP MCP 端点（POST JSON-RPC 2.0）'),
                h('code', { className: 'dc-code' }, mcpInfo.httpUrl || '/api/companion/mcp')),
              h(Btn, { icon: 'copy', onClick: () => onCopy(mcpInfo.httpUrl || '', 'HTTP MCP 地址') }, '复制')),
            h('div', { className: 'dc-item' },
              h('div', { className: 'dc-item-main' },
                h('div', { className: 'dc-item-title' }, '独立 Stdio MCP 服务命令'),
                h('code', { className: 'dc-code' }, (mcpInfo.stdioCommand || 'node') + ' ' + ((mcpInfo.stdioArgs || []).join(' ')))),
              h(Btn, { icon: 'copy', onClick: () => onCopy((mcpInfo.stdioCommand || 'node') + ' ' + ((mcpInfo.stdioArgs || []).join(' ')), 'stdio 命令') }, '复制'))) : h('div', { className: 'dc-empty' }, '正在读取 MCP 接口信息…'),
          tools.length ? h('div', { style: { marginTop: '10px' } },
            h('div', { className: 'dc-label', style: { marginTop: 0 } }, '已开放的 MCP 工具（' + tools.length + ' 个）'),
            h('div', { className: 'dc-row', style: { gap: '6px', flexWrap: 'wrap' } },
              tools.map((t) => h(Badge, { key: t.name, tone: 'ok' }, t.name)))) : null,
          h('div', { className: 'dc-row', style: { marginTop: '12px' } },
            h(Btn, { icon: 'copy', kind: 'primary', disabled: !mcpInfo || !mcpInfo.mcpJson, onClick: () => onCopy(mcpInfo && mcpInfo.mcpJson, 'MCP 配置 JSON') }, '一键复制 MCP 配置 JSON'),
            h(Btn, { kind: 'ghost', disabled: !mcpInfo || !mcpInfo.mcpJson, onClick: () => setShowJson((v) => !v) }, showJson ? '收起配置示例' : '查看配置 JSON')),
          showJson && mcpInfo && mcpInfo.mcpJson ? h('pre', { className: 'dc-pre', style: { marginTop: '8px' } }, mcpInfo.mcpJson) : null)
          : h('div', null,
            models.length ? h('div', { className: 'dc-list', style: { marginBottom: '12px' } },
              models.map((m) => h('div', { key: m.id, className: 'dc-item', 'data-on': activeCustomId === m.id ? '' : undefined },
                h('div', { className: 'dc-item-main' },
                  h('div', { className: 'dc-item-title' }, (m.name || m.id) + (activeCustomId === m.id ? '（当前选用）' : '')),
                  h('div', { className: 'dc-item-sub' }, `${m.id} · ${m.engine}` + (m.checkpointDir ? ` · 权重目录 ${shortPath(m.checkpointDir)}` : '') + (m.baseUrl ? ` · ${m.baseUrl}` : ''))),
                h('div', { className: 'dc-row', style: { gap: '6px' } },
                  activeCustomId === m.id
                    ? h(Btn, { icon: 'refresh', disabled: busy.tts, onClick: () => onDeselectModel && onDeselectModel() }, '取消选用')
                    : h(Btn, { icon: 'check', kind: 'primary', disabled: busy.tts, onClick: () => onSelectModel(m) }, '选用'),
                  h(Btn, { icon: 'trash', kind: 'danger', disabled: busy['cm-del'], onClick: () => onDeleteModel(m.id) }, '删除')))))
              : h('div', { className: 'dc-note', style: { marginBottom: '10px' } }, '还没有注册本地 CUDA 自训模型。填好下面表单或通过 MCP 工具 tts_register_custom_model 即可登记。'),
            h('div', { className: 'dc-label', style: { marginTop: 0 } }, '注册一个新的本地 CUDA 训练/微调模型'),
            h('div', { className: 'dc-row', style: { gap: '10px' } },
              h('input', { className: 'dc-input', value: form.id, placeholder: '唯一 ID（小写字母/数字/-，如 my-voice-v1）', onChange: (e) => setForm((x) => ({ ...x, id: e.target.value })) }),
              h('input', { className: 'dc-input', value: form.name, placeholder: '显示名称（如 角色微调模型）', onChange: (e) => setForm((x) => ({ ...x, name: e.target.value })) }),
              h('select', { className: 'dc-select', value: form.engine, onChange: (e) => setForm((x) => ({ ...x, engine: e.target.value })) },
                [['gpt-sovits', 'GPT-SoVITS'], ['qwen3-local', 'Qwen3-TTS'], ['qwen3-vllm', 'vLLM-Omni'], ['cosyvoice', 'CosyVoice'], ['fish-speech', 'Fish-Speech'], ['mcp-local', '外部本地 MCP'], ['custom-http', '自定义 HTTP']].map(([v, l]) => h('option', { key: v, value: v }, l)))),
            h('div', { className: 'dc-row', style: { gap: '10px', marginTop: '8px' } },
              h('input', { className: 'dc-input', value: form.checkpointDir, placeholder: '微调权重目录绝对路径（可选，如 /home/me/models/my_tts）', onChange: (e) => setForm((x) => ({ ...x, checkpointDir: e.target.value })) }),
              h('input', { className: 'dc-input', value: form.baseUrl, placeholder: '独立服务或 MCP 地址（可选，如 http://127.0.0.1:9880）', onChange: (e) => setForm((x) => ({ ...x, baseUrl: e.target.value })) })),
            form.engine === 'gpt-sovits' ? h('div', { className: 'dc-row', style: { gap: '10px', marginTop: '8px' } },
              h('input', { className: 'dc-input', value: form.gptWeights, placeholder: 'GPT 权重 (.ckpt) 绝对路径（可选）', onChange: (e) => setForm((x) => ({ ...x, gptWeights: e.target.value })) }),
              h('input', { className: 'dc-input', value: form.sovitsWeights, placeholder: 'SoVITS 权重 (.pth) 绝对路径（可选）', onChange: (e) => setForm((x) => ({ ...x, sovitsWeights: e.target.value })) })) : null,
            h('div', { className: 'dc-row', style: { gap: '10px', marginTop: '8px' } },
              h('input', { className: 'dc-input', value: form.refAudio, placeholder: '默认参考音频 WAV 绝对路径（可选）', onChange: (e) => setForm((x) => ({ ...x, refAudio: e.target.value })) }),
              h('input', { className: 'dc-input', value: form.refText, placeholder: '参考音频原文（可选）', onChange: (e) => setForm((x) => ({ ...x, refText: e.target.value })) })),
            h('div', { className: 'dc-row', style: { marginTop: '10px' } },
              h(Btn, { icon: 'save', kind: 'primary', disabled: !form.id.trim() || busy['cm-add'], onClick: submitModel }, busy['cm-add'] ? '注册中…' : '注册本地 CUDA 模型'))))
    }

    /** 独立「外观」调节页：配色主题切换与界面视觉参数调节。 */
    function AppearanceView({ theme, dirty, busy, onPatch, onPickPreset, onSave, onResetPreset, onResetDefault }) {
      const t = { ...DEFAULT_THEME, ...(theme || {}) }
      const sliders = [
        { key: 'opacity', label: '卡片不透明度', min: 0.25, max: 0.96, step: 0.01, fmt: (v) => Math.round(Number(v) * 100) + '%', hint: '调节卡片背景的不透明比例' },
        { key: 'blur', label: '背景模糊度', min: 0, max: 40, step: 1, fmt: (v) => Math.round(Number(v)) + ' px', hint: '调节卡片背景的模糊半径' },
        { key: 'saturate', label: '背景饱和度', min: 100, max: 240, step: 5, fmt: (v) => Math.round(Number(v)) + '%', hint: '调节透出背景的色彩饱和度' },
        { key: 'gloss', label: '高光描边强度', min: 0, max: 1, step: 0.02, fmt: (v) => Math.round(Number(v) * 100) + '%', hint: '调节卡片顶部反光与边框亮度' },
        { key: 'radius', label: '卡片圆角', min: 10, max: 32, step: 1, fmt: (v) => Math.round(Number(v)) + ' px', hint: '调节卡片与控件的圆角半径' },
        { key: 'glow', label: '外发光强度', min: 0, max: 1, step: 0.02, fmt: (v) => Math.round(Number(v) * 100) + '%', hint: '调节卡片和主按钮的外发光强度' },
        { key: 'fontSize', label: '基准字号', min: 12, max: 16, step: 0.5, fmt: (v) => Number(v).toFixed(1) + ' px', hint: '调节全局正文字号大小' },
      ]
      return h('div', { className: 'dc-split' },
        h('div', { className: 'dc-list', style: { gap: '16px' } },
          h(Card, { title: '配色主题', sub: '点击切换，实时预览' },
            h('div', { className: 'dc-swatch-grid' },
              Object.values(THEME_PRESETS).map((p) => h('button', {
                key: p.id, type: 'button', className: 'dc-swatch-card', 'data-active': t.preset === p.id ? '' : undefined,
                onClick: () => onPickPreset(p.id),
              },
                h('div', { className: 'dc-swatch-bar', style: { background: p.swatch } }),
                h('div', { className: 'dc-item-title' }, p.name),
                h('div', { className: 'dc-item-sub', style: { marginTop: '4px', whiteSpace: 'normal' } }, p.desc))))),
          h(Card, {
            title: '界面参数',
            sub: dirty ? '有未保存的修改，点击保存后生效' : '拖动滑块实时生效',
            actions: h('div', { className: 'dc-row' },
              h(Btn, { icon: 'save', kind: 'primary', disabled: busy['ui-save'], onClick: onSave }, busy['ui-save'] ? '保存中…' : '保存外观'),
              h(Btn, { icon: 'refresh', onClick: onResetPreset }, '重置当前主题'),
              h(Btn, { kind: 'ghost', onClick: onResetDefault }, '恢复默认')),
          },
            sliders.map((s) => h('div', { key: s.key, className: 'dc-slider-row' },
              h('div', { className: 'dc-slider-head' },
                h('span', { style: { fontWeight: 550 } }, s.label),
                h('span', { className: 'dc-slider-val' }, s.fmt(t[s.key]))),
              h('input', {
                type: 'range', className: 'dc-input', min: s.min, max: s.max, step: s.step,
                'aria-label': s.label,
                value: String(t[s.key]),
                onChange: (e) => onPatch({ [s.key]: Number(e.target.value) }),
              }),
              h('div', { className: 'dc-note', style: { fontSize: '11.5px' } }, s.hint))))),
        h('div', { className: 'dc-list', style: { gap: '16px' } },
          h(Card, { title: '实时预览', sub: '当前主题：' + ((THEME_PRESETS[t.preset] && THEME_PRESETS[t.preset].name) || t.preset) },
            h('div', { className: 'dc-row', style: { marginBottom: '12px' } },
              h(Badge, null, '不透明 ' + Math.round(t.opacity * 100) + '%'),
              h(Badge, null, '模糊 ' + Math.round(t.blur) + 'px'),
              h(Badge, null, '饱和 ' + Math.round(t.saturate) + '%'),
              h(Badge, null, '圆角 ' + Math.round(t.radius) + 'px')),
            h('div', { className: 'dc-item', style: { marginBottom: '12px' } },
              h('div', { className: 'dc-item-main' },
                h(Metric, { value: '99.8', unit: '%', label: '卡片与数值显示预览' }))),
            h('div', { className: 'dc-row' },
              h(Btn, { icon: 'save', kind: 'primary', onClick: onSave }, '保存设置'),
              h(Btn, { icon: 'refresh', onClick: onResetPreset }, '重置当前主题')))))
    }

    /** 首次安装独立 4 步新手引导页（完成后收纳到「环境」页常驻）。 */
    function OnboardingView({
      wizardStep, setWizardStep, envOk, channelOk, personaOk, voiceOk, qqReady, biliLoggedIn,
      setupPlan, setupState, setupLogId, setSetupLogId, runAllSetup, loadSetup,
      qqBind, qqBindPanel, qqBindRefresh, qqbotPatch, qqbotConfigSummary,
      loginQr, loginState, qrStateText, loginStale, biliLogin,
      projects, cwd, changeProject, draft, setDraft, setDirty, draftRef, dirty, hasDraft, savePersona, createPersona,
      tts, ttsForm, quickPickVoice, busy, onFinish, onSkip, onCyclePreset, currentPresetName,
    }) {
      const stepsMeta = [
        { idx: 0, title: '① 核心依赖', req: '必配', done: envOk, sub: envOk ? '已全部就绪' : '一键安装 uv/Python/ffmpeg/yt-dlp' },
        { idx: 1, title: '② 接通频道', req: '必配', done: channelOk, sub: channelOk ? ((qqReady ? 'QQ 已连' : '') + (qqReady && biliLoggedIn ? ' · ' : '') + (biliLoggedIn ? 'B站已登' : '')) : '绑定 QQ 或 绑定 B站' },
        { idx: 2, title: '③ 角色人格', req: '可选', done: personaOk, sub: personaOk ? `已写 ${String(draft || '').trim().length} 字` : '可去 aigengtu.com 挑提示词' },
        { idx: 3, title: '④ 语音设置', req: '可选', done: true, sub: voiceOk ? `已启用 ${tts && tts.provider}` : '默认只发文字（有更多选择）' },
      ]
      const requiredDone = envOk && channelOk
      const firstMissingRequired = !envOk ? 0 : (!channelOk ? 1 : -1)
      const setupRows = resolveSetupRows(setupPlan, setupState)
      const activeLogRow = (setupState && Array.isArray(setupState.steps) ? setupState.steps : []).find((x) => x.id === setupLogId)

      return h('div', { className: 'dc-onboard-wrap' },
        h('div', { className: 'dc-hero' },
          h('div', { className: 'dc-spread', style: { flexWrap: 'wrap', position: 'relative', zIndex: 1 } },
            h('div', { className: 'dc-hero-top' },
              h('div', { className: 'dc-avatar', 'aria-hidden': true }, h(Icon, { name: 'spark', size: 28 })),
              h('div', null,
                h('h1', null, '欢迎使用陪伴套件 · 新手快速上手'),
                h('p', null, '建议先完成第 ① 步（核心依赖）和第 ② 步（绑定 QQ 或 绑定 B站）；第 ③ 步人格和第 ④ 步语音均为可选项，随时可改。'))),
            h('div', { className: 'dc-row' },
              h(Btn, { icon: 'spark', onClick: onCyclePreset }, '主题：' + currentPresetName),
              h(Btn, { kind: 'ghost', onClick: onSkip }, '跳过引导')))),

        h('div', { className: 'dc-onboard-steps', role: 'tablist', 'aria-label': '新手配置步骤' },
          stepsMeta.map((s) => h('button', {
            key: s.idx, type: 'button', role: 'tab', 'aria-selected': wizardStep === s.idx ? 'true' : 'false',
            className: 'dc-onboard-tab', 'data-active': wizardStep === s.idx ? '' : undefined, 'data-done': s.done ? '' : undefined,
            onClick: () => setWizardStep(s.idx),
          },
            h('div', { className: 'dc-spread', style: { marginBottom: '4px' } },
              h('span', { style: { fontWeight: 650, fontSize: '13px' } }, s.title),
              h(Badge, { tone: s.done ? 'ok' : (s.req === '必配' ? 'warn' : 'neutral') }, s.done ? '已完成' : s.req)),
            h('div', { className: 'dc-note', style: { fontSize: '11.5px' } }, s.sub)))),

        wizardStep === 0 ? h(Card, {
          title: '步骤 ① · 一键安装核心运行依赖（必配）',
          sub: envOk ? '核心依赖已经全部就绪，可以直接进入下一步！' : '自动测速选最快国内镜像，安装 uv、B站 Python 环境、dashscope、ffmpeg 与 yt-dlp',
          actions: h('div', { className: 'dc-row' },
            h(Btn, { icon: 'save', kind: 'primary', disabled: busy['setup-all'] || (setupState && setupState.running), onClick: runAllSetup }, setupState && setupState.running ? '正在安装中…' : (envOk ? '重新检查/补装' : '一键安装全部核心依赖')),
            h(Btn, { icon: 'refresh', onClick: loadSetup }, '刷新状态')),
        },
          envOk ? h('div', { className: 'dc-banner', 'data-tone': 'ok' }, '所有核心运行依赖均已就绪，点击下方「下一步」即可接通 QQ 或 B站。') : null,
          setupRows.length ? h('div', { className: 'dc-stepgrid' }, setupRows.map((row, idx) => {
            const state = row.state || 'pending'
            const tone = state === 'ok' ? 'ok' : state === 'failed' ? 'warn' : 'neutral'
            const text = setupStepBadgeText(row, '待安装')
            return h('div', {
              key: row.id, className: 'dc-stepcard', 'data-state': state, role: 'button', tabIndex: 0,
              onClick: () => setSetupLogId(setupLogId === row.id ? '' : row.id),
            },
              h('div', { className: 'dc-step-name' }, (idx + 1) + '. ' + String(row.label || '').replace(/（.*?）/g, '')),
              h('div', { className: 'dc-step-meta' }, h(Badge, { tone }, text), row.detail ? h('span', null, row.detail) : null))
          })) : h('div', { className: 'dc-empty' }, '正在读取依赖状态…'),
          activeLogRow ? h('pre', { className: 'dc-pre', style: { maxHeight: '190px', marginTop: '10px' } }, activeLogRow.log || activeLogRow.hint || activeLogRow.detail || '（暂无输出）') : null) : null,

        wizardStep === 1 ? h(Card, {
          title: '步骤 ② · 接通频道：绑定 QQ 或 绑定 B站（必配 · 完成任一即可）',
          sub: 'QQ 负责私聊 / 群聊实时陪伴，B站 负责值守刷视频与私信互动；两个独立按钮，按需绑定其一或全绑',
        },
          channelOk ? h('div', { className: 'dc-banner', 'data-tone': 'ok' }, '已接通频道！可以继续绑定另一边，或直接点下方「下一步」。') : null,
          h('div', { className: 'dc-grid two' },
            h('div', { className: 'dc-block', style: { padding: '14px' }, 'data-on': qqReady ? '' : undefined },
              h('div', { className: 'dc-spread', style: { marginBottom: '8px' } },
                h('div', { className: 'dc-item-title' }, 'QQ 机器人通道'),
                h(Badge, { tone: qqReady ? 'ok' : 'warn' }, qqReady ? '已连接' : '未绑定')),
              h('div', { className: 'dc-note', style: { marginBottom: '10px' } }, '扫码绑定 QQ 机器人后，可在私聊或群里随时对话、斗图、发语音。'),
              h(Btn, { icon: 'qr', kind: qqReady ? undefined : 'primary', disabled: busy['qq-qr'], onClick: qqBindRefresh }, busy['qq-qr'] ? '出码中…' : '绑定 QQ（扫码出码）'),
              qqBindPanel),
            h('div', { className: 'dc-block', style: { padding: '14px' }, 'data-on': biliLoggedIn ? '' : undefined },
              h('div', { className: 'dc-spread', style: { marginBottom: '8px' } },
                h('div', { className: 'dc-item-title' }, 'B站 专用小号'),
                h(Badge, { tone: biliLoggedIn ? 'ok' : 'warn' }, biliLoggedIn ? '已登录' : '未登录')),
              h('div', { className: 'dc-note', style: { marginBottom: '10px' } }, '用单独开的 B站 小号扫码登录（手机确认时勾选「记住我」），自动挑视频并私信互动。'),
              h('div', { className: 'dc-row' },
                h(Btn, { icon: 'qr', kind: biliLoggedIn ? undefined : 'primary', disabled: busy['bili-login'], onClick: biliLogin }, biliLoggedIn ? '重新扫码' : (loginQr ? '刷新二维码' : '绑定 B站（扫码登录）')),
                qrStateText ? h('span', { className: 'dc-note' }, qrStateText) : null),
              loginQr ? h('div', { className: 'dc-qr-wrap', 'data-stale': loginStale ? '' : undefined },
                h('img', { className: 'dc-qr', src: loginQr, alt: 'B站 登录二维码' }),
                loginStale ? h('div', { className: 'dc-qr-mask' }, loginState === 'expired' ? '已过期' : '出错了') : null) : null)),
          h(QqbotV056Banner, { qqbotPatch, configSummary: qqbotConfigSummary, placement: 'onboarding' })) : null,

        wizardStep === 2 ? h(Card, {
          title: '步骤 ③ · 写一份角色人格（可选）',
          sub: '决定 AI 的称呼、性格与说话风格；不写也可以直接跳过，后续随时在「人格」页补充',
          actions: h(Btn, { icon: 'open', kind: 'primary', onClick: () => window.open(AIGENGTU_URL, '_blank', 'noopener') }, '去 aigengtu.com 找角色提示词 ↗'),
        },
          h('div', { className: 'dc-banner', 'data-tone': 'info' },
            h('div', null,
              '不知道怎么写人设？可以前往 ',
              h('a', { href: AIGENGTU_URL, target: '_blank', rel: 'noopener noreferrer', style: { color: 'var(--cy-cyan)', fontWeight: 650 } }, 'https://aigengtu.com/'),
              ' 找到自己想要的角色对应提示词，复制后直接粘贴到下方并保存即可（本步为可选项，也可直接点下一步跳过）。')),
          projects.length ? h('div', { style: { marginBottom: '10px' } },
            h('label', { className: 'dc-label', style: { marginTop: 0 }, htmlFor: 'dc-ob-proj' }, '目标工作区'),
            h('select', { id: 'dc-ob-proj', className: 'dc-select', value: cwd, onChange: (e) => changeProject(e.target.value) },
              projects.map((p) => h('option', { key: p.cwd, value: p.cwd }, (p.displayName || shortPath(p.cwd)) + ' — ' + p.cwd)))) : null,
          h('textarea', {
            className: 'dc-textarea', style: { minHeight: '160px' }, value: draft === null ? '' : draft, spellCheck: false,
            placeholder: '粘贴从 https://aigengtu.com/ 找到的角色提示词，或直接写下你想要的语气、称呼与性格…（也可留空跳过）',
            onChange: (e) => { setDraft(e.target.value); setDirty(true); draftRef.current.dirty = true; draftRef.current.text = e.target.value },
          }),
          h('div', { className: 'dc-row', style: { marginTop: '10px' } },
            h(Btn, { icon: 'save', kind: 'primary', disabled: busy.save || !hasDraft || cwd === '', onClick: savePersona }, busy.save ? '保存中…' : (dirty ? '保存人格' : '保存')),
            h(Btn, { icon: 'spark', disabled: busy.create || cwd === '', onClick: () => createPersona(false) }, '按内置模板生成'),
            h(Btn, { icon: 'open', onClick: () => window.open(AIGENGTU_URL, '_blank', 'noopener') }, '打开 aigengtu.com'),
            h('span', { className: 'dc-note', style: { marginLeft: 'auto' } }, '字数：' + String((draft || '').length)))) : null,

        wizardStep === 3 ? h(Card, {
          title: '步骤 ④ · 语音设置（可选 · 默认只发送文字）',
          sub: '默认不开启语音合成，不占显存/内存；你随时可以在「语音」页开启云端、本地 CUDA 开源大模型或 MCP',
        },
          h('div', { className: 'dc-banner', 'data-tone': 'info' }, '当前默认配置为「只发送文字」。这里还有更多语音选择：DeepSeek 官方云端语音（零配置）、阿里云百炼、本地 5 款 CUDA 开源大模型（样本克隆 / 写提示词），以及接入你电脑上本地 CUDA 训练语音模型的 MCP 接口。'),
          h('div', { className: 'dc-grid' },
            h('div', { className: 'dc-guide-step', 'data-done': (!ttsForm || ttsForm.provider === 'off') ? '' : undefined },
              h('div', { className: 'dc-item-title' }, '只发送文字（默认）'),
              h('div', { className: 'dc-note', style: { flex: 1 } }, '最轻量：只回复文字，语音页也会自动隐藏多余板块，保持清爽。'),
              h(Btn, { kind: (!ttsForm || ttsForm.provider === 'off') ? 'primary' : undefined, disabled: busy.tts, onClick: () => quickPickVoice('off') }, (!ttsForm || ttsForm.provider === 'off') ? '当前已选' : '切回只发文字')),
            h('div', { className: 'dc-guide-step', 'data-done': (ttsForm && ttsForm.provider === 'deepseek') ? '' : undefined },
              h('div', { className: 'dc-item-title' }, 'DeepSeek 官方云端语音'),
              h('div', { className: 'dc-note', style: { flex: 1 } }, '共用 DSH 已配好的 DeepSeek Key，零配置不占本地内存与显卡。'),
              h(Btn, { kind: (ttsForm && ttsForm.provider === 'deepseek') ? 'primary' : undefined, disabled: busy.tts, onClick: () => quickPickVoice('deepseek') }, (ttsForm && ttsForm.provider === 'deepseek') ? '已启用云端语音' : '一键启用 DeepSeek 语音')),
            h('div', { className: 'dc-guide-step' },
              h('div', { className: 'dc-item-title' }, '本地 CUDA 大模型 / 自训 MCP'),
              h('div', { className: 'dc-note', style: { flex: 1 } }, '支持 5 款开源模型自动匹配 CUDA 轮子、样本克隆 / 写提示词与本地自训 MCP 接入。'),
              h(Btn, { icon: 'spark', onClick: () => onFinish('voice') }, '进入后直接去配置语音')))) : null,

        h(Card, null,
          h('div', { className: 'dc-spread', style: { flexWrap: 'wrap' } },
            h('div', { className: 'dc-row' },
              h(Btn, { disabled: wizardStep <= 0, onClick: () => setWizardStep(Math.max(0, wizardStep - 1)) }, '上一步'),
              wizardStep < 3 ? h(Btn, { kind: 'primary', onClick: () => setWizardStep(Math.min(3, wizardStep + 1)) }, '下一步') : null,
              h('span', { className: 'dc-note' }, `必配进度：${(envOk ? 1 : 0) + (channelOk ? 1 : 0)} / 2`)),
            h('div', { className: 'dc-row' },
              requiredDone
                ? h(Btn, { icon: 'check', kind: 'primary', disabled: busy['ui-save'], onClick: () => onFinish('home') }, '完成新手引导，进入主界面')
                : h('div', { className: 'dc-row' },
                  h(Btn, { icon: 'spark', kind: 'primary', onClick: () => setWizardStep(firstMissingRequired >= 0 ? firstMissingRequired : 0) }, !envOk ? '去完成步骤 ①（核心依赖）' : '去完成步骤 ②（绑定 QQ / B站）'),
                  h(Btn, { kind: 'ghost', disabled: busy['ui-save'], onClick: onSkip }, '先跳过，稍后在「环境」页继续'))))))
    }

    /** B站 页里的「QQ 分享视频」卡片：分镜插件、yt-dlp、高清登录开关、最近一张卡片。 */
    /** DSH 对话模式（agentPreset）按版本自适应的名称兜底与工具函数 */
    const BUILTIN_PRESET_LABELS = {
      standard: '标准模式',
      chat: '聊天模式',
      ptc: 'PTC 模式',
      minimal: '极简模式',
      cordis: '创造模式',
      blank: '空白',
    }
    const BUILTIN_PRESET_LABELS_V041 = {
      ptc: '智能体模式',
      chat: '聊天模式',
      standard: '传统模式',
      minimal: '极简模式',
      blank: '空白',
    }
    const FALLBACK_PRESETS_LEGACY = [
      { id: 'chat', label: '聊天模式', description: '日常对话与聊天陪伴模式（默认）', order: 2, builtin: true },
      { id: 'standard', label: '标准模式', description: '完整对话模式，包含表情包、B站、看视频等工具', order: 1, builtin: true },
      { id: 'blank', label: '空白', description: '没有任何系统提示词、工具、技能或运行上下文的空白对话模式。', order: 6, builtin: false },
    ]
    const FALLBACK_PRESETS_V041 = [
      { id: 'ptc', label: '智能体模式', description: '编写代码、撰写文档、分析数据。开启「自动电脑操作」后，智能体还可以操作你授权的应用。', order: 1, builtin: true },
      { id: 'blank', label: '空白', description: '没有任何系统提示词、工具、技能或运行上下文的空白对话模式。', order: 6, builtin: false },
    ]
    function isDshVersionAtLeast041(raw) {
      const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(raw || '').trim())
      if (!m) return false
      const major = Number(m[1])
      const minor = Number(m[2])
      const patch = Number(m[3])
      return major > 0 || minor > 4 || (minor === 4 && patch >= 1)
    }
    function detectPresetEra(presetsInfo) {
      if (presetsInfo && typeof presetsInfo.presetEra === 'string' && presetsInfo.presetEra) {
        return presetsInfo.presetEra
      }
      if (presetsInfo && isDshVersionAtLeast041(presetsInfo.dshVersion)) return 'v041+'
      return 'v030-040'
    }
    function isQqbotV056OrLater(patch) {
      if (!patch || !patch.found) return false
      if (typeof patch.isV056OrLater === 'boolean') return patch.isV056OrLater
      const raw = String(patch.version || '')
      for (const part of raw.split(/[,\s]+/)) {
        const m = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(part.trim())
        if (!m) continue
        const major = Number(m[1])
        const minor = Number(m[2])
        const micro = Number(m[3])
        if (major > 0 || (major === 0 && (minor > 5 || (minor === 5 && micro >= 6)))) return true
      }
      return false
    }
    function getQqbotV056Status(qqbotPatch, configSummary) {
      const active = isQqbotV056OrLater(qqbotPatch)
      const cfg = configSummary && typeof configSummary === 'object' ? configSummary : null
      const freeReplyReady = Boolean(cfg && cfg.requireMention === false)
      const visionReady = Boolean(
        cfg && cfg.visionEnabled === true && String(cfg.visionProvider || '').trim() && String(cfg.visionModel || '').trim(),
      )
      const allReady = Boolean(cfg && freeReplyReady && visionReady)
      const hasPending = active && !allReady
      return { active, cfg, freeReplyReady, visionReady, allReady, hasPending }
    }
    function resolvePresetsList(presetsInfo) {
      if (presetsInfo && Array.isArray(presetsInfo.presets) && presetsInfo.presets.length > 0) {
        return presetsInfo.presets
      }
      return detectPresetEra(presetsInfo) === 'v041+' ? FALLBACK_PRESETS_V041 : FALLBACK_PRESETS_LEGACY
    }
    function formatPresetLabel(id, presetsInfo) {
      const key = String(id || '').trim()
      if (!key) return ''
      const list = presetsInfo && Array.isArray(presetsInfo.presets) ? presetsInfo.presets : []
      const hit = list.find((p) => p && p.id === key)
      if (hit && (hit.label || hit.name)) return String(hit.label || hit.name)
      const unavail = presetsInfo && presetsInfo.unavailable && typeof presetsInfo.unavailable === 'object'
        ? presetsInfo.unavailable[key]
        : null
      if (unavail && (unavail.label || unavail.name)) return String(unavail.label || unavail.name)
      const dict = detectPresetEra(presetsInfo) === 'v041+' ? BUILTIN_PRESET_LABELS_V041 : BUILTIN_PRESET_LABELS
      return dict[key] || BUILTIN_PRESET_LABELS[key] || key
    }
    function formatPresetDesc(id, presetsInfo) {
      const key = String(id || '').trim()
      if (!key) return ''
      const list = resolvePresetsList(presetsInfo)
      const hit = list.find((p) => p && p.id === key)
      if (hit && hit.description) return String(hit.description)
      const unavail = presetsInfo && presetsInfo.unavailable && typeof presetsInfo.unavailable === 'object'
        ? presetsInfo.unavailable[key]
        : null
      return (unavail && unavail.description) ? String(unavail.description) : ''
    }
    function renderPresetOptions(presetsInfo, currentValue, { includeInherit, inheritLabel } = {}) {
      const list = resolvePresetsList(presetsInfo)
      const cur = String(currentValue || '').trim()
      const opts = []
      if (includeInherit) {
        opts.push(h('option', { key: '__inherit__', value: '' }, inheritLabel || '（跟随 QQ 默认）'))
      }
      for (const p of list) {
        if (!p || !p.id) continue
        const broken = Boolean(p.broken)
        const title = String(p.label || p.name || formatPresetLabel(p.id, presetsInfo))
        opts.push(h('option', { key: p.id, value: p.id, disabled: broken }, title + (broken ? '（不可用）' : '')))
      }
      if (cur && !list.some((p) => p && p.id === cur)) {
        const isHiddenInDsh = Boolean(
          presetsInfo && presetsInfo.unavailable && typeof presetsInfo.unavailable === 'object'
          && Object.prototype.hasOwnProperty.call(presetsInfo.unavailable, cur),
        )
        const suffix = isHiddenInDsh ? '（当前 DSH 未开启）' : '（未安装）'
        opts.push(h('option', { key: '__orphan_' + cur, value: cur }, formatPresetLabel(cur, presetsInfo) + suffix))
      }
      return opts
    }

    /** @tencent-connect/dsh-qqbot v0.5.6+ 可选设置提示（引导页常显；任一项未开时在「对话与 QQ」显示；两项均开后常驻「环境」页） */
    function QqbotV056Banner({ qqbotPatch, configSummary, placement = 'chat', compact }) {
      const st = getQqbotV056Status(qqbotPatch, configSummary)
      if (!st.active) return null
      if (placement === 'chat' && !st.hasPending) return null
      if (placement === 'doctor' && !st.allReady) return null
      const ver = String((qqbotPatch && qqbotPatch.version) || '0.5.6+').trim()
      const isDoctor = placement === 'doctor'
      const title = placement === 'onboarding'
        ? `QQ 机器人 v${ver} 可选设置小提示`
        : (isDoctor ? `QQ 机器人 v${ver} 插件设置已就绪` : `QQ 机器人 v${ver} 可选功能提醒`)
      const bannerStyle = placement === 'onboarding'
        ? { marginTop: '12px', marginBottom: 0 }
        : { marginBottom: compact ? '10px' : 0 }
      return h('div', {
        className: 'dc-banner',
        'data-tone': isDoctor ? 'ok' : 'info',
        'data-placement': placement,
        role: 'status',
        style: bannerStyle,
      },
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', { style: { fontWeight: 650 } }, title),
          isDoctor
            ? h('div', { style: { marginTop: '4px', lineHeight: 1.6 } },
              '「群聊免 @ 回复」与「视觉理解」两项可选功能均已开启，后续可随时在 DSH「插件 → QQ 机器人 → 设置」按需调整。')
            : h('div', { style: { marginTop: '4px', lineHeight: 1.6 } },
              '在 DSH「插件 → QQ 机器人 → 设置」里有两项常用可选设置，可以根据你的使用习惯按需选择：', h('br'),
              '· 「群聊仅回复 @机器人的消息」：如果希望手机端设置的「可以看到全部聊天内容」「不@也可以回复」生效，可以按需关闭；习惯仅在被 @ 时回复则保持开启即可。', h('br'),
              '· 「视觉理解」与「视觉模型」：如果希望机器人在 QQ 里识别图片，可以按需开启并选择模型；只聊文字的话不开启也没关系。'),
          st.cfg ? h('div', { className: 'dc-row', style: { marginTop: '7px', gap: '6px' } },
            h(Badge, { tone: st.freeReplyReady ? 'ok' : 'neutral' }, st.freeReplyReady ? '群聊免 @ 回复：已生效' : '群聊仅回复 @：当前开启（可按需关闭）'),
            h(Badge, { tone: st.visionReady ? 'ok' : 'neutral' }, st.visionReady
              ? ('视觉理解：已开启 · ' + st.cfg.visionModel)
              : (st.cfg.visionEnabled ? '视觉理解：已开启，待选视觉模型' : '视觉理解：未开启（可按需开启）')))
            : h('div', { style: { marginTop: '5px', opacity: 0.85, fontSize: '11.5px' } },
              '暂未读取到实时配置，如需调整可直接前往 DSH「插件 → QQ 机器人 → 设置」查看。')))
    }

    /** 全局默认模型：写一次，QQ 消息和 B站 值班都用它（除非某个会话单独指定）。 */
    function GlobalModelCard({ modelsInfo, pick, saved, busy, onPick, onSave, onClear }) {
      const providers = (modelsInfo && Array.isArray(modelsInfo.providers)) ? modelsInfo.providers : []
      const providerModels = (modelsInfo && modelsInfo.models) ? modelsInfo.models : {}
      const options = pick.provider ? (providerModels[pick.provider] || []) : []
      return h(Card, {
        title: 'QQ 默认模型',
        sub: '只影响接入 QQ 的对话和 B站 值班；网页里其他对话的默认模型不会变。下面某个 QQ 会话单独指定时以那个为准',
      },
        h('div', { className: 'dc-row' },
          h('div', { style: { flex: 1 } },
            h('label', { className: 'dc-label' }, '提供商'),
            providers.length
              ? h('select', { className: 'dc-select', value: pick.provider, onChange: (e) => onPick({ provider: e.target.value, model: '' }) },
                  h('option', { value: '' }, '（用 DSH 当前默认）'),
                  providers.map((p) => h('option', { key: p.id, value: p.id }, p.label || p.id)))
              : h('input', { className: 'dc-input', value: pick.provider, placeholder: '读取中…', onChange: (e) => onPick({ provider: e.target.value, model: '' }) })),
          h('div', { style: { flex: 1 } },
            h('label', { className: 'dc-label' }, '模型'),
            options.length
              ? h('select', { className: 'dc-select', value: pick.model, disabled: !pick.provider, onChange: (e) => onPick({ ...pick, model: e.target.value }) },
                  h('option', { value: '' }, '（选一个）'),
                  options.map((m) => h('option', { key: m.id, value: m.id }, m.label || m.id)))
              : h('input', { className: 'dc-input', value: pick.model, placeholder: pick.provider ? '手填模型 id' : '先选提供商', onChange: (e) => onPick({ ...pick, model: e.target.value }) }))),
        h('div', { className: 'dc-row', style: { marginTop: '10px' } },
          h(Btn, { icon: 'save', kind: 'primary', disabled: busy['global-model'] || !pick.provider || !pick.model, onClick: onSave }, busy['global-model'] ? '保存中…' : '确认'),
          saved && saved.provider ? h(Btn, { icon: 'refresh', disabled: busy['global-model-clear'], onClick: onClear }, '清除') : null),
        h('div', { className: 'dc-note', style: { marginTop: '8px' } },
          '当前：' + (saved && saved.provider ? saved.provider + ' / ' + saved.model : '（跟随 DSH 默认）')))
    }

    /** QQ 默认模式（DSH agentPreset）：按当前 DSH 版本自动适配默认模式，只作用于 QQ 新建对话，不动网页全局默认。 */
    function GlobalPresetCard({ presetsInfo, saved, effective, fallback, busy, onSave, onRefresh }) {
      const era = detectPresetEra(presetsInfo)
      const dshVer = String((presetsInfo && presetsInfo.dshVersion) || '').trim()
      const fb = fallback || (era === 'v041+' ? 'ptc' : 'chat')
      const eff = effective || fb
      const effLabel = formatPresetLabel(eff, presetsInfo)
      const list = presetsInfo && Array.isArray(presetsInfo.presets) ? presetsInfo.presets : []
      const hasUsableFallback = list.length === 0 || list.some((p) => p && p.id === fb && !p.broken)
      const defaultTarget = !saved
        ? eff
        : (hasUsableFallback ? fb : ((presetsInfo && presetsInfo.hostDefaultPreset) || eff))
      const defaultLabel = formatPresetLabel(defaultTarget, presetsInfo)
      const desc = formatPresetDesc(eff, presetsInfo)
      const savedHidden = Boolean(
        saved && list.length > 0 && !list.some((p) => p && p.id === saved)
        && presetsInfo && presetsInfo.unavailable && Object.prototype.hasOwnProperty.call(presetsInfo.unavailable, saved),
      )
      const eraHint = era === 'v041+'
        ? ('已识别 DSH ' + (dshVer || '0.4.1+') + '：该版本默认提供「智能体模式」与内置「空白」模式'
          + (presetsInfo && (presetsInfo.chatEnabled === false || presetsInfo.legacyEnabled === false)
            ? '；如需「聊天模式」或「传统模式」，可在 DSH「设置 → 会话模式 → 高级设置」中按需开启。'
            : '。')
          + '下方每个私聊 / 群聊都可单独指定。')
        : (era === 'v02x'
          ? ('已识别 DSH ' + (dshVer || '0.2.x') + '：该版本未内置聊天模式，默认跟随「' + defaultLabel + '」，同时可选内置「空白」模式。下方每个私聊 / 群聊都可单独指定。')
          : ((dshVer ? '已识别 DSH ' + dshVer + ' · ' : '')
            + '常用模式：聊天模式（默认，适合日常对话与人格陪伴）、标准模式（全套工具，如表情包 / B站 / 看视频）、空白（无系统提示词、无工具与运行上下文）。下方每个私聊 / 群聊都可单独指定。'))
      return h(Card, {
        title: 'QQ 默认模式（DSH 模式）',
        sub: 'QQ 私聊 / 群聊新建对话时默认使用的 DSH 模式（当前版本默认：' + defaultLabel + '）；不会改动网页里其他对话的默认模式',
        actions: h('div', { className: 'dc-row', style: { gap: '6px' } },
          dshVer ? h(Badge, { tone: 'neutral' }, 'DSH ' + dshVer) : null,
          h(Btn, { icon: 'refresh', kind: 'ghost', onClick: onRefresh }, '刷新')),
      },
        h('label', { className: 'dc-label', style: { marginTop: 0 }, htmlFor: 'dc-global-preset' }, 'QQ 新建对话默认模式'),
        h('select', {
          id: 'dc-global-preset',
          className: 'dc-select',
          value: saved || '',
          disabled: Boolean(busy['global-preset']),
          onChange: (e) => onSave(e.target.value),
        }, renderPresetOptions(presetsInfo, saved || '', {
          includeInherit: true,
          inheritLabel: '（默认：' + defaultLabel + '）',
        })),
        saved ? h('div', { className: 'dc-row', style: { marginTop: '10px' } },
          h(Btn, { icon: 'refresh', disabled: Boolean(busy['global-preset']), onClick: () => onSave('') }, '恢复默认（' + defaultLabel + '）')) : null,
        savedHidden ? h('div', { className: 'dc-note', style: { marginTop: '8px' } },
          '先前保存的「' + formatPresetLabel(saved, presetsInfo) + '」在当前 DSH 版本未开启，实际已自动回落为「' + effLabel + '」；可点上方「恢复默认」或在 DSH「设置 → 会话模式 → 高级设置」中开启该模式。') : null,
        h('div', { className: 'dc-note', style: { marginTop: '8px' } },
          '当前生效：' + effLabel + (desc ? ' — ' + desc : '')),
        h('div', { className: 'dc-note', style: { marginTop: '6px' } }, eraHint))
    }

    /** 模型能力：每个模型能输入什么（文字 / 图片）；改了写回 DSH 的模型配置，DSH 看图前就按它判断。 */
    function ModelInputCard({ caps, busy, onSet, onRefresh }) {
      const providers = caps && Array.isArray(caps.providers) ? caps.providers.filter((p) => p.models.length) : []
      return h(Card, {
        title: '模型能力（输入类型）',
        sub: '勾上「图片」= 这个模型能看图；DSH 会按这里的声明决定给不给它发图片。改完立即生效。',
        actions: h(Btn, { icon: 'refresh', onClick: onRefresh }, '刷新'),
      },
        !caps ? h('div', { className: 'dc-empty' }, '读取中…')
          : providers.length === 0 ? h('div', { className: 'dc-empty' }, '没读到模型列表。')
            : h('div', { className: 'dc-list' }, providers.map((p) => h('div', { key: p.id },
              h('div', { className: 'dc-label' }, (p.label || p.id) + (p.configurable ? '' : '（这个服务的模型不能在这里改）')),
              p.models.map((m) => {
                const input = Array.isArray(m.input) ? m.input : ['text']
                const image = input.includes('image')
                const key = p.id + '/' + m.id
                return h('div', { key, className: 'dc-item' },
                  h('div', { className: 'dc-item-main' },
                    h('div', { className: 'dc-item-title', title: m.id }, m.label || m.id),
                    h('div', { className: 'dc-item-sub' }, (image ? '文字 + 图片' : '只支持文字') + ' · ' + (m.declared ? '已声明' : '继承默认'))),
                  h('div', { className: 'dc-switch-ctl' },
                    h('span', { className: 'dc-switch-state', 'data-on': image ? '' : undefined, 'aria-hidden': true }, '图片'),
                    h(Switch, { on: image, disabled: !p.configurable || busy['model-input:' + key], label: (m.label || m.id) + ' 支持图片输入', onChange: (v) => onSet(p.id, m.id, v ? ['text', 'image'] : ['text'], false) }),
                    m.declared && p.configurable ? h(Btn, { kind: 'ghost', disabled: busy['model-input:' + key], onClick: () => onSet(p.id, m.id, [], true) }, '恢复默认') : null))
              })))))
    }

    function ChatProfileCard({
      data, modelsInfo, presetsInfo, effectiveDefaultPreset, busy, draft, modelSel,
      onDraft, onModel, onSavePersona, onDeletePersona, onSaveModel, onDeleteModel,
      onWorkspace, onPreset, onNewSession, onOpenSession, onRefresh,
    }) {
      const chats = data && Array.isArray(data.chats) ? data.chats : []
      const models = data && Array.isArray(data.models) ? data.models : []
      // 模型列表用 companion 的 /models（宿主 llm 服务）；agent-md 那边只是兜底
      const providers = (modelsInfo && Array.isArray(modelsInfo.providers) && modelsInfo.providers.length)
        ? modelsInfo.providers
        : (data && Array.isArray(data.providers) ? data.providers : [])
      const providerModels = (modelsInfo && modelsInfo.models) ? modelsInfo.models : (data && data.providerModels ? data.providerModels : {})
      const modelOf = (peerKey) => models.find((m) => m.peerKey === peerKey) || {}
      const labelFor = (c) => (c.scope === 'group' ? '群聊' : '私聊') + ' · ' + String(c.peerId || '').slice(-8)
      const defPreset = effectiveDefaultPreset || (detectPresetEra(presetsInfo) === 'v041+' ? 'ptc' : 'chat')
      const defPresetLabel = formatPresetLabel(defPreset, presetsInfo)
      return h(Card, {
        title: 'QQ 会话设置（人格 / 工作区 / 模式 / 模型）',
        sub: data ? (chats.length ? '私聊和每个群各自一份，互不影响；可单独指定模式并一键按该模式新建对话' : '还没有 QQ 会话') : '读取中…',
        actions: h(Btn, { icon: 'refresh', onClick: onRefresh }, '刷新'),
      },
        !data ? h('div', { className: 'dc-empty' }, '读取中…')
          : chats.length === 0 ? h('div', { className: 'dc-empty' }, '还没有 QQ 会话。先在 QQ 里给机器人发一条消息，让网关记下私聊/群，再回来。')
            : h('div', { className: 'dc-list' },
              chats.map((c) => {
                const peerKey = c.peerKey
                const draftText = draft[peerKey]
                // 已保存的人格正文由 /chats 一起带回来：第二次打开页面要把内容填回输入框
                const shown = draftText === undefined ? String(c.content || '') : draftText
                const saved = modelOf(peerKey)
                const baseSel = { provider: saved.provider || '', model: saved.model || '', reasoningEffort: saved.reasoningEffort || '' }
                const sel = modelSel[peerKey] ? { ...baseSel, ...modelSel[peerKey] } : baseSel
                const providerOptions = providers.length ? providers : Object.keys(providerModels).map((id) => ({ id, label: id }))
                const modelOptions = sel.provider ? (providerModels[sel.provider] || []) : []
                const savedPreset = String(c.agentPreset || '').trim()
                const effPreset = String(c.effectiveAgentPreset || savedPreset || defPreset).trim()
                const effPresetLabel = formatPresetLabel(effPreset, presetsInfo)
                const sessionPreset = String(c.sessionAgentPreset || '').trim()
                return h('div', { key: peerKey, className: 'dc-block' },
                  h('div', { className: 'dc-block-head' },
                    h('div', { className: 'dc-item-main' },
                      h('div', { className: 'dc-item-title' }, labelFor(c)),
                      h('div', { className: 'dc-item-sub' },
                        (c.hasPersona ? '专属人格 ' + c.chars + ' 字' : '用项目人格')
                        + ' · 模式 ' + effPresetLabel + (savedPreset ? '（专属）' : '（默认）')
                        + (saved.provider ? ' · 模型 ' + saved.provider + '/' + saved.model : ' · 模型跟默认'))),
                    h('div', { className: 'dc-row', style: { gap: '6px' } },
                      h(Badge, null, formatPresetLabel(sessionPreset || effPreset, presetsInfo)),
                      c.hasPersona ? h(Badge, { tone: 'ok' }, '专属') : null)),
                  h('div', { className: 'dc-block-body' },
                    h('label', { className: 'dc-label', htmlFor: 'dc-cp-' + peerKey }, '这个会话的人格（留空 = 用项目人格）'),
                    h('textarea', {
                      id: 'dc-cp-' + peerKey, className: 'dc-textarea', style: { minHeight: '110px' }, spellCheck: false,
                      value: shown, placeholder: '只写这个会话的人设：说话方式、称呼、边界…',
                      onChange: (e) => onDraft(peerKey, e.target.value),
                    }),
                    h('div', { className: 'dc-row', style: { marginTop: '6px' } },
                      h(Btn, { icon: 'save', kind: 'primary', disabled: busy['chat-' + peerKey], onClick: () => onSavePersona(peerKey, shown) }, busy['chat-' + peerKey] ? '保存中…' : '保存人格'),
                      c.hasPersona ? h(Btn, { icon: 'refresh', disabled: busy['chat-del-' + peerKey], onClick: () => onDeletePersona(peerKey) }, '删除专属人格') : null),
                    h('div', { className: 'dc-note', style: { marginTop: '6px', wordBreak: 'break-all' } }, '文件：' + (c.file || '')),
                    h('div', { className: 'dc-row', style: { marginTop: '10px', alignItems: 'flex-start' } },
                      h('div', { style: { flex: '1 1 200px' } },
                        h('label', { className: 'dc-label' }, '这个会话跑在哪个工作区'),
                        (() => {
                          const list = (data && Array.isArray(data.workspaces)) ? data.workspaces : []
                          const current = c.cwd || ''
                          return h('select', {
                            className: 'dc-select', value: current,
                            disabled: Boolean(busy['chatw-' + peerKey]),
                            onChange: (e) => onWorkspace(peerKey, e.target.value),
                          },
                            h('option', { value: '' }, '（跟 QQ 网关默认目录）'),
                            list.map((w) => h('option', { key: w.cwd, value: w.cwd }, (w.displayName || w.cwd) + ' — ' + w.cwd)),
                            current && !list.some((w) => w.cwd === current) ? h('option', { value: current }, current) : null)
                        })()),
                      h('div', { style: { flex: '1 1 200px' } },
                        h('label', { className: 'dc-label', htmlFor: 'dc-cpreset-' + peerKey }, '新对话模式（DSH 模式）'),
                        h('select', {
                          id: 'dc-cpreset-' + peerKey,
                          className: 'dc-select',
                          value: savedPreset,
                          disabled: Boolean(busy['chatp-' + peerKey]),
                          onChange: (e) => onPreset(peerKey, e.target.value),
                        }, renderPresetOptions(presetsInfo, savedPreset, {
                          includeInherit: true,
                          inheritLabel: '（跟随 QQ 默认：' + defPresetLabel + '）',
                        })))),
                    h('div', { className: 'dc-row', style: { marginTop: '8px' } },
                      h(Btn, {
                        icon: 'spark', kind: 'primary',
                        disabled: Boolean(busy['chat-new-' + peerKey]),
                        onClick: () => onNewSession(peerKey, effPreset, c.cwd || ''),
                      }, busy['chat-new-' + peerKey] ? '新建中…' : '按「' + effPresetLabel + '」新建对话'),
                      c.sessionId ? h(Btn, { icon: 'open', onClick: () => onOpenSession(c.sessionId) }, '打开当前对话') : null,
                      savedPreset ? h(Btn, { icon: 'refresh', kind: 'ghost', disabled: Boolean(busy['chatp-' + peerKey]), onClick: () => onPreset(peerKey, '') }, '恢复默认模式') : null),
                    h('div', { className: 'dc-note', style: { marginTop: '4px' } },
                      '新对话模式会在点「新建对话」或 QQ 里发 /new 时生效'
                      + (sessionPreset ? '（当前绑定会话为：' + formatPresetLabel(sessionPreset, presetsInfo) + '）' : '') + '。'),
                    h('div', { className: 'dc-row', style: { marginTop: '10px', alignItems: 'flex-start' } },
                      h('div', { style: { flex: '1 1 160px' } },
                        h('label', { className: 'dc-label' }, '提供商'),
                        h('select', {
                          className: 'dc-select', value: sel.provider,
                          onChange: (e) => onModel(peerKey, { provider: e.target.value, model: '' }),
                        },
                          h('option', { value: '' }, '（跟默认模型）'),
                          providerOptions.map((p) => h('option', { key: p.id, value: p.id }, p.label || p.id)))),
                      h('div', { style: { flex: '1 1 160px' } },
                        h('label', { className: 'dc-label' }, '模型'),
                        h('select', {
                          className: 'dc-select', value: sel.model, disabled: !sel.provider,
                          onChange: (e) => onModel(peerKey, { provider: sel.provider, model: e.target.value, reasoningEffort: sel.reasoningEffort || '' }),
                        },
                          h('option', { value: '' }, '（选一个）'),
                          modelOptions.map((m) => h('option', { key: m.id, value: m.id }, m.label || m.id))))),
                    h('div', { className: 'dc-row', style: { marginTop: '6px' } },
                      h(Btn, { icon: 'save', kind: 'primary', disabled: busy['chatm-' + peerKey] || !sel.provider || !sel.model, onClick: () => onSaveModel(peerKey, sel) }, busy['chatm-' + peerKey] ? '保存中…' : '保存模型'),
                      saved.provider ? h(Btn, { icon: 'refresh', disabled: busy['chatm-del-' + peerKey], onClick: () => onDeleteModel(peerKey) }, '恢复默认模型') : null,
                      h('span', { className: 'dc-note' }, '只影响这个会话，不动全局默认')),
                    h('div', { className: 'dc-note', style: { marginTop: '6px' } },
                      '工作区决定它读哪个人格、能操作哪些文件。保存后会自动把当前 QQ 会话切到新目录（历史保留）；如果提示没切成功，下一条消息也会按新目录重建。')))
              })))
    }

    function VideoCard({ info, busy, onLogin, onSniff, onInstallYtdlp, onRefresh, biliLoggedIn }) {
      const sb = (info && info.storyboard) || { installed: false }
      const yt = (info && info.ytdlp) || { found: false }
      const card = info && info.lastCard
      const results = card && Array.isArray(card.results) ? card.results : []
      return h(Card, { title: '看视频', sub: 'QQ 里的视频链接、本地视频、yt-dlp 支持的站点，以及需要嗅探的网页播放器' },
        !info ? h('div', { className: 'dc-empty' }, '读取中…') : h('div', null,
          !sb.installed ? h('div', { className: 'dc-banner' }, '视频分镜插件（dsh-video-storyboard）没装：机器人能拿到链接，但看不了画面。装法见「环境」页。') : null,
          sb.installed && !yt.found ? h('div', { className: 'dc-banner' }, '还差 yt-dlp：分镜插件靠它拉 B站 视频。') : null,
          h('div', { className: 'dc-row', style: { marginBottom: '6px' } },
            h(Badge, { tone: sb.installed ? 'ok' : 'warn' }, sb.installed ? '分镜 v' + sb.version : '分镜未装'),
            h(Badge, { tone: yt.found ? 'ok' : 'warn' }, yt.found ? 'yt-dlp ' + yt.version : 'yt-dlp 未装'),
            h(Badge, { tone: info.ffmpeg ? 'ok' : 'warn' }, info.ffmpeg ? 'ffmpeg 已就绪' : 'ffmpeg 未装'),
            h(Badge, { tone: info.sniff ? (info.browser ? 'ok' : 'warn') : undefined },
              info.sniff ? (info.browser ? '网页嗅探已开' : '网页嗅探缺浏览器') : '网页嗅探关'),
            !yt.found ? h(Btn, { icon: 'save', disabled: busy.ytdlp, onClick: onInstallYtdlp }, busy.ytdlp ? '安装中…' : '一键装 yt-dlp') : null),
          h(ToggleRow, {
            label: '网页嗅探（yt-dlp 不认识的页面）',
            note: info.browser
              ? '用无头 Edge/Chrome 打开页面，监听播放器真正请求的视频地址；用全新临时配置，不带你的登录态。静态页面一两秒就能找到。'
              : '没找到 Edge/Chrome；先装一个，或在 ~/.dsh/video.json 里写 browserPath。',
            on: info.sniff !== false,
            disabled: busy['video-sniff'] || (!info.sniff && !info.browser),
            onChange: onSniff,
          }),
          h(ToggleRow, {
            label: '用 B站 专用号的登录看高清',
            note: info.cookiesConfigured && !info.cookiesOurs ? '你在 video.json 里自己配了 cookies，这里不改动它' : (biliLoggedIn ? '默认关：匿名最高 480P，看分镜够用。打开后会把专用号登录信息写成一份只给分镜插件用的 cookies 文件；关掉就删掉' : '要先在上面「账号」里扫码登录专用号'),
            on: info.useBiliLogin === true,
            disabled: busy['video-login'] || (!info.useBiliLogin && (!biliLoggedIn || (info.cookiesConfigured && !info.cookiesOurs))),
            onChange: onLogin,
          }),
          h('div', { className: 'dc-label' }, '最近一张收到的卡片'),
          results.length ? h('div', { className: 'dc-list' }, results.map((r, i) => h('div', { key: i, className: 'dc-item' },
            h('span', { className: 'dc-state-dot', 'data-ok': r.url ? '' : undefined, role: 'img', 'aria-label': r.url ? '拿到链接' : '没有链接' }),
            h('div', { className: 'dc-item-main' },
              h('div', { className: 'dc-item-title', title: r.title || '' }, (r.kind === 'bili' ? '哔哩哔哩：' : '') + (r.title || r.source || '（无标题）')),
              h('div', { className: 'dc-item-sub' }, r.url ? r.url : (r.kind === 'bili' ? '卡片里没有可用链接（会请对方直接发链接）' : '不是 B站 卡片'))))))
            : h('div', { className: 'dc-note' }, card ? '收到过卡片，但里面没有能识别的内容' : '还没收到过。QQ 网关重启后，对方分享一个 B站 视频就会显示在这里。'),
          h('div', { className: 'dc-row', style: { marginTop: '10px' } }, h(Btn, { icon: 'refresh', onClick: onRefresh }, '刷新')),
          h('div', { className: 'dc-note', style: { marginTop: '8px' } },
            '· 支持本机视频、直链，以及 yt-dlp 的 1700+ 站点（B站/YouTube/抖音等）；yt-dlp 认不出的网页用嗅探兜底。', h('br'),
            '· 卡片里的 b23.tv 短链会在本机解开成视频地址，只访问公开 http(s) 地址；内网/回环会被拒绝。', h('br'),
            '· 群里 QQ 只把 @机器人 的消息交给它；直接转发卡片到群里通常收不到，私聊最稳。', h('br'),
            '· 每看一个视频会花模型 token（一张分镜图约 384 token）；长视频第一次分析要下载整条视频。')))
    }

    function CompanionPage() {
      const [tab, setTab] = useState('home')
      const [busy, setBusyMap] = useState({})
      const [toast, setToast] = useState(null)
      const [agent, setAgent] = useState(null)
      const [bili, setBili] = useState(null)
      const [world, setWorld] = useState(null)
      const [mem, setMem] = useState(null)
      const [qqBind, setQqBind] = useState(null)
      const [loaded, setLoaded] = useState(false)
      const [loadErrors, setLoadErrors] = useState([])
      const [cwd, setCwd] = useState('')
      const [draft, setDraft] = useState(null)
      const [dirty, setDirty] = useState(false)
      const [createConfirm, setCreateConfirm] = useState(false)
      const [selectedChat, setSelectedChat] = useState('')
      const [expandedChats, setExpandedChats] = useState({})
      const [showAllChats, setShowAllChats] = useState(false)
      // 「要把选中的对话接到哪个 QQ 聊天」：私聊 / 每个群分别选，不再默认只接私聊
      const [bindPeer, setBindPeer] = useState('')
      const [chatProfiles, setChatProfiles] = useState(null)
      const [setupPlan, setSetupPlan] = useState(null)
      const [setupState, setSetupState] = useState(null)
      const [setupLogId, setSetupLogId] = useState('')
      const [modelsInfo, setModelsInfo] = useState(null)
      const [modelCaps, setModelCaps] = useState(null)
      const [globalModel, setGlobalModel] = useState(null)
      const [globalPick, setGlobalPick] = useState({ provider: '', model: '' })
      const [presetsInfo, setPresetsInfo] = useState(null)
      const [bindPresetByPeer, setBindPresetByPeer] = useState({})
      const [newChatPreset, setNewChatPreset] = useState('')
      const [roundPick, setRoundPick] = useState(null)
      const [topicsEdit, setTopicsEdit] = useState(null)
      const [chatDraft, setChatDraft] = useState({})
      const [chatModelSel, setChatModelSel] = useState({})
      const [loginKey, setLoginKey] = useState('')
      const [loginQr, setLoginQr] = useState('')
      const [loginState, setLoginState] = useState('')
      const [logoutConfirm, setLogoutConfirm] = useState(false)
      // 文字转语音
      const [tts, setTts] = useState(null)
      const [ttsError, setTtsError] = useState('')
      const [ttsForm, setTtsForm] = useState(null)
      const [ttsKey, setTtsKey] = useState('')
      const [voiceText, setVoiceText] = useState('')
      const [voiceBusy, setVoiceBusy] = useState('')
      const [voiceNote, setVoiceNote] = useState('')
      const [playing, setPlaying] = useState(false)
      const [ttsProbe, setTtsProbe] = useState(null)
      const [localHub, setLocalHub] = useState(null)
      const [localLogOpen, setLocalLogOpen] = useState(false)
      // 视频分镜 / QQ 分享卡片
      const [videoInfo, setVideoInfo] = useState(null)
      const [voiceList, setVoiceList] = useState(null)
      // 表情包（dsh-meme）
      const [meme, setMeme] = useState(null)
      const [memeStatus, setMemeStatus] = useState('idle')
      const [memeBusy, setMemeBusy] = useState('')
      // 图库管理：当前查看的图库、分类 / 搜索词、正在编辑的那张、上传表单
      const [memeView, setMemeView] = useState(null)
      const [memeQs, setMemeQs] = useState({ packId: '', tag: '', q: '' })
      const [memeEdit, setMemeEdit] = useState(null)
      const [memeUpload, setMemeUpload] = useState({ fileName: '', dataBase64: '', tag: '', caption: '', keywords: '' })
      const [memeFolders, setMemeFolders] = useState(null)
      const [memeFolderOpened, setMemeFolderOpened] = useState(false)
      const [memeBatch, setMemeBatch] = useState(null)
      const [memePrompt, setMemePrompt] = useState('')
      const [memePromptOpen, setMemePromptOpen] = useState(false)
      const [memeLimit, setMemeLimit] = useState(6)
      const [doctor, setDoctor] = useState(null)
      // 液态玻璃外观与首次独立引导页状态
      const [uiTheme, setUiTheme] = useState(DEFAULT_THEME)
      const [themeDirty, setThemeDirty] = useState(false)
      const [onboardingDone, setOnboardingDone] = useState(null)
      const [showWizard, setShowWizard] = useState(false)
      const [wizardStep, setWizardStep] = useState(0)
      // 本地 CUDA 语音双向 MCP 与自训模型状态
      const [mcpInfo, setMcpInfo] = useState(null)
      const [mcpProbe, setMcpProbe] = useState(null)
      const [customModels, setCustomModels] = useState([])
      const sessionsSnap = useServiceList('sessions')
      const workspacesSnap = useServiceList('workspaces')
      const alive = useRef(true)
      const draftRef = useRef({ dirty: false, text: null })
      const themeDirtyRef = useRef(false)
      const audioRef = useRef(null)
      const audioUrlRef = useRef('')
      const toastTimer = useRef(null)
      const busyRef = useRef({})
      const cwdRef = useRef('')
      const loadSeq = useRef(0)
      const appliedSeq = useRef(0)
      const polling = useRef(false)
      const wizardOpen = Boolean(showWizard || (loaded && onboardingDone === false))

      cwdRef.current = cwd

      // QQ 默认 DSH 对话模式（优先 /api/companion/presets，兜底 /api/companion/state.defaultPreset，按 DSH 版本自动选择）
      const effectivePresetsInfo = useMemo(() => {
        const dshVersion = String(
          (presetsInfo && presetsInfo.dshVersion)
          || (mem && mem.dshVersion)
          || (mem && mem.defaultPreset && mem.defaultPreset.dshVersion)
          || '',
        ).trim()
        const presetEra = String(
          (presetsInfo && presetsInfo.presetEra)
          || (mem && mem.presetEra)
          || (mem && mem.defaultPreset && mem.defaultPreset.presetEra)
          || '',
        ).trim()
        if (presetsInfo) {
          return {
            ...presetsInfo,
            ...(dshVersion ? { dshVersion } : {}),
            ...(presetEra ? { presetEra } : {}),
          }
        }
        return (dshVersion || presetEra) ? { dshVersion, presetEra } : null
      }, [presetsInfo, mem])
      const eraFallbackPreset = detectPresetEra(effectivePresetsInfo) === 'v041+' ? 'ptc' : 'chat'
      const fallbackDefaultPreset = String(
        (effectivePresetsInfo && effectivePresetsInfo.defaultPreset)
        || (mem && mem.defaultPreset && mem.defaultPreset.fallback)
        || eraFallbackPreset,
      ).trim() || eraFallbackPreset
      const savedDefaultPreset = String(
        (effectivePresetsInfo && typeof effectivePresetsInfo.savedDefaultPreset === 'string')
          ? effectivePresetsInfo.savedDefaultPreset
          : ((mem && mem.defaultPreset && typeof mem.defaultPreset.saved === 'string') ? mem.defaultPreset.saved : ''),
      ).trim()
      const effectiveDefaultPreset = String(
        (effectivePresetsInfo && effectivePresetsInfo.effectiveDefaultPreset)
        || (mem && mem.defaultPreset && mem.defaultPreset.effective)
        || savedDefaultPreset
        || fallbackDefaultPreset
        || eraFallbackPreset,
      ).trim() || eraFallbackPreset

      const stopAudio = useCallback(() => {
        const audio = audioRef.current
        audioRef.current = null
        if (audio) { try { audio.pause(); audio.removeAttribute('src'); audio.load() } catch { /* ignore */ } }
        if (audioUrlRef.current) { try { URL.revokeObjectURL(audioUrlRef.current) } catch { /* ignore */ } audioUrlRef.current = '' }
      }, [])

      useEffect(() => () => {
        alive.current = false
        if (toastTimer.current) clearTimeout(toastTimer.current)
        stopAudio()
      }, [stopAudio])

      // 同一时间只显示一条提示；新的顶掉旧的，错误多停一会儿。
      const say = useCallback((text, tone) => {
        if (!alive.current) return
        if (toastTimer.current) clearTimeout(toastTimer.current)
        setToast({ text: String(text || ''), tone: tone || '' })
        toastTimer.current = setTimeout(() => { toastTimer.current = null; if (alive.current) setToast(null) }, tone === 'err' ? 7000 : 4200)
      }, [])

      const dismissToast = useCallback(() => {
        if (toastTimer.current) { clearTimeout(toastTimer.current); toastTimer.current = null }
        setToast(null)
      }, [])

      // 每个动作有自己的忙碌标记：一个动作结束不会把另一个还在跑的按钮放开；同一个动作跑着时重复点击直接忽略。
      const runBusy = useCallback(async (key, fn) => {
        if (busyRef.current[key]) return undefined
        busyRef.current[key] = true
        setBusyMap((m) => ({ ...m, [key]: true }))
        try {
          return await fn()
        } finally {
          delete busyRef.current[key]
          if (alive.current) setBusyMap((m) => { const n = { ...m }; delete n[key]; return n })
        }
      }, [])

      const load = useCallback(async (nextCwd) => {
        const target = typeof nextCwd === 'string' ? nextCwd : cwdRef.current
        const seq = ++loadSeq.current
        const [agentRes, biliRes, worldRes, memRes, qqRes] = await Promise.allSettled([
          get(AG + '/state' + (target ? '?path=' + encodeURIComponent(target) : '')),
          get(BILI + '/status'),
          get(WORLD + '/console/snapshot'),
          get(CC + '/state'),
          fetchQqBindState(),
        ])
        // 更晚发出的那次已经回来过了：这次是旧数据，丢掉，免得切项目后被旧结果盖回去。
        if (!alive.current || seq < appliedSeq.current) return
        appliedSeq.current = seq
        if (agentRes.status === 'fulfilled') setAgent(agentRes.value)
        if (biliRes.status === 'fulfilled') setBili(biliRes.value)
        if (worldRes.status === 'fulfilled') setWorld(worldRes.value)
        if (memRes.status === 'fulfilled') setMem(memRes.value)
        const qqLiveByService = Boolean(memRes.status === 'fulfilled' && memRes.value && memRes.value.qqService && memRes.value.qqService.available)
        if (qqRes.status === 'fulfilled') setQqBind(qqRes.value)
        else if (qqLiveByService) setQqBind((prev) => prev || { phase: 'bound', viaService: true })
        const failed = []
        if (agentRes.status === 'rejected') failed.push('人格 / QQ（dsh-agent-md）')
        if (biliRes.status === 'rejected') failed.push('B站 值班（dsh-bili-scroll）')
        if (worldRes.status === 'rejected') failed.push('记忆（dsh-world）')
        if (memRes.status === 'rejected') failed.push('本插件 /api/companion')
        if (qqRes.status === 'rejected' && !qqLiveByService) failed.push('QQ 网关')
        setLoadErrors((prev) => (prev.join('|') === failed.join('|') ? prev : failed))
        setLoaded(true)
      }, [])

      const loadTts = useCallback(async () => {
        try {
          const d = await get(CC + '/tts')
          if (!alive.current) return
          if (d && d.config) { setTts(d.config); setTtsError('') }
        } catch (error) { if (alive.current) setTtsError(errText(error)) }
      }, [])

      const loadLocalHub = useCallback(async (refreshHw = false) => {
        try {
          const d = await get(CC + '/tts/engines' + (refreshHw ? '?refresh=1' : ''))
          if (alive.current && d) setLocalHub(d)
        } catch { /* 旧宿主没有这个接口 */ }
      }, [])

      const loadVoices = useCallback(async () => {
        try { const d = await get(CC + '/voices'); if (alive.current) setVoiceList(d) } catch { /* 旧宿主没有这个接口 */ }
      }, [])

      const loadMcpInfo = useCallback(async () => {
        try {
          const d = await get(CC + '/tts/mcp/info')
          if (!alive.current || !d) return
          setMcpInfo(d)
          if (Array.isArray(d.customModels)) setCustomModels(d.customModels)
        } catch { /* 旧宿主没有这个接口 */ }
      }, [])

      const loadVideo = useCallback(async () => {
        try { const d = await get(CC + '/video'); if (alive.current) setVideoInfo(d) } catch { if (alive.current) setVideoInfo((v) => v || { error: true }) }
      }, [])

      const loadModelCaps = useCallback(async () => {
        try { const d = await get(CC + '/models/capabilities'); if (alive.current && d) setModelCaps(d) } catch { if (alive.current) setModelCaps((v) => v || { providers: [] }) }
      }, [])

      const setModelInputType = useCallback((provider, model, input, reset) => runBusy('model-input:' + provider + '/' + model, async () => {
        try {
          const r = await post(CC + '/models/input', { provider, model, input, reset })
          const eff = r && Array.isArray(r.effective) ? (r.effective.includes('image') ? '文字 + 图片' : '只支持文字') : ''
          say((reset ? '已恢复默认' : '已保存') + '：' + model + (eff ? '（DSH 现在认为：' + eff + '）' : ''), 'ok')
        } catch (error) { say('改不了：' + errText(error), 'err') }
        await loadModelCaps()
      }), [runBusy, say, loadModelCaps])

      const loadModels = useCallback(async () => {
        try { const d = await get(CC + '/models'); if (alive.current && d) setModelsInfo(d) } catch { /* 拿不到就空着 */ }
      }, [])

      // B站 配置读回来后，把「值班模型 / 关注什么」的草稿同步成服务端的值（只同步一次，之后由用户编辑）。
      // ⚠️ 依赖里不能直接写 biliCfg：它在下面才声明，写进依赖数组会在首帧抛 TDZ（整页白屏）。
      useEffect(() => {
        const cfg = bili && bili.config ? bili.config : null
        if (!cfg) return
        setRoundPick((prev) => (prev !== null ? prev : { provider: String(cfg.roundProvider || ''), model: String(cfg.roundModel || '') }))
        setTopicsEdit((prev) => (prev !== null ? prev : String(cfg.focusTopics || '')))
      }, [bili])

      const loadGlobalModel = useCallback(async () => {
        try {
          const d = await get(CC + '/model')
          if (!alive.current || !d) return
          setGlobalModel(d)
          const saved = d.saved || {}
          // 没保存过就空着（= 跟随 DSH 默认）；不要拿 DSH 全局默认回填，否则看起来像被插件改过
          const provider = saved.provider || ''
          const model = saved.model || ''
          setGlobalPick((prev) => (prev.provider === provider && prev.model === model ? prev : { provider, model }))
        } catch { /* 旧宿主没有这个接口 */ }
      }, [])

      const loadPresets = useCallback(async () => {
        try {
          const d = await get(CC + '/presets')
          if (alive.current && d) setPresetsInfo(d)
        } catch { /* 旧宿主没有这个接口 */ }
      }, [])

      const loadSetup = useCallback(async () => {
        try {
          const [plan, status] = await Promise.all([get(CC + '/setup/plan'), get(CC + '/setup/status')])
          if (!alive.current) return
          if (plan && Array.isArray(plan.steps)) setSetupPlan(plan.steps)
          if (status) setSetupState(status)
        } catch { /* 旧宿主没有这些接口 */ }
      }, [])

      const saveGlobalModel = useCallback(() => runBusy('global-model', async () => {
        try {
          const r = await post(CC + '/model', { provider: globalPick.provider, model: globalPick.model })
          if (r && r.ok) {
            const live = r && r.applied && Number(r.applied.changed) > 0 ? '，正在用的 ' + r.applied.changed + ' 个 QQ 会话已立刻切换' : ''
            say('QQ 默认模型已保存' + live + '（只影响接入 QQ 的对话和 B站 值班）', 'ok')
          } else say('保存失败：' + String((r && r.error) || '未知'), 'err')
          await loadGlobalModel()
        } catch (error) { say('保存失败：' + errText(error), 'err') }
      }), [runBusy, globalPick, loadGlobalModel, say])

      const clearGlobalModel = useCallback(() => runBusy('global-model-clear', async () => {
        try {
          await post(CC + '/model/clear', {})
          say('已清除。QQ 新会话改为跟随 DSH 自己的默认模型', 'ok')
          await loadGlobalModel()
        } catch (error) { say('清除失败：' + errText(error), 'err') }
      }), [runBusy, loadGlobalModel, say])

      const saveRoundModel = useCallback(() => runBusy('round-model', async () => {
        try {
          const cfg = (bili && bili.config) ? bili.config : {}
          const pick = roundPick || { provider: String(cfg.roundProvider || ''), model: String(cfg.roundModel || '') }
          const roundProvider = String(pick.provider || '').trim()
          const roundModel = String(pick.model || '').trim()
          await post(BILI + '/config', biliConfigPayload({ roundProvider, roundModel }))
          setRoundPick({ provider: roundProvider, model: roundModel })
          await load()
          say('B站 值班模型已保存', 'ok')
        } catch (error) { say('保存失败：' + errText(error), 'err') }
      }), [runBusy, roundPick, bili, load, say])

      const runAllSetup = useCallback(() => runBusy('setup-all', async () => {
        try {
          const r = await post(CC + '/setup/run', {})
          if (r && r.ok) say(r.busy ? '已经在装了' : '开始按顺序安装全部依赖', 'ok')
          await loadSetup()
        } catch (error) { say('启动安装失败：' + errText(error), 'err') }
      }), [runBusy, loadSetup, say])

      const loadChats = useCallback(async () => {
        try {
          const d = await get(AG + '/chats')
          if (alive.current && d) setChatProfiles(d)
        } catch { /* 旧版 agent-md 没有这个接口 */ }
      }, [])

      const loadMeme = useCallback(async () => {
        setMemeStatus((s) => (s === 'ok' ? s : 'loading'))
        try {
          const d = await post('/dsh-memes-api', { op: 'getMemeRoot' })
          if (!alive.current) return
          if (d && d.ok) { setMeme(d); setMemeStatus('ok') } else setMemeStatus('missing')
        } catch (error) {
          if (!alive.current) return
          // 404 = 没装 dsh-meme；别的错误是装了但没答上
          setMemeStatus(error && error.status === 404 ? 'missing' : 'error')
        }
      }, [])

      const loadMemeView = useCallback(async (query) => {
        const q = query || {}
        try {
          const qs = new URLSearchParams()
          if (q.packId) qs.set('packId', q.packId)
          if (q.tag) qs.set('tag', q.tag)
          if (q.q) qs.set('q', q.q)
          const url = '/dsh-memes-api' + (qs.toString() ? '?' + qs.toString() : '')
          const d = await get(url)
          if (alive.current && d && d.ok) setMemeView(d)
          return d && d.ok ? d : null
        } catch (error) { say('读图库失败：' + errText(error), 'err'); return null }
      }, [say])

      const loadMemeFolders = useCallback(async () => {
        try {
          const d = await get(CC + '/meme/folders')
          if (alive.current && d) setMemeFolders(d)
        } catch { /* 老宿主没有这个接口就只显示路径提示 */ }
      }, [])

      const checkDoctor = useCallback(() => runBusy('doctor-check', async () => {
        try {
          const d = await get(CC + '/doctor')
          if (d && alive.current) setDoctor(d)
        } catch (error) { say('体检失败：' + errText(error), 'err') }
      }), [runBusy, say])

      const installDashscope = useCallback(() => runBusy('doctor-install', async () => {
        try {
          const r = await post(CC + '/doctor/install', { what: 'dashscope' })
          if (r && r.ok) say('dashscope 装好了', 'ok')
          else say('安装失败：' + String((r && (r.error || r.output)) || '看安装日志').slice(-400), 'err')
        } catch (error) { say('安装失败：' + errText(error), 'err') }
        await checkDoctor()
      }), [runBusy, checkDoctor, say])

      const saveChatPersona = useCallback((peerKey, fallbackText) => runBusy('chat-' + peerKey, async () => {
        try {
          let text = chatDraft[peerKey]
          if (text === undefined) {
            if (fallbackText !== undefined) {
              text = String(fallbackText)
            } else {
              const row = (chatProfiles && Array.isArray(chatProfiles.chats)) ? chatProfiles.chats.find((c) => c.peerKey === peerKey) : null
              text = row ? String(row.content || '') : ''
            }
          }
          const r = await post(AG + '/chats/persona', { peerKey, text })
          if (r && r.ok) {
            say('这个 QQ 会话的人格已保存', 'ok')
            // 保存成功后清掉本地草稿，重新用服务端正文（否则重开页面/刷新时会显示旧草稿）
            setChatDraft((prev) => { const next = { ...prev }; delete next[peerKey]; return next })
            await loadChats()
          } else {
            say('保存失败：' + String((r && r.error) || '未知'), 'err')
          }
        } catch (error) { say('保存失败：' + errText(error), 'err') }
      }), [runBusy, chatDraft, chatProfiles, loadChats, say])

      const removeChatPersona = useCallback((peerKey) => runBusy('chat-del-' + peerKey, async () => {
        try {
          await post(AG + '/chats/persona/delete', { peerKey })
          say('已删除这个会话的人格，改回项目人格', 'ok')
          setChatDraft((prev) => { const next = { ...prev }; delete next[peerKey]; return next })
          await loadChats()
        } catch (error) { say('删除失败：' + errText(error), 'err') }
      }), [runBusy, loadChats, say])

      const saveChatWorkspace = useCallback((peerKey, cwd) => runBusy('chatw-' + peerKey, async () => {
        try {
          const r = await post(AG + '/chats/workspace', { peerKey, cwd: String(cwd || '') })
          if (r && r.ok) {
            const applied = r.applied || {}
            say(r.cwd
              ? (applied.unchanged ? '工作区没变' : '这个 QQ 会话的工作区已保存' + (applied.rebuilt ? '，当前会话已切到新目录（历史保留）' : '，下一条消息会按新目录重建会话'))
              : '已恢复成 QQ 网关默认目录', 'ok')
          } else say('保存失败：' + String((r && r.error) || '未知'), 'err')
          await loadChats()
        } catch (error) { say('保存失败：' + errText(error), 'err') }
      }), [runBusy, loadChats, say])

      const saveGlobalPreset = useCallback((nextPreset) => runBusy('global-preset', async () => {
        try {
          const val = String(nextPreset || '').trim()
          const r = await post(CC + '/preset', { agentPreset: val })
          if (r && r.ok) {
            const eff = r.effectiveDefaultPreset || val || fallbackDefaultPreset || eraFallbackPreset
            const label = formatPresetLabel(eff, effectivePresetsInfo)
            say(val ? 'QQ 默认模式已保存为「' + label + '」（新建 QQ 对话时生效）' : '已恢复 QQ 默认模式为「' + label + '」', 'ok')
          } else {
            say('保存失败：' + String((r && r.error) || '未知'), 'err')
          }
          await Promise.all([loadPresets(), loadChats(), load()])
        } catch (error) { say('保存失败：' + errText(error), 'err') }
      }), [runBusy, fallbackDefaultPreset, eraFallbackPreset, effectivePresetsInfo, loadPresets, loadChats, load, say])

      const saveChatPreset = useCallback((peerKey, nextPreset) => runBusy('chatp-' + peerKey, async () => {
        try {
          const val = String(nextPreset || '').trim()
          const r = await post(AG + '/chats/preset', { peerKey, agentPreset: val })
          if (r && r.ok) {
            const eff = r.effectiveAgentPreset || val || effectiveDefaultPreset || eraFallbackPreset
            const label = formatPresetLabel(eff, effectivePresetsInfo)
            say(val ? '这个 QQ 会话的新对话模式已设为「' + label + '」（新建对话或发 /new 时生效）' : '已恢复跟随 QQ 默认模式（' + label + '）', 'ok')
            setBindPresetByPeer((prev) => {
              if (!prev || !(peerKey in prev)) return prev
              const next = { ...prev }
              delete next[peerKey]
              return next
            })
          } else {
            say('保存失败：' + String((r && r.error) || '未知'), 'err')
          }
          await Promise.all([loadChats(), load()])
        } catch (error) { say('保存失败：' + errText(error), 'err') }
      }), [runBusy, effectiveDefaultPreset, eraFallbackPreset, effectivePresetsInfo, loadChats, load, say])

      const createQqSession = useCallback((peerKey, agentPreset, peerCwd) => {
        if (!peerKey) { say('先选一个 QQ 聊天（私聊 / 群聊）', 'err'); return undefined }
        return runBusy('chat-new-' + peerKey, async () => {
          try {
            const chosen = String(agentPreset || '').trim() || effectiveDefaultPreset || eraFallbackPreset
            const payload = {
              peerKey,
              agentPreset: chosen,
              ...(peerCwd ? { cwd: peerCwd } : {}),
            }
            const r = await post(AG + '/chats/new-session', payload)
            if (r && r.ok && r.sessionId) {
              const actual = r.agentPreset || chosen
              const label = formatPresetLabel(actual, effectivePresetsInfo)
              setSelectedChat(r.sessionId)
              const detail = r.reloadDetail && typeof r.reloadDetail === 'object' ? r.reloadDetail : null
              if (r.reload === false && detail && detail.message) {
                say('已按「' + label + '」新建对话并写入绑定；' + String(detail.message), 'err')
              } else if (detail && detail.via === 'switchSession') {
                say('已按「' + label + '」新建对话并绑定到这个 QQ 聊天（已即时切换）', 'ok')
              } else {
                say('已按「' + label + '」新建对话并绑定到这个 QQ 聊天' + (r.reload ? '（网关已重载）' : ''), 'ok')
              }
              await Promise.all([load(), loadChats()])
            } else {
              say('新建失败：' + String((r && r.error) || '未知'), 'err')
            }
          } catch (error) { say('新建失败：' + errText(error), 'err') }
        })
      }, [runBusy, effectiveDefaultPreset, eraFallbackPreset, effectivePresetsInfo, load, loadChats, say])

      const saveChatModel = useCallback((peerKey, fallbackSel) => runBusy('chatm-' + peerKey, async () => {
        try {
          const savedList = (chatProfiles && Array.isArray(chatProfiles.models)) ? chatProfiles.models : []
          const savedRow = savedList.find((m) => m.peerKey === peerKey) || {}
          const base = fallbackSel || { provider: savedRow.provider || '', model: savedRow.model || '', reasoningEffort: savedRow.reasoningEffort || '' }
          const sel = chatModelSel[peerKey] ? { ...base, ...chatModelSel[peerKey] } : base
          const provider = String(sel.provider || '').trim()
          const model = String(sel.model || '').trim()
          if (!provider || !model) { say('请先选择提供商和模型', 'err'); return }
          const r = await post(AG + '/chats/model', { peerKey, provider, model, reasoningEffort: sel.reasoningEffort || '' })
          if (r && r.ok) {
            say('这个 QQ 会话的模型已保存', 'ok')
            setChatModelSel((prev) => { const next = { ...prev }; delete next[peerKey]; return next })
            await loadChats()
          } else {
            say('保存失败：' + String((r && r.error) || '未知'), 'err')
          }
        } catch (error) { say('保存失败：' + errText(error), 'err') }
      }), [runBusy, chatModelSel, chatProfiles, loadChats, say])

      const removeChatModel = useCallback((peerKey) => runBusy('chatm-del-' + peerKey, async () => {
        try {
          await post(AG + '/chats/model/delete', { peerKey })
          say('已删除指定模型，回到默认模型', 'ok')
          setChatModelSel((prev) => { const next = { ...prev }; delete next[peerKey]; return next })
          await loadChats()
        } catch (error) { say('删除失败：' + errText(error), 'err') }
      }), [runBusy, loadChats, say])

      const setupBili = useCallback(() => runBusy('bili-setup', async () => {
        try {
          const r = await post(CC + '/bili/setup', {})
          if (r && r.ok) say(r.busy ? 'B站 环境正在装（后台），看 B站 页日志' : 'B站 环境开始配置（后台）', 'ok')
          else say('配置失败：' + String((r && (r.error || r.hint)) || '看 B站 日志').slice(-400), 'err')
        } catch (error) { say('配置失败：' + errText(error), 'err') }
        await checkDoctor()
        await load()
      }), [runBusy, checkDoctor, load, say])

      const repairEngines = useCallback(() => runBusy('engines-repair', async () => {
        try {
          const r = await post(CC + '/engines/repair', {})
          if (r && r.ok) say('内置引擎已重新挂载', 'ok')
          else say('重新挂载失败：' + String((r && (r.error || r.detail)) || '看插件日志').slice(-400), 'err')
        } catch (error) { say('重新挂载失败：' + errText(error), 'err') }
        await checkDoctor()
        await load()
      }), [runBusy, checkDoctor, load, say])

      const patchQqbot = useCallback(() => runBusy('doctor-patch', async () => {
        try {
          const r = await post(CC + '/qqbot/patch', {})
          if (r && r.ok) say(r.changed ? '补丁已写入；重启 DSH 后生效' : 'QQ 网关已经是补丁状态', 'ok')
          else say('补丁失败：' + String((r && (r.error || r.detail)) || '看插件日志').slice(-400), 'err')
        } catch (error) { say('补丁失败：' + errText(error), 'err') }
        await checkDoctor()
      }), [runBusy, checkDoctor, say])

      // 切项目（以及第一次打开）时立刻拉一次
      useEffect(() => { load(cwd) }, [cwd, load])

      // 15 秒轮询；页面藏起来时不跑，切回来马上补一次。上一轮没回来就跳过这一轮。
      useEffect(() => {
        const poll = async () => {
          if (document.hidden || polling.current) return
          polling.current = true
          try { await load() } finally { polling.current = false }
        }
        const timer = setInterval(poll, 15000)
        const onVisible = () => { if (!document.hidden) poll() }
        document.addEventListener('visibilitychange', onVisible)
        return () => { clearInterval(timer); document.removeEventListener('visibilitychange', onVisible) }
      }, [load])

      useEffect(() => { loadTts(); loadMeme() }, [loadTts, loadMeme])

      // 同步服务端持久化的外观主题与新手引导状态（用户正在调滑块时不被轮询覆盖）
      useEffect(() => {
        const ui = mem && mem.ui ? mem.ui : null
        if (!ui) return
        setOnboardingDone((prev) => (prev === null ? ui.onboardingDone === true : prev))
        if (ui.theme && !themeDirtyRef.current) {
          setUiTheme((prev) => ({ ...prev, ...ui.theme }))
        }
      }, [mem])

      // 独立首次引导页打开时加载核心依赖与视频检测状态
      useEffect(() => {
        if (!wizardOpen) return
        loadSetup()
        loadVideo()
        loadTts()
      }, [wizardOpen, loadSetup, loadVideo, loadTts])

      // 只在这几个页签打开时才拉重数据（表情包索引、环境体检），平时不跑。
      useEffect(() => {
        if (tab === 'voice') { loadTts(); loadLocalHub(false); loadVoices(); loadMcpInfo() }
        if (tab === 'bili' || tab === 'home') loadVideo()
        if (tab === 'chat') loadChats()
        if (tab === 'meme') { loadMeme(); loadMemeView({}); loadMemeFolders() }
        if (tab === 'doctor') { checkDoctor(); loadVideo(); loadSetup(); loadModels() }
        if (tab === 'bili' || tab === 'chat') { loadModels() }
        if (tab === 'chat') loadModelCaps()
        if (tab === 'chat') loadGlobalModel()
        if (tab === 'chat') loadPresets()
      }, [tab, loadTts, loadLocalHub, loadVoices, loadMcpInfo, loadVideo, loadMeme, loadMemeView, loadMemeFolders, loadChats, checkDoctor, loadSetup, loadModels, loadModelCaps, loadGlobalModel, loadPresets])

      // 一键安装在跑：每 2 秒拉一次进度（「环境」页或独立引导页开着时）。
      const setupRunning = Boolean(setupState && setupState.running)
      useEffect(() => {
        if (!setupRunning || (tab !== 'doctor' && !wizardOpen)) return undefined
        const timer = setInterval(() => { if (!document.hidden) loadSetup() }, 2000)
        return () => clearInterval(timer)
      }, [setupRunning, tab, wizardOpen, loadSetup])

      // 任意本地语音引擎在装 / 在启动时，语音页每 3 秒看一次进度；停下来就不再轮询。
      const localBusy = Boolean(localHub && localHub.engines && Object.values(localHub.engines).some((e) =>
        (e && e.install && e.install.state === 'running')
        || (e && e.server && ['starting', 'loading', 'stopping'].includes(e.server.state))))
      useEffect(() => {
        if (tab !== 'voice' || !localBusy) return undefined
        const timer = setInterval(() => { if (!document.hidden) loadLocalHub(false) }, 3000)
        return () => clearInterval(timer)
      }, [tab, localBusy, loadLocalHub])

      // 首次拿到当前项目目录
      useEffect(() => {
        if (cwd !== '') return
        const guess = (agent && agent.current && agent.current.cwd) || ''
        if (guess !== '') { setCwd(guess); return }
        const projects = (agent && Array.isArray(agent.workspaces)) ? agent.workspaces : []
        if (projects.length > 0 && projects[0].cwd) setCwd(projects[0].cwd)
      }, [agent, cwd])

      // 切换项目 / 拿到项目正文时填进编辑器（没改过才填）
      useEffect(() => {
        if (!agent) return
        const target = cwd !== '' ? cwd : (agent.current ? agent.current.cwd : '')
        const row = (agent.projects || []).find((p) => samePath(p.cwd, target))
        const content = row ? row.content : ''
        if (!draftRef.current.dirty) { setDraft(content); draftRef.current.text = content; setDirty(false) }
      }, [agent, cwd])

      useEffect(() => {
        if (!tts || ttsForm !== null) return
        setTtsForm(ttsConfigToForm(tts))
      }, [tts, ttsForm])

      // 扫码登录轮询：上一次请求回来后再排下一次，网慢时不会叠起来。
      useEffect(() => {
        if (loginKey === '') return undefined
        let stopped = false
        let timer = null
        const tick = async () => {
          try {
            const r = await post(BILI + '/login/poll', { key: loginKey })
            if (stopped || !alive.current) return
            if (r && r.state === 'ok') {
              setLoginKey(''); setLoginQr(''); setLoginState('ok')
              say('B站 登录成功', 'ok')
              load()
              return
            }
            if (r && (r.state === 'expired' || r.state === 'unknown')) {
              setLoginKey('')
              setLoginState(r.state === 'expired' ? 'expired' : 'error')
              return
            }
            if (r && r.state) setLoginState(r.state)
          } catch { /* 下一次再试 */ }
          if (!stopped) timer = setTimeout(tick, 3000)
        }
        timer = setTimeout(tick, 3000)
        return () => { stopped = true; if (timer) clearTimeout(timer) }
      }, [loginKey, load, say])

      const projects = useMemo(() => {
        const list = (agent && Array.isArray(agent.workspaces)) ? agent.workspaces.slice() : []
        const currentCwd = agent && agent.current ? agent.current.cwd : ''
        if (currentCwd && !list.some((w) => samePath(w.cwd, currentCwd))) {
          list.unshift({ cwd: currentCwd, displayName: (agent.current && agent.current.displayName) || shortPath(currentCwd), sources: [] })
        }
        return list
      }, [agent])

      const workspaceId = useMemo(() => {
        const items = (workspacesSnap && Array.isArray(workspacesSnap.items)) ? workspacesSnap.items : []
        const found = items.find((w) => samePath(w.path, cwd))
        return found ? found.workspaceId : ''
      }, [workspacesSnap, cwd])

      const conversations = useMemo(() => {
        const byId = (sessionsSnap && sessionsSnap.byId) ? sessionsSnap.byId : {}
        const list = []
        for (const id of Object.keys(byId)) {
          const row = byId[id]
          if (!row) continue
          if (cwd !== '' && !samePath(row.cwd, cwd)) continue
          list.push({
            id,
            title: row.displayTitle || row.title || id,
            updatedAt: Number(row.updatedAt) || 0,
            running: row.running === true,
            cwd: row.cwd || '',
            agentPreset: String(row.agentPreset || row.preset || (row.header && row.header.agentPreset) || ''),
          })
        }
        list.sort((a, b) => b.updatedAt - a.updatedAt)
        return list
      }, [sessionsSnap, cwd])

      useEffect(() => {
        if (selectedChat !== '') return
        if (conversations.length > 0) setSelectedChat(conversations[0].id)
      }, [conversations, selectedChat])

      const copy = useCallback(async (text, what) => {
        const value = String(text || '')
        if (value === '') { say('没有可复制的内容', 'err'); return }
        if (await copyText(value)) say('已复制' + (what ? what : ''), 'ok')
        else say('复制失败；浏览器不让写剪贴板', 'err')
      }, [say])

      const changeProject = useCallback((next) => {
        if (next === cwdRef.current) return
        if (draftRef.current.dirty && !window.confirm('人格正文有未保存的修改，切换项目会丢掉这些修改。继续切换吗？')) return
        setCwd(next); setDraft(null)
        draftRef.current.dirty = false; draftRef.current.text = null
        setDirty(false); setCreateConfirm(false)
        setSelectedChat(''); setExpandedChats({}); setShowAllChats(false)
      }, [])

      const savePersona = useCallback(() => runBusy('save', async () => {
        if (cwd === '' || draft === null) return
        const sent = draft
        try {
          await post(AG + '/save', { scope: 'project', kind: 'stored', cwd, content: sent })
          // 保存途中又改了的话，保留“有未保存的修改”
          if (draftRef.current.text === sent) { draftRef.current.dirty = false; setDirty(false) }
          say('局部人格已保存（下一个回合生效）', 'ok')
          await load()
        } catch (error) { say('保存失败：' + errText(error), 'err') }
      }), [runBusy, cwd, draft, load, say])

      const createPersona = useCallback((overwrite) => {
        if (cwd === '') { say('先选一个项目', 'err'); return undefined }
        return runBusy('create', async () => {
          try {
            const r = await post(AG + '/create', { scope: 'project', kind: 'stored', cwd, overwrite: overwrite === true })
            if (r && r.created === false) {
              setCreateConfirm(true)
              say('已有局部人格，没有覆盖；要重建就点「覆盖为模板」', 'err')
            } else {
              setCreateConfirm(false)
              draftRef.current.dirty = false
              setDirty(false)
              say('已按模板新建局部人格', 'ok')
              await load()
            }
          } catch (error) { say('新建失败：' + errText(error), 'err') }
        })
      }, [runBusy, cwd, load, say])

      const openPersona = useCallback(() => {
        if (cwd === '') { say('先选一个项目', 'err'); return undefined }
        return runBusy('open', async () => {
          try {
            const r = await post(AG + '/open', { scope: 'project', kind: 'stored', cwd })
            say(r && r.opened ? '已在文件管理器中打开：' + r.opened : '已请求打开原文件', 'ok')
          } catch (error) { say('打开失败：' + errText(error), 'err') }
        })
      }, [runBusy, cwd, say])

      const agentConfig = useCallback(async (patch) => {
        try { await post(AG + '/config', patch); await load() } catch (error) { say(errText(error), 'err') }
      }, [load, say])

      const newChat = useCallback((chosenPreset) => runBusy('chat', async () => {
        const nav = service('uiWorkspace')
        const workspaces = service('workspaces')
        const preset = String((typeof chosenPreset === 'string' && chosenPreset) ? chosenPreset : (newChatPreset || effectiveDefaultPreset || eraFallbackPreset)).trim()
        try {
          let id = workspaceId
          if (!id && cwd && workspaces && typeof workspaces.create === 'function') {
            try {
              const view = await workspaces.create({ path: cwd })
              id = view && view.workspaceId
            } catch { /* fallback to cwd */ }
          }
          let sid = ''
          let createdPreset = preset
          try {
            const payload = {
              ...(id ? { workspaceId: id } : (cwd ? { cwd } : {})),
              ...(preset ? { agentPreset: preset } : {}),
            }
            const r = await post(AG + '/chats/new-session', payload)
            if (r && r.ok && r.sessionId) {
              sid = r.sessionId
              if (r.agentPreset) createdPreset = r.agentPreset
            } else if (r && r.error) {
              throw new Error(r.error)
            }
          } catch (apiErr) {
            if (!isRouteMissingError(apiErr)) throw apiErr
            if (!nav || typeof nav.connectWorkspace !== 'function') throw new Error('当前宿主不支持新建对话')
            if (!id) throw new Error('拿不到工作区 id')
            sid = await nav.connectWorkspace(id, preset ? { agentPreset: preset } : undefined)
          }
          if (sid) {
            setSelectedChat(sid)
            if (nav && typeof nav.openSession === 'function') {
              try { nav.openSession(sid) } catch { /* ignore */ }
            }
          }
          say('已按「' + formatPresetLabel(createdPreset, effectivePresetsInfo) + '」在这个项目里新建一个对话', 'ok')
          await load()
        } catch (error) { say('新建失败：' + errText(error), 'err') }
      }), [runBusy, cwd, workspaceId, newChatPreset, effectiveDefaultPreset, eraFallbackPreset, effectivePresetsInfo, load, say])

      const openChat = useCallback((id) => {
        const nav = service('uiWorkspace')
        if (!nav || typeof nav.openSession !== 'function') { say('当前宿主不支持切换对话', 'err'); return }
        try { nav.openSession(id); setSelectedChat(id) } catch (error) { say(errText(error), 'err') }
      }, [say])

      // 绑定 / 解绑共用一个忙碌标记：两者不会同时在路上。
      const bindQqChat = useCallback((id, peerKey) => {
        if (!id) { say('先选一个对话', 'err'); return undefined }
        if (!peerKey) { say('先选要接的 QQ 聊天（私聊 / 群聊）', 'err'); return undefined }
        return runBusy('qq', async () => {
          try {
            const r = await post(AG + '/qq/bind', { sessionId: id, peerKey, cwd })
            say(r && r.ok ? '已把这个对话接到 QQ' : ('已写入绑定；' + ((r && r.reload && r.reload.message) || '网关重载后生效')), r && r.ok ? 'ok' : 'err')
            await load()
          } catch (error) { say('绑定失败：' + errText(error), 'err') }
        })
      }, [runBusy, cwd, load, say])

      const unbindQqPeer = useCallback((peerKey) => runBusy('qq', async () => {
        try {
          await post(AG + '/qq/unbind', peerKey ? { peerKey } : {})
          say('已解除 QQ 绑定', 'ok')
          await load()
        } catch (error) { say('解绑失败：' + errText(error), 'err') }
      }), [runBusy, load, say])

      const biliPatch = useCallback(async (patch) => {
        try { await post(BILI + '/config', biliConfigPayload(patch)); await load(); return true } catch (error) { say('保存失败：' + errText(error), 'err'); return false }
      }, [load, say])

      const toggleChat = useCallback((id) => {
        setSelectedChat(id)
        setExpandedChats((prev) => ({ ...(prev || {}), [id]: !(prev && prev[id]) }))
      }, [])

      const biliRun = useCallback(() => runBusy('bili-run', async () => {
        try {
          const r = await post(BILI + '/run', {})
          say(r && r.error ? String(r.error) : '这一轮已经开跑，进度看下面的日志', r && r.error ? 'err' : 'ok')
          await load()
        } catch (error) { say('跑一轮失败：' + errText(error), 'err') }
      }), [runBusy, load, say])

      const biliLogin = useCallback(() => runBusy('bili-login', async () => {
        setLoginKey('')
        setLoginState('starting')
        try {
          const r = await post(BILI + '/login/start', {})
          if (!r || r.ok === false) throw new Error((r && r.error) || '出码失败')
          setLoginQr(r.qr || '')
          setLoginState('waiting')
          setLoginKey(r.key || '')
          say('用专用小号扫码；手机上选「记住我」', 'ok')
        } catch (error) { setLoginState('error'); say('登录码生成失败：' + errText(error), 'err') }
      }), [runBusy, say])

      const biliLogout = useCallback(() => runBusy('logout', async () => {
        try {
          const r = await post(BILI + '/logout', {})
          if (!r || r.ok === false) throw new Error((r && r.error) || '退出失败')
          setLogoutConfirm(false)
          setLoginQr(''); setLoginKey(''); setLoginState('')
          say('已退出 B站 登录', 'ok')
          await load()
        } catch (error) { say('退出失败：' + errText(error), 'err') }
      }), [runBusy, load, say])

      const refreshQqBind = useCallback(async () => {
        try { const r = await fetchQqBindState(); if (alive.current) setQqBind(r) } catch { /* ignore */ }
      }, [])

      const qqBindRefresh = useCallback(() => runBusy('qq-qr', async () => {
        try { await requestQqBindRefresh(); await refreshQqBind() } catch (error) { say('出码失败：' + errText(error), 'err') }
      }), [runBusy, refreshQqBind, say])

      // QQ 机器人扫码时：在「对话与 QQ」页或独立引导页可见时每 3 秒看一次状态，扫完 / 失败就停。
      const qqPhase = qqBind && qqBind.phase ? qqBind.phase : ''
      useEffect(() => {
        if ((tab !== 'chat' && !wizardOpen) || !(qqPhase === 'starting' || qqPhase === 'waiting' || qqPhase === 'saving')) return undefined
        const timer = setInterval(() => { if (!document.hidden) refreshQqBind() }, 3000)
        return () => clearInterval(timer)
      }, [tab, wizardOpen, qqPhase, refreshQqBind])

      const saveTts = useCallback((extra, { silent = false } = {}) => {
        if (!ttsForm) return Promise.resolve(false)
        return runBusy('tts', async () => {
          try {
            const body = { ...ttsForm, ...(extra || {}) }
            if (!PROMPT_CAPABLE_LOCAL_IDS.includes(body.provider) && body.localVoiceMode === 'prompt') {
              body.localVoiceMode = 'clone'
            }
            if (body.provider === 'off') body.customModelId = ''
            if (body.localVoiceMode === 'prompt' && (body.provider === 'qwen3-local' || body.provider === 'qwen3-vllm')) {
              const curEng = (body.localEngines && body.localEngines[body.provider]) || {}
              const curModel = curEng.model || (body.provider === 'qwen3-local' ? body.qwenModel : body.model) || ''
              if (/-base$/i.test(String(curModel).trim())) {
                const vd = 'Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign'
                body.model = vd
                if (body.provider === 'qwen3-local') body.qwenModel = vd
                body.localEngines = { ...(body.localEngines || {}), [body.provider]: { ...curEng, model: vd } }
              }
            }
            if (String(ttsKey || '').trim() !== '') body.apiKey = String(ttsKey).trim()
            const r = await post(CC + '/tts/config', body)
            if (r && r.config && alive.current) {
              setTts(r.config)
              setTtsForm(ttsConfigToForm(r.config))
            }
            setTtsKey('')
            if (!silent) say('语音设置已保存', 'ok')
            return true
          } catch (error) { say('保存失败：' + errText(error), 'err'); return false }
        })
      }, [runBusy, ttsForm, ttsKey, say])

      const stopSpeaking = useCallback(() => {
        stopAudio()
        setPlaying(false)
        setVoiceNote('已停止')
      }, [stopAudio])

      const speak = useCallback(async (saveFirst = false) => {
        const raw = String(voiceText || '').trim()
        const text = raw || '你好呀，这是语音测试，听听现在的声音自然吗？'
        if (!raw) setVoiceText(text)
        if (voiceBusy) return
        if (saveFirst && ttsForm) {
          const ok = await saveTts({}, { silent: true })
          if (!ok) return
        }
        setVoiceBusy('1')
        setVoiceNote('')
        stopAudio()
        setPlaying(false)
        try {
          const res = await fetch(CC + '/tts', {
            method: 'POST', credentials: 'same-origin',
            headers: { 'content-type': 'application/json', 'x-companion-client': '1' },
            body: JSON.stringify({ text }),
          })
          if (!res.ok) {
            let message = 'HTTP ' + res.status
            try { const j = await res.json(); if (j && j.error) message = j.error } catch { /* not json */ }
            throw new Error(message)
          }
          const blob = await res.blob()
          if (!alive.current) return
          const url = URL.createObjectURL(blob)
          const audio = new Audio(url)
          audioRef.current = audio
          audioUrlRef.current = url
          const secs = Number(res.headers.get('x-companion-tts-seconds'))
          const size = (secs > 0 ? secs.toFixed(1) + ' 秒 · ' : '') + Math.round(blob.size / 1024) + ' KB'
          audio.onended = () => { if (audioRef.current !== audio) return; stopAudio(); if (alive.current) { setPlaying(false); setVoiceNote('播完了（' + size + '）') } }
          audio.onerror = () => { if (audioRef.current !== audio) return; stopAudio(); if (alive.current) { setPlaying(false); setVoiceNote('浏览器播不了这段音频') } }
          await audio.play()
          if (alive.current && audioRef.current === audio) { setPlaying(true); setVoiceNote('正在播放（' + size + '）') }
        } catch (error) {
          stopAudio()
          setPlaying(false)
          setVoiceNote('')
          say('朗读失败：' + errText(error), 'err')
        } finally { if (alive.current) setVoiceBusy('') }
      }, [voiceText, voiceBusy, ttsForm, saveTts, say, stopAudio])

      const speakToQq = useCallback(async () => {
        const text = String(voiceText || '').trim()
        if (text === '') { say('先写一段要读的文字', 'err'); return }
        if (voiceBusy) return
        setVoiceBusy('qq')
        try {
          const r = await post(CC + '/tts/qq', { text })
          say(r && r.ok ? '已发到 QQ（' + (Number(r.seconds) > 0 ? Number(r.seconds).toFixed(1) + ' 秒，' : '') + Math.round((Number(r.bytes) || 0) / 1024) + ' KB 语音）' : '已发送', 'ok')
        } catch (error) { say('发到 QQ 失败：' + errText(error), 'err') } finally { if (alive.current) setVoiceBusy('') }
      }, [voiceText, voiceBusy, say])

      const memeOp = useCallback(async (op, extra) => {
        setMemeBusy(op)
        try {
          const r = await post('/dsh-memes-api', { op, ...(extra || {}) })
          if (r && r.ok) {
            if (alive.current) setMeme(r)
            say(r.message ? r.message : '已保存', 'ok')
          } else {
            say('表情包设置失败：' + String((r && (r.error || r.message)) || '未知'), 'err')
          }
        } catch (error) { say('表情包设置失败：' + errText(error), 'err') } finally { if (alive.current) setMemeBusy('') }
      }, [say])

      /** 图库管理的写操作（上传 / 编辑 / 删除 / 扫描 / 切换图库）。 */
      const memeManage = useCallback((op, extra, reload) => runBusy('meme-' + op, async () => {
        try {
          const r = await post('/dsh-memes-api', { op, ...(extra || {}) })
          if (r && r.ok) {
            say((r && r.message) || (op === 'delete' ? '已删除' : op === 'update' ? '已保存' : '已完成'), 'ok')
            if (r.packId !== undefined || r.packs) setMeme(r)
            await loadMeme()
            await loadMemeView(reload || memeQs)
          } else {
            say('操作失败：' + String((r && (r.error || r.message)) || '未知'), 'err')
          }
          return r
        } catch (error) { say('操作失败：' + errText(error), 'err'); return null }
      }), [runBusy, say, memeQs, loadMeme, loadMemeView])

      const pickMemeFile = useCallback((file) => {
        if (!file) return
        if (file.size > 8 * 1024 * 1024) { say('图片太大（最多 8MB）', 'err'); return }
        const reader = new FileReader()
        reader.onload = () => {
          const raw = String(reader.result || '')
          setMemeUpload((u) => ({ ...u, fileName: file.name, dataBase64: raw.slice(raw.indexOf(',') + 1) }))
        }
        reader.onerror = () => say('读不到这个文件', 'err')
        reader.readAsDataURL(file)
      }, [say])

      const uploadMeme = useCallback(() => {
        const fileName = String(memeUpload.fileName || '')
        const tag = String(memeUpload.tag || '').trim().toLowerCase()
        if (!memeUpload.dataBase64) { say('先选一张图片', 'err'); return }
        if (!/^[a-z0-9_-]{1,40}$/.test(tag)) { say('分类只能用小写字母 / 数字 / - / _', 'err'); return }
        const pending = memeManage('upload', {
          fileName,
          tag,
          caption: memeUpload.caption,
          keywords: memeUpload.keywords,
          dataBase64: memeUpload.dataBase64,
        }, memeQs)
        const done = (r) => {
          if (!r || !r.ok) return
          if (alive.current) setMemeUpload({ fileName: '', dataBase64: '', tag: '', caption: '', keywords: '' })
          // 内置图库上传会自动落到「我的收藏」：跟过去，不然刚传的图在当前图库里看不到
          if (r && r.message && String(r.message).includes('我的收藏')) {
            setMemeQs({ packId: '', tag: '', q: '' })
            void memeManage('setPack', { packId: 'dsh-meme-user' }, {})
          }
        }
        return pending && typeof pending.then === 'function' ? pending.then(done) : pending
      }, [memeUpload, memeManage, memeQs, say])

      const saveMemeEdit = useCallback(() => {
        if (!memeEdit) return
        const pending = memeManage('update', {
          path: memeEdit.path,
          tag: memeEdit.tag,
          caption: memeEdit.caption,
          keywords: memeEdit.keywords,
        }, memeQs)
        const done = (r) => { if (r && r.ok && alive.current) setMemeEdit(null) }
        return pending && typeof pending.then === 'function' ? pending.then(done) : pending
      }, [memeEdit, memeManage, memeQs])

      /** 打开图库文件夹（批量导入用）；打开失败也把路径带回来。 */
      const openMemeFolder = useCallback((which) => runBusy('meme-folder', async () => {
        try {
          if (which === 'user') {
            // 先把「我的收藏」准备好并设为当前图库，否则拷进去的图扫的不是它
            const hasUserPack = Boolean(meme && Array.isArray(meme.packs) && meme.packs.some((p) => p.id === 'dsh-meme-user'))
            if (!hasUserPack) {
              try {
                const created = await post('/dsh-memes-api', { op: 'createMemePack', id: 'dsh-meme-user', name: '我的收藏' })
                if (created && created.ok) setMeme(created)
              } catch { /* 已经存在也没关系 */ }
            }
            try {
              const switched = await post('/dsh-memes-api', { op: 'setPack', packId: 'dsh-meme-user' })
              if (switched && switched.ok) {
                setMeme(switched)
                setMemeQs((q) => ({ ...q, packId: '', tag: '', q: '' }))
                await loadMemeView({})
              }
            } catch { /* 老版本 dsh-meme 没有这个图库就只开文件夹 */ }
          }
          const r = await post(CC + '/meme/open-folder', { which })
          if (r && r.path) setMemeFolders(r)
          if (r && r.ok) {
            setMemeFolderOpened(true)
            say('已打开文件夹：' + r.path, 'ok')
          } else {
            say('没打开文件管理器（' + String((r && r.error) || '未知') + '）。路径：' + String((r && r.path) || '') + '，可以点「复制路径」自己打开', 'err')
          }
        } catch (error) { say('打开文件夹失败：' + errText(error), 'err') }
      }), [runBusy, say, meme, loadMemeView])

      /** 扫描图库目录：发现一次导入很多张时，自动生成让 AI 分类/写描述的提示词。 */
      const scanMemeGallery = useCallback(() => runBusy('meme-scan', async () => {
        const activeId = (meme && meme.packId) || (memeView && memeView.packId) || ''
        const targetId = memeQs.packId || activeId
        const isFiltered = Boolean(memeQs.tag || memeQs.q)
        let before = new Set(((memeView && memeView.memes) || []).map((m) => m.path))
        if (isFiltered || (memeView && targetId && memeView.packId !== targetId)) {
          try {
            const snap = await get('/dsh-memes-api' + (targetId ? '?packId=' + encodeURIComponent(targetId) : ''))
            if (snap && snap.ok && Array.isArray(snap.memes)) {
              before = new Set(snap.memes.map((m) => m.path))
            }
          } catch { /* ignore */ }
        }
        try {
          const r = await post('/dsh-memes-api', { op: 'scanPack', packId: targetId })
          if (!r || !r.ok) {
            say('扫描失败：' + String((r && (r.error || r.message)) || '未知'), 'err')
            return
          }
          const relocated = Number(r.relocated) || 0
          let d = null
          let addedPaths = []
          if (relocated > 0) {
            // 扫描内置图库时新图会搬到「我的收藏」：同步切换并刷新「我的收藏」，免得刷成原内置图库看不到新图
            try {
              const switched = await post('/dsh-memes-api', { op: 'setPack', packId: 'dsh-meme-user' })
              if (switched && switched.ok && alive.current) setMeme(switched)
            } catch { /* ignore */ }
            if (alive.current) setMemeQs({ packId: '', tag: '', q: '' })
            await loadMeme()
            d = await loadMemeView({ packId: 'dsh-meme-user' })
            const after = ((d && d.memes) || [])
            addedPaths = after
              .filter((m) => !m.captioned_at)
              .sort((a, b) => (Number(b.mtime) || 0) - (Number(a.mtime) || 0))
              .slice(0, relocated)
              .map((m) => m.path)
          } else {
            await loadMeme()
            const refreshQs = { ...memeQs, ...(memeQs.packId ? {} : (targetId ? { packId: targetId } : {})) }
            d = await loadMemeView(refreshQs)
            let fullAfter = ((d && d.memes) || [])
            if (isFiltered) {
              try {
                const snap = await get('/dsh-memes-api' + (targetId ? '?packId=' + encodeURIComponent(targetId) : ''))
                if (snap && snap.ok && Array.isArray(snap.memes)) fullAfter = snap.memes
              } catch { /* ignore */ }
            }
            addedPaths = fullAfter.map((m) => m.path).filter((path) => !before.has(path))
          }
          const count = Number(r.added) || addedPaths.length
          if (count <= 0) {
            say(r.message || '没有发现新图片（目录里的图都已入索引）', 'ok')
            return
          }
          say('扫描完成：新增 ' + count + ' 张' + (r.pruned ? '，清理 ' + r.pruned + ' 条失效记录' : '') + (relocated > 0 ? '（已搬入「我的收藏」）' : ''), 'ok')
          const tags = (d && d.tags) || (memeView && memeView.tags) || []
          setMemePrompt(buildMemePrompt({ paths: addedPaths, tags }))
          const batch = count >= 5 || (memeFolderOpened && count >= 2)
          if (batch) { setMemeBatch({ count, paths: addedPaths, at: Date.now() }); setMemePromptOpen(true) }
          setMemeFolderOpened(false)
        } catch (error) { say('扫描失败：' + errText(error), 'err') }
      }), [runBusy, meme, memeView, memeQs, memeFolderOpened, loadMeme, loadMemeView, say])

      const pickTtsProvider = useCallback((id) => {
        const preset = (tts && Array.isArray(tts.presets) ? tts.presets : []).find((x) => x.id === id)
        setTtsForm((form) => ({
          ...(form || {}),
          provider: id,
          customModelId: '',
          ...(!PROMPT_CAPABLE_LOCAL_IDS.includes(id) ? { localVoiceMode: 'clone' } : {}),
          ...(preset ? { baseUrl: preset.baseUrl, model: preset.model, voice: preset.voice, language: preset.language } : {}),
        }))
      }, [tts])

      const editTts = useCallback((key, value) => setTtsForm((form) => {
        const next = { ...(form || {}), [key]: value }
        if (key === 'refAudio' && String(next.voice || '').startsWith('clone:')) {
          next.voice = ''
        }
        if (['qwenModel', 'qwenSource', 'qwenDevice', 'qwenPort', 'qwenHost', 'qwenAutoStart'].includes(key)) {
          const map = { qwenModel: 'model', qwenSource: 'source', qwenDevice: 'device', qwenPort: 'port', qwenHost: 'host', qwenAutoStart: 'autoStart' }
          const cur = (next.localEngines && next.localEngines['qwen3-local']) || {}
          next.localEngines = { ...(next.localEngines || {}), 'qwen3-local': { ...cur, [map[key]]: value } }
        }
        return next
      }), [])

      const switchLocalVoiceMode = useCallback((mode) => {
        const nextMode = mode === 'prompt' ? 'prompt' : 'clone'
        const curProvider = ttsForm && ttsForm.provider
        const curEng = (curProvider && ttsForm && ttsForm.localEngines && ttsForm.localEngines[curProvider]) || {}
        const curModel = curEng.model || (curProvider === 'qwen3-local' ? (ttsForm && ttsForm.qwenModel) : (ttsForm && ttsForm.model)) || ''
        const willSwitchFromBase = nextMode === 'prompt'
          && (curProvider === 'qwen3-local' || curProvider === 'qwen3-vllm')
          && /-base$/i.test(String(curModel).trim())
        setTtsForm((form) => {
          const f = form || {}
          const next = { ...f, localVoiceMode: nextMode }
          if (nextMode === 'prompt' && (f.provider === 'qwen3-local' || f.provider === 'qwen3-vllm')) {
            const eng = (f.localEngines && f.localEngines[f.provider]) || {}
            const model = eng.model || (f.provider === 'qwen3-local' ? f.qwenModel : f.model) || ''
            if (/-base$/i.test(String(model).trim())) {
              const vd = 'Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign'
              next.model = vd
              if (f.provider === 'qwen3-local') next.qwenModel = vd
              next.localEngines = { ...(f.localEngines || {}), [f.provider]: { ...eng, model: vd } }
            }
          }
          return next
        })
        if (willSwitchFromBase) {
          const engState = localHub && localHub.engines && localHub.engines[curProvider]
          const isRunning = Boolean(engState && engState.server && ['starting', 'loading', 'ready'].includes(engState.server.state))
          say(isRunning
            ? '已自动将模型从 Base 切为 1.7B-VoiceDesign；请先点下方「停止服务」再「保存并启动服务」生效'
            : '已自动将模型从 Base 切为 1.7B-VoiceDesign（支持写提示词合成），点「保存设置」或「启动服务」生效', 'ok')
        }
      }, [ttsForm, localHub, say])

      const editLocalEngine = useCallback((engineId, key, value) => setTtsForm((form) => {
        const f = form || {}
        const all = (f.localEngines && typeof f.localEngines === 'object') ? f.localEngines : {}
        const cur = all[engineId] || {}
        const next = { ...f, localEngines: { ...all, [engineId]: { ...cur, [key]: value } } }
        if (engineId === 'qwen3-local') {
          const rev = { model: 'qwenModel', source: 'qwenSource', device: 'qwenDevice', port: 'qwenPort', host: 'qwenHost', autoStart: 'qwenAutoStart' }
          if (rev[key]) next[rev[key]] = value
        }
        if (key === 'model' && f.provider === engineId) next.model = value
        if (key === 'port' && f.provider === engineId && Number(value) >= 1024 && Number(value) <= 65535) {
          const curBase = String(f.baseUrl || '').trim()
          if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/.*)?$/i.test(curBase)) {
            try {
              const u = new URL(curBase)
              u.port = String(Number(value))
              next.baseUrl = u.href.replace(/\/$/, '')
            } catch { /* ignore */ }
          }
        }
        return next
      }), [])

      const testTts = useCallback(() => runBusy('tts-test', async () => {
        setTtsProbe(null)
        try {
          const provider = ttsForm && ttsForm.provider
          const localEngines = (ttsForm && ttsForm.localEngines && typeof ttsForm.localEngines === 'object') ? ttsForm.localEngines : undefined
          const eng = (provider && localEngines && localEngines[provider]) || {}
          const port = Number(eng.port) >= 1024 && Number(eng.port) <= 65535 ? Number(eng.port) : undefined
          const qwenPort = (ttsForm && ttsForm.qwenPort) || (localEngines && localEngines['qwen3-local'] && localEngines['qwen3-local'].port)
          const key = String(ttsKey || '').trim()
          const r = await post(CC + '/tts/test', {
            provider,
            baseUrl: ttsForm && ttsForm.baseUrl,
            ...(port !== undefined ? { port } : {}),
            ...(qwenPort !== undefined ? { qwenPort } : {}),
            ...(localEngines ? { localEngines } : {}),
            ...(key ? { apiKey: key } : {}),
          })
          if (alive.current) setTtsProbe(r)
        } catch (error) { if (alive.current) setTtsProbe({ ok: false, detail: errText(error) }) }
      }), [runBusy, ttsForm, ttsKey])

      // 保存后的 TTS 配置回来时，表单也跟着换（模型 / 声音可能被「用这个声音」改了）
      const adoptTts = useCallback((config) => {
        if (!config || !alive.current) return
        setTts(config)
        setTtsForm(ttsConfigToForm(config))
      }, [])

      const engineInstall = useCallback((engineId) => runBusy('eng-install', async () => {
        try {
          if (ttsForm) {
            const saved = await post(CC + '/tts/config', { ...ttsForm })
            if (saved && saved.config && alive.current) setTts(saved.config)
          }
          const eng = (ttsForm && ttsForm.localEngines && ttsForm.localEngines[engineId]) || {}
          const r = await post(CC + '/tts/engines/install', {
            engine: engineId,
            device: eng.device || 'auto',
            cudaTag: eng.cudaTag || 'auto',
            model: eng.model || '',
            source: eng.source || 'modelscope',
            pipIndex: (ttsForm && ttsForm.pipIndex) || '',
          })
          if (r && r.ok === false) say(String(r.error || '安装启动失败'), 'err')
          else { setLocalLogOpen(true); say('已开始自动安装环境与匹配的 PyTorch CUDA 轮子，可展开日志实时查看进度', 'ok') }
        } catch (error) { say(errText(error), 'err') }
        await loadLocalHub(false)
      }), [runBusy, ttsForm, say, loadLocalHub])

      const engineCancel = useCallback((engineId) => runBusy('eng-cancel', async () => {
        try {
          await post(CC + '/tts/engines/cancel', { engine: engineId })
          say('已取消安装', 'ok')
        } catch (error) { say(errText(error), 'err') }
        await loadLocalHub(false)
      }), [runBusy, say, loadLocalHub])

      const engineStart = useCallback((engineId) => runBusy('eng-start', async () => {
        try {
          if (ttsForm) {
            const saved = await post(CC + '/tts/config', { ...ttsForm })
            if (saved && saved.config && alive.current) setTts(saved.config)
          }
          const eng = (ttsForm && ttsForm.localEngines && ttsForm.localEngines[engineId]) || {}
          const r = await post(CC + '/tts/engines/start', {
            engine: engineId,
            model: eng.model || '',
            source: eng.source || 'modelscope',
            device: eng.device || 'auto',
            port: eng.port,
            host: eng.host || '127.0.0.1',
            autoStart: eng.autoStart === true,
          })
          if (r && r.ok === false) say(String(r.error || '启动失败'), 'err')
          else {
            if (r && r.config) adoptTts(r.config)
            say('已启动服务；首次加载需要下载权重，请看状态条或日志', 'ok')
          }
        } catch (error) { say(errText(error), 'err') }
        await loadLocalHub(false)
      }), [runBusy, ttsForm, say, loadLocalHub, adoptTts])

      const engineStop = useCallback((engineId) => runBusy('eng-stop', async () => {
        try {
          await post(CC + '/tts/engines/stop', { engine: engineId })
          say('服务已停止，显存/内存已释放', 'ok')
        } catch (error) { say(errText(error), 'err') }
        await loadLocalHub(false)
      }), [runBusy, say, loadLocalHub])

      const refreshHardware = useCallback(() => runBusy('hw-refresh', async () => {
        await loadLocalHub(true)
        say('已重新体检本机显卡与 CUDA 环境', 'ok')
      }), [runBusy, loadLocalHub, say])

      const applyBestVoice = useCallback(() => runBusy('apply-best', async () => {
        const hw = localHub && localHub.hardware
        const best = hw && hw.bestChoice
        if (!best) return
        const target = best.provider || 'deepseek'
        const suit = hw.engines && hw.engines[target]
        const preset = (tts && Array.isArray(tts.presets) ? tts.presets : []).find((x) => x.id === target)
        const patch = {
          provider: target,
          customModelId: '',
          ...(!PROMPT_CAPABLE_LOCAL_IDS.includes(target) ? { localVoiceMode: 'clone' } : {}),
          ...(preset ? { baseUrl: preset.baseUrl, model: preset.model, voice: preset.voice, language: preset.language } : {}),
          ...(suit && MANAGED_LOCAL_IDS.includes(target) ? {
            model: suit.recommendedModel || (preset && preset.model) || '',
            ...(target === 'qwen3-local' ? { qwenModel: suit.recommendedModel, qwenDevice: suit.recommendedDevice || 'auto' } : {}),
            localEngines: { [target]: { model: suit.recommendedModel, device: suit.recommendedDevice || 'auto', cudaTag: 'auto', source: 'modelscope' } },
          } : {}),
        }
        try {
          const r = await post(CC + '/tts/config', patch)
          if (r && r.config) adoptTts(r.config)
          say('已切到推荐方案：' + best.title, 'ok')
        } catch (error) { say('应用推荐方案失败：' + errText(error), 'err') }
      }), [runBusy, localHub, tts, adoptTts, say])

      const createVoice = useCallback(({ name, refText, language, file }) => runBusy('voice-create', async () => {
        try {
          const audio = await readFileAsDataUrl(file)
          const r = await post(CC + '/voices', { name, refText, language, audio })
          if (r && alive.current) setVoiceList((v) => ({ ...(v || {}), voices: r.voices }))
          say('做好了：「' + (r && r.voice ? r.voice.name : name) + '」' + (r && r.voice && r.voice.truncated ? '（超过 30 秒，只取了前 30 秒）' : '') + '；点「用这个声音」启用', 'ok')
          return true
        } catch (error) { say('制作失败：' + errText(error), 'err'); return false }
      }), [runBusy, say])

      const useVoice = useCallback((v) => runBusy('voice-use', async () => {
        try {
          const r = await post(CC + '/voices/use', { id: v.id })
          if (r && r.config) adoptTts(r.config)
          await loadVoices()
          say(r && r.restart ? '已换成「' + v.name + '」；模型换成了 Base，点「停止」再「保存并启动」生效' : '已换成「' + v.name + '」' + (r && r.model ? '（模型：' + r.model.split('/').pop() + '）' : ''), 'ok')
        } catch (error) { say(errText(error), 'err') }
      }), [runBusy, adoptTts, loadVoices, say])

      const deleteVoice = useCallback((v) => {
        if (!window.confirm('删除角色声音「' + v.name + '」？上传的音频会一起删掉，不能恢复。')) return undefined
        return runBusy('voice-delete', async () => {
          try {
            const r = await post(CC + '/voices/delete', { id: v.id })
            if (r && r.config) adoptTts(r.config)
            if (r && alive.current) setVoiceList((x) => ({ ...(x || {}), voices: r.voices }))
            await loadVoices()
            say('已删除「' + v.name + '」', 'ok')
          } catch (error) { say(errText(error), 'err') }
        })
      }, [runBusy, adoptTts, loadVoices, say])

      // 外观与首次引导持久化
      const saveUi = useCallback((patch, { silent = false } = {}) => runBusy('ui-save', async () => {
        try {
          const r = await post(CC + '/ui', patch)
          if (r && r.ui && alive.current) {
            if (r.ui.theme) { setUiTheme((prev) => ({ ...prev, ...r.ui.theme })); themeDirtyRef.current = false; setThemeDirty(false) }
            if (typeof r.ui.onboardingDone === 'boolean') setOnboardingDone(r.ui.onboardingDone)
          }
          if (!silent) say('外观设置已保存', 'ok')
          return true
        } catch (error) { say('保存失败：' + errText(error), 'err'); return false }
      }), [runBusy, say])

      const patchTheme = useCallback((patch) => {
        themeDirtyRef.current = true
        setThemeDirty(true)
        setUiTheme((prev) => ({ ...prev, ...patch }))
      }, [])

      const pickThemePreset = useCallback((presetId) => {
        const p = THEME_PRESETS[presetId]
        if (!p) return
        themeDirtyRef.current = true
        setThemeDirty(true)
        setUiTheme({ preset: p.id, ...p.defaults })
      }, [])

      const resetThemePreset = useCallback(() => {
        const p = THEME_PRESETS[uiTheme.preset] || THEME_PRESETS['cyber-mint']
        themeDirtyRef.current = true
        setThemeDirty(true)
        setUiTheme({ preset: p.id, ...p.defaults })
      }, [uiTheme.preset])

      const resetThemeDefault = useCallback(() => {
        themeDirtyRef.current = true
        setThemeDirty(true)
        setUiTheme({ ...DEFAULT_THEME })
      }, [])

      const cycleThemePreset = useCallback(() => {
        const ids = Object.keys(THEME_PRESETS)
        const idx = Math.max(0, ids.indexOf(uiTheme.preset))
        const next = THEME_PRESETS[ids[(idx + 1) % ids.length]]
        const nextTheme = { preset: next.id, ...next.defaults }
        setUiTheme(nextTheme)
        themeDirtyRef.current = false
        setThemeDirty(false)
        void post(CC + '/ui', { theme: nextTheme }).catch(() => {})
      }, [uiTheme.preset])

      const finishOnboarding = useCallback((targetTab = 'home') => {
        setOnboardingDone(true)
        setShowWizard(false)
        if (targetTab) setTab(targetTab)
        void saveUi({ onboardingDone: true, theme: uiTheme }, { silent: true })
      }, [saveUi, uiTheme])

      const quickPickVoice = useCallback((providerId) => runBusy('tts', async () => {
        try {
          const preset = (tts && Array.isArray(tts.presets) ? tts.presets : []).find((x) => x.id === providerId)
          const patch = {
            provider: providerId,
            customModelId: '',
            ...(!PROMPT_CAPABLE_LOCAL_IDS.includes(providerId) ? { localVoiceMode: 'clone' } : {}),
            ...(preset ? { baseUrl: preset.baseUrl, model: preset.model, voice: preset.voice, language: preset.language } : {}),
          }
          const r = await post(CC + '/tts/config', patch)
          if (r && r.config) adoptTts(r.config)
          say(providerId === 'off' ? '已设为：只发送文字（默认）' : '已切换语音方案：' + ((preset && preset.name) || providerId), 'ok')
        } catch (error) { say('切换失败：' + errText(error), 'err') }
      }), [runBusy, tts, adoptTts, say])

      const probeMcpTools = useCallback(() => runBusy('mcp-probe', async () => {
        setMcpProbe(null)
        try {
          const key = String(ttsKey || '').trim()
          const r = await post(CC + '/tts/mcp/probe', {
            mcpTransport: (ttsForm && ttsForm.mcpTransport) || 'http',
            mcpUrl: (ttsForm && ttsForm.mcpUrl) || '',
            mcpCommand: (ttsForm && ttsForm.mcpCommand) || '',
            mcpArgs: (ttsForm && ttsForm.mcpArgs) || '',
            mcpCwd: (ttsForm && ttsForm.mcpCwd) || '',
            ...(key ? { apiKey: key } : {}),
          })
          if (alive.current) {
            setMcpProbe(r)
            if (r && r.ok && Array.isArray(r.tools) && r.tools.length && ttsForm && !ttsForm.mcpTool) {
              const best = r.tools.find((t) => /tts|synth|speak|voice/i.test(t.name)) || r.tools[0]
              if (best && best.name) editTts('mcpTool', best.name)
            }
          }
        } catch (error) { if (alive.current) setMcpProbe({ ok: false, error: errText(error), tools: [] }) }
      }), [runBusy, ttsForm, ttsKey, editTts])

      const registerCustomModel = useCallback((modelInput) => runBusy('cm-add', async () => {
        try {
          const r = await post(CC + '/tts/custom-models', modelInput)
          if (r && r.ok && alive.current) {
            setCustomModels(Array.isArray(r.models) ? r.models : [])
            say('已注册本地 CUDA 模型：' + ((r.model && r.model.name) || modelInput.id), 'ok')
            return true
          }
          say('注册失败：' + String((r && r.error) || '未知'), 'err')
          return false
        } catch (error) { say('注册失败：' + errText(error), 'err'); return false }
      }), [runBusy, say])

      const deleteCustomModel = useCallback((id) => runBusy('cm-del', async () => {
        try {
          const wasActive = Boolean((ttsForm && ttsForm.customModelId === id) || (tts && tts.customModelId === id))
          const r = await post(CC + '/tts/custom-models/delete', { id })
          if (r && r.ok && alive.current) {
            setCustomModels(Array.isArray(r.models) ? r.models : [])
            if (r.config) {
              setTts(r.config)
              if (wasActive) {
                setTtsForm((f) => (f ? { ...f, customModelId: r.config.customModelId || '' } : f))
              }
            } else if (wasActive) {
              try {
                const cleared = await post(CC + '/tts/config', { customModelId: '' })
                if (cleared && cleared.config) adoptTts(cleared.config)
              } catch { /* ignore */ }
              if (alive.current) setTtsForm((f) => (f ? { ...f, customModelId: '' } : f))
            }
            say('已删除自定义模型：' + id, 'ok')
          }
        } catch (error) { say('删除失败：' + errText(error), 'err') }
      }), [runBusy, ttsForm, tts, adoptTts, say])

      const deselectCustomModel = useCallback(() => runBusy('tts', async () => {
        try {
          const r = await post(CC + '/tts/config', { customModelId: '' })
          if (r && r.config) adoptTts(r.config)
          else if (alive.current) setTtsForm((f) => (f ? { ...f, customModelId: '' } : f))
          say('已取消选用自定义模型', 'ok')
        } catch (error) { say('取消失败：' + errText(error), 'err') }
      }), [runBusy, adoptTts, say])

      const selectCustomModel = useCallback((m) => runBusy('tts', async () => {
        if (!m) return
        try {
          const patch = {
            provider: m.engine || 'gpt-sovits',
            customModelId: m.id,
            localVoiceMode: 'clone',
            ...(m.baseUrl ? (m.engine === 'mcp-local' ? { mcpUrl: m.baseUrl, mcpTransport: 'http' } : { baseUrl: m.baseUrl }) : {}),
            ...(m.refAudio ? { refAudio: m.refAudio, voice: '' } : {}),
            ...(m.refText ? { refText: m.refText } : {}),
            ...(m.checkpointDir && MANAGED_LOCAL_IDS.includes(m.engine) ? { model: m.checkpointDir, ...(m.engine === 'qwen3-local' ? { qwenModel: m.checkpointDir } : {}), localEngines: { [m.engine]: { model: m.checkpointDir } } } : {}),
          }
          const r = await post(CC + '/tts/config', patch)
          if (r && r.config) adoptTts(r.config)
          say('已选用本地 CUDA 自训模型：' + (m.name || m.id), 'ok')
        } catch (error) { say('切换失败：' + errText(error), 'err') }
      }), [runBusy, adoptTts, say])

      const setVideoLogin = useCallback((on) => runBusy('video-login', async () => {
        try {
          const r = await post(CC + '/video/bili-login', { on })
          say(on ? '分镜插件会用 B站 专用号的登录看高清' : '已关闭：分镜插件改回匿名（最高 480P）', 'ok')
          if (r && alive.current) setVideoInfo((v) => ({ ...(v || {}), ...r }))
        } catch (error) { say(errText(error), 'err') }
        await loadVideo()
      }), [runBusy, say, loadVideo])

      const setVideoSniff = useCallback((on) => runBusy('video-sniff', async () => {
        try {
          const r = await post(CC + '/video/sniff', { on })
          setVideoInfo((v) => ({ ...(v || {}), ...r }))
          say(on ? '已开启网页嗅探：yt-dlp 不认识的页面会用无头 Edge/Chrome 找视频地址' : '已关闭网页嗅探：只走 yt-dlp 支持的站点', 'ok')
        } catch (error) { say(errText(error), 'err') }
        await loadVideo()
      }), [runBusy, say, loadVideo])

      const installYtdlp = useCallback(() => runBusy('ytdlp', async () => {
        try {
          const r = await post(CC + '/doctor/install', { what: 'yt-dlp' })
          if (r && r.ok) say('yt-dlp 装好了（' + (r.version || '') + '）', 'ok')
          else say('安装失败：' + String((r && (r.error || r.output)) || '看日志').slice(-300), 'err')
        } catch (error) { say('安装失败：' + errText(error), 'err') }
        await loadVideo()
        if (tab === 'doctor') await checkDoctor()
      }), [runBusy, say, loadVideo, checkDoctor, tab])

      const qq = (agent && agent.qq) ? agent.qq : null
      const qqPeers = qq && Array.isArray(qq.peers) ? qq.peers : []
      const boundPeers = qqPeers.filter((p) => p.boundSessionId)
      // 当前选中的「要接哪个 QQ 聊天」：优先用户选的，否则已绑定的那个 / 第一个
      const bindPeerKey = qqPeers.some((p) => p.key === bindPeer) ? bindPeer : (((boundPeers[0] || qqPeers[0] || {}).key) || '')
      const bindPeerInfo = qqPeers.find((p) => p.key === bindPeerKey) || null
      const boundSession = bindPeerInfo && bindPeerInfo.boundSessionId ? bindPeerInfo.boundSessionId : ''
      const boundTitle = boundSession ? (((conversations.find((c) => c.id === boundSession) || {}).title) || boundSession) : ''
      const peerOfSession = (sid) => qqPeers.find((p) => p.boundSessionId === sid) || null
      const peerLabel = (p) => (p && p.scope === 'group' ? '群聊' : '私聊') + ' · ' + String((p && p.peerId) || '').slice(-8)
      const selectedTitle = selectedChat ? (((conversations.find((c) => c.id === selectedChat) || {}).title) || selectedChat) : ''
      const qqbotPatch = mem && mem.qqbotPatch
      const qqbotConfigSummary = (mem && mem.qqService && mem.qqService.configSummary) || (qq && qq.configSummary) || null
      const qqbotV056 = getQqbotV056Status(qqbotPatch, qqbotConfigSummary)
      const bindPeerPresetDefault = String(
        (bindPeerInfo && (bindPeerInfo.effectiveAgentPreset || bindPeerInfo.agentPreset))
        || effectiveDefaultPreset
        || eraFallbackPreset,
      ).trim() || eraFallbackPreset
      const bindPresetValue = String((bindPeerKey && bindPresetByPeer[bindPeerKey]) || bindPeerPresetDefault).trim() || eraFallbackPreset
      const newChatPresetValue = String(newChatPreset || effectiveDefaultPreset || eraFallbackPreset).trim() || eraFallbackPreset
      const memInfo = mem && mem.memory ? mem.memory : null
      const biliCfg = bili && bili.config ? bili.config : {}
      const biliReady = Boolean(bili)
      const loggedIn = Boolean(bili && bili.loggedIn)
      const customTimes = bili && Array.isArray(bili.customTimes) ? bili.customTimes : []
      const focusCount = bili ? Number(bili.focusCount || 0) : 0
      const dutyRunning = Boolean(bili && bili.dutyRunning)
      const worldRunning = Boolean(world && world.running)
      const worldMemory = world && world.memory ? world.memory : {}
      const logLines = String((bili && bili.logTail) || '').split('\n').filter((x) => x.trim() !== '').slice(-10)
      const nextLabel = !bili ? '—' : (customTimes.length ? customTimes.join('、') : (biliCfg.peakValley ? '内置谷时' : '手动'))
      const projectName = (projects.find((p) => samePath(p.cwd, cwd)) || {}).displayName || shortPath(cwd)
      const hasDraft = draft !== null
      const ttsOff = Boolean(ttsForm && ttsForm.provider === 'off')
      const ttsPreset = ttsForm && tts && Array.isArray(tts.presets) ? (tts.presets.find((p) => p.id === ttsForm.provider) || null) : null
      const ttsLocal = Boolean(ttsPreset && ttsPreset.group === 'local')
      const ttsReady = Boolean(tts && tts.enabled && ttsForm && !ttsOff && tts.provider === ttsForm.provider)
      const ttsPresets = tts && Array.isArray(tts.presets) ? tts.presets : []
      const memSessions = memInfo && Array.isArray(memInfo.sessions) ? memInfo.sessions.length : 0
      const memPeers = memInfo && Array.isArray(memInfo.peers) ? memInfo.peers : []
      const memePromptDefault = buildMemePrompt({ tags: memeView ? memeView.tags : [], paths: memeBatch ? memeBatch.paths : [] })
      const memePromptShown = memePrompt || memePromptDefault
      const isMemeBusy = Boolean(memeBusy || Object.keys(busy).some((k) => k.startsWith('meme-')))
      const qqServiceOk = Boolean(mem && mem.qqService && mem.qqService.available)
      const engineMountState = (id) => (mem && Array.isArray(mem.engines) ? mem.engines.find((e) => e && e.id === id) : null)
      const engineRow = (id, label, loaded, loadedDetail, command) => {
        const mount = engineMountState(id)
        // 挂载成功就算“在运行”；页面自己的数据（meme/memeStatus 等）没拉到时，
        // 只影响详情文案，不能因此把这一行标红。
        if (mount && mount.mounted) return { id, label, ok: true, detail: loaded ? '已内置（随本插件）' : '已内置（随本插件）· 打开对应页后显示详情', command: '' }
        if (mount && mount.installed) return { id, label, ok: true, detail: loaded ? '已单独安装' : '已单独安装 · 打开对应页后显示详情', command: '' }
        if (mount && mount.error) return { id, label, ok: false, detail: '内置挂载失败：' + mount.error, command: '' }
        return { id, label, ok: loaded, detail: loaded ? loadedDetail : '没加载', command }
      }
      const loading = !loaded

      const statusChips = [
        { label: 'B站', value: !bili ? (loading ? '读取中…' : '没连上') : (loggedIn ? '已登录' : '未登录'), ok: loggedIn },
        { label: 'QQ', value: !agent ? (loading ? '读取中…' : '没连上') : (boundSession ? '已绑定' : '未绑定'), ok: Boolean(boundSession) },
        { label: '记忆', value: !mem ? (loading ? '读取中…' : '没连上') : memSessions + ' 个对话', ok: Boolean(worldRunning) },
        { label: '分镜', value: !videoInfo ? '—' : (videoInfo.storyboard && videoInfo.storyboard.installed ? (videoInfo.ytdlp && videoInfo.ytdlp.found ? '可看视频' : '缺 yt-dlp') : '未装'), ok: Boolean(videoInfo && videoInfo.storyboard && videoInfo.storyboard.installed && videoInfo.ytdlp && videoInfo.ytdlp.found) },
        { label: '值守', value: !bili ? (loading ? '读取中…' : '没连上') : (dutyRunning ? '正在跑' : nextLabel), ok: dutyRunning || Boolean(biliCfg.peakValley) || customTimes.length > 0 },
      ]

      const runLabel = !biliReady ? 'B站 没连上' : (dutyRunning ? '正在跑…' : (loggedIn ? '现在跑一轮 B站' : '先登录 B站'))
      const canRun = biliReady && loggedIn && !dutyRunning && !busy['bili-run']

      const tabs = [
        ['home', '总览'], ['persona', '人格'], ['chat', '对话与 QQ'], ['memory', '记忆'], ['bili', 'B站'],
        ['meme', '表情包'], ['voice', '语音'], ['doctor', '环境'], ['appearance', '外观'], ['about', '关于'],
      ]

      // 左右方向键在页签间移动（标准 tablist 键盘行为）
      const onTabKey = (e) => {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'Home' && e.key !== 'End') return
        e.preventDefault()
        const ids = tabs.map((t) => t[0])
        const at = ids.indexOf(tab)
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? ids.length - 1 : (at + (e.key === 'ArrowRight' ? 1 : -1) + ids.length) % ids.length
        setTab(ids[next])
        const el = document.getElementById('dc-tab-' + ids[next])
        if (el) el.focus()
      }

      const qrStateText = loginState === 'starting' ? '正在出码…'
        : loginState === 'waiting' ? '等待扫码…'
          : loginState === 'scanned' ? '已扫，等手机确认'
            : loginState === 'expired' ? '码过期了，点「重新出码」'
              : loginState === 'error' ? '出码或查询出错了，再点一次'
                : ''
      const loginStale = loginState === 'expired' || loginState === 'error'

      const qqBindPanel = (() => {
        if (!qqBind) return h('div', { className: 'dc-note', style: { marginTop: '8px' } }, loading ? '正在读取机器人绑定状态…' : '读不到 QQ 网关的绑定状态（网关没加载或没响应）。')
        if (qqPhase === 'waiting' && qqBind.qrSvg) {
          return h('div', null,
            h('div', { className: 'dc-note', style: { marginTop: '12px' } }, '用手机 QQ 扫码绑定机器人（扫完这里会自动更新）'),
            h('div', { className: 'dc-qr-wrap' }, h('img', { className: 'dc-qr', src: qqBind.qrSvg, alt: '绑定 QQ 机器人的二维码' })))
        }
        if (qqPhase === 'starting') return h('div', { className: 'dc-note', style: { marginTop: '8px' } }, '正在生成绑定码…')
        if (qqPhase === 'saving') return h('div', { className: 'dc-note', style: { marginTop: '8px' } }, '已扫码，正在保存凭据…')
        if (qqPhase === 'failed') return h('div', { className: 'dc-banner', 'data-tone': 'err', style: { marginTop: '10px', marginBottom: 0 } }, '绑定失败：' + String(qqBind.reason || '未知原因') + '；点按钮重新扫码。')
        if (qqPhase === 'bound') {
          const connState = qqBind.connection && qqBind.connection.state
          const connLabel = connState === 'connected' ? '在线' : connState === 'connecting' ? '连接中' : connState === 'reconnecting' ? '重连中' : connState === 'disconnected' ? '已断开' : ''
          const extras = [qqBind.appId ? 'AppID ' + qqBind.appId : '', connLabel].filter(Boolean)
          return h('div', { className: 'dc-note', style: { marginTop: '8px' } }, 'QQ 机器人已绑定' + (extras.length ? '（' + extras.join(' · ') + '）' : '') + '。')
        }
        return h('div', { className: 'dc-note', style: { marginTop: '8px' } }, '需要绑定机器人时点上方扫码按钮。')
      })()

      // 新手 4 步进度计算（首次独立引导页 & 「环境」页常驻面板共用）
      const envOk = Boolean(
        (setupPlan && setupPlan.length > 0 && setupPlan.filter((x) => x.required).every((x) => x.ok))
        || (mem && mem.bili && mem.bili.venvReady && videoInfo && videoInfo.ytdlp && videoInfo.ytdlp.found),
      )
      const qqReady = Boolean(boundSession || qqPhase === 'bound' || boundPeers.length > 0)
      const channelOk = Boolean(qqReady || loggedIn)
      const personaOk = Boolean(draft && String(draft).trim().length > 0)
      const voiceOk = Boolean(tts && tts.enabled && tts.provider !== 'off')
      const rootThemeStyle = themeStyleVars(uiTheme)
      const currentPresetObj = THEME_PRESETS[uiTheme.preset] || THEME_PRESETS['cyber-mint']

      // 网关补丁这次启动刚打上 / 刚升级：要重启一次 DSH 才加载到（不然对话模式、QQ 卡片、会话分开都还是旧行为）
      const patchNotice = mem && mem.qqbotPatch && mem.qqbotPatch.changed
        ? h('div', { className: 'dc-banner', role: 'status' }, 'QQ 网关补丁已更新（对话模式、QQ 卡片、私聊 / 群聊分开记忆），重启一次 DSH 后才生效。')
        : null
      const loadNotice = loaded && loadErrors.length
        ? h('div', { className: 'dc-banner', role: 'status' }, '这些接口这次没响应，页面上对应的数据可能是旧的或空的：' + loadErrors.join('、') + '。缺插件看「环境」页；刚装的需要刷新或重启 DSH。')
        : null

      // 首次打开（或从「环境」页重新打开）时以独立向导页展示 4 步引导
      if (wizardOpen) {
        return h('div', { className: 'dc-root', 'data-theme': uiTheme.preset, style: rootThemeStyle },
          h(OnboardingView, {
            wizardStep, setWizardStep, envOk, channelOk, personaOk, voiceOk, qqReady, biliLoggedIn: loggedIn,
            setupPlan, setupState, setupLogId, setSetupLogId, runAllSetup, loadSetup,
            qqBind, qqBindPanel, qqBindRefresh, qqbotPatch, qqbotConfigSummary,
            loginQr, loginState, qrStateText, loginStale, biliLogin,
            projects, cwd, changeProject, draft, setDraft, setDirty, draftRef, dirty, hasDraft, savePersona, createPersona,
            tts, ttsForm, quickPickVoice, busy,
            onFinish: (targetTab) => finishOnboarding(targetTab || 'home'),
            onSkip: () => finishOnboarding('home'),
            onCyclePreset: cycleThemePreset,
            currentPresetName: currentPresetObj.name.split(' · ')[0],
          }),
          h('div', { 'aria-live': 'polite', 'aria-atomic': 'true' },
            toast ? h('button', { type: 'button', className: 'dc-toast', 'data-tone': toast.tone || '', title: '点一下关掉', onClick: dismissToast }, toast.text) : null))
      }

      return h('div', { className: 'dc-root', 'data-theme': uiTheme.preset, style: rootThemeStyle },
        h('div', { className: 'dc-page' },
          h('div', { className: 'dc-hero' },
            h('div', { className: 'dc-hero-top' },
              h('div', { className: 'dc-avatar', 'aria-hidden': true }, h(Icon, { name: 'leaf', size: 28 })),
              h('div', null,
                h('h1', null, 'dsh-chat-comprehension'),
                h('p', null, '一个入口：局部人格 · QQ · 记忆 · B站 · 表情包 · 语音'))),
            h('div', { className: 'dc-chips', role: 'list', 'aria-label': '状态' },
              statusChips.map((chip) => h('span', { key: chip.label, className: 'dc-chip', role: 'listitem' },
                h('span', { className: 'dc-dot' + (chip.ok ? ' ok' : ''), 'aria-hidden': true }),
                chip.label + '：', h('b', null, chip.value)))),
            h('div', { className: 'dc-hero-actions' },
              h(Btn, { icon: 'play', kind: 'primary', disabled: !canRun, onClick: biliRun }, busy['bili-run'] ? '正在开跑…' : runLabel),
              h(Btn, { icon: 'link', onClick: () => setTab('chat') }, '对话与 QQ'),
              h(Btn, { icon: 'memory', onClick: () => setTab('memory') }, '看看记忆'),
              h(Btn, { icon: 'spark', onClick: () => setTab('appearance') }, '外观设置'))),

          h('div', { className: 'dc-tabs', role: 'tablist', 'aria-label': '陪伴设置分页', onKeyDown: onTabKey },
            tabs.map(([id, label]) => h('button', {
              key: id, id: 'dc-tab-' + id, type: 'button', role: 'tab', className: 'dc-tab',
              'aria-selected': tab === id ? 'true' : 'false', 'aria-controls': 'dc-panel', tabIndex: tab === id ? 0 : -1,
              onClick: () => setTab(id),
            }, label))),

          h('div', { id: 'dc-panel', role: 'tabpanel', 'aria-labelledby': 'dc-tab-' + tab },
          patchNotice,
          loadNotice,

          tab === 'home' ? h('div', null,
            h('div', { className: 'dc-grid' },
              h(Card, null, h(Metric, { loading: !bili && loading, value: (bili && bili.pickedToday) || 0, unit: '条', label: '今天 B站 挑到' })),
              h(Card, null, h(Metric, { loading: !world && loading, value: (worldMemory.turns != null ? worldMemory.turns : 0), unit: '轮', label: 'QQ 专属记忆' })),
              h(Card, null, h(Metric, { loading: !bili && loading, value: focusCount, unit: '个', label: '关注 UP 主' })),
              h(Card, null, h(Metric, { loading: !bili && loading, value: nextLabel, label: '下一次值守' }))),
            h('div', { className: 'dc-split', style: { marginTop: '16px' } },
              h(Card, { title: '最近在做什么', sub: 'B站 值班日志的最后几行' },
                logLines.length ? h('pre', { className: 'dc-pre' }, logLines.join('\n'))
                  : h('div', { className: 'dc-empty' }, !bili ? (loading ? '读取中…' : 'B站 值班插件没响应。') : '还没有日志。登录 B站 后跑一轮就有了。')),
              h(Card, { title: '今天的小结', sub: '挑到的视频会写进报告' },
                h('div', { className: 'dc-row', style: { marginBottom: '10px' } },
                  h(Badge, { tone: bili && bili.ranToday > 0 ? 'ok' : 'neutral' }, (bili && bili.ranToday ? bili.ranToday : 0) + ' 轮'),
                  h(Badge, { tone: pickedTone(bili) }, ((bili && bili.pickedToday) || 0) + ' / ' + ((biliCfg && biliCfg.perDay) ?? 5) + ' 条')),
                h('div', { className: 'dc-note', style: { marginBottom: '8px', wordBreak: 'break-all' } }, (bili && bili.reportPath) || '报告还没生成'),
                h('div', { className: 'dc-row' },
                  h(Btn, { icon: 'copy', disabled: !bili || !bili.reportPath, onClick: () => copy(bili && bili.reportPath, '报告路径') }, '复制报告路径'),
                  h(Btn, { icon: 'refresh', onClick: () => load() }, '刷新'))))) : null,

          tab === 'persona' ? h('div', { className: 'dc-split' },
            h(Card, { title: '项目人格', sub: '可选项；每个项目一份，进这个项目时按它说话' },
              h('div', { className: 'dc-banner', 'data-tone': 'info', style: { marginBottom: '10px' } },
                h('div', null,
                  '需要灵感？可前往 ',
                  h('a', { href: AIGENGTU_URL, target: '_blank', rel: 'noopener noreferrer', style: { color: 'var(--cy-cyan)', fontWeight: 650 } }, 'https://aigengtu.com/'),
                  ' 查找喜欢的角色提示词并直接粘贴到右侧。')),
              h('label', { className: 'dc-label', htmlFor: 'dc-project' }, '项目目录'),
              projects.length ? h('select', { id: 'dc-project', className: 'dc-select', value: cwd, onChange: (e) => changeProject(e.target.value) },
                projects.map((p) => h('option', { key: p.cwd, value: p.cwd }, (p.displayName || shortPath(p.cwd)) + ' — ' + p.cwd)))
                : h('div', { className: 'dc-empty' }, !agent ? (loading ? '读取中…' : 'dsh-agent-md 没响应，读不到工作区。') : '还没有工作区'),
              h('div', { className: 'dc-note', style: { marginTop: '8px' } }, '当前：' + (projectName || '未选择')),
              h('div', { className: 'dc-row', style: { marginTop: '12px' } },
                h(Btn, { icon: 'save', kind: 'primary', disabled: busy.save || !hasDraft || cwd === '', onClick: savePersona }, busy.save ? '保存中…' : (dirty ? '保存修改' : '保存')),
                h(Btn, { icon: 'spark', disabled: busy.create || cwd === '', onClick: () => createPersona(false) }, '按模板新建'),
                h(Btn, { icon: 'open', onClick: () => window.open(AIGENGTU_URL, '_blank', 'noopener') }, '去 aigengtu.com 找提示词 ↗'),
                createConfirm ? h(Btn, { icon: 'check', kind: 'danger', disabled: busy.create, onClick: () => createPersona(true) }, '覆盖为模板') : null,
                createConfirm ? h(Btn, { icon: 'refresh', onClick: () => setCreateConfirm(false) }, '取消') : null,
                h(Btn, { icon: 'folder', disabled: busy.open || cwd === '', onClick: openPersona }, '打开原文件')),
              createConfirm ? h('div', { className: 'dc-note', style: { marginTop: '8px' } }, '「覆盖为模板」会用模板替换这个项目现有的人格正文。') : null,
              h('div', { style: { marginTop: '16px' } },
                h(ToggleRow, { label: '启用局部人格', note: '关掉后这个项目就不再注入人格', disabled: !agent, on: agent ? agent.projectPersonaEnabled !== false : false, onChange: (v) => agentConfig({ projectPersonaEnabled: v }) }),
                h(ToggleRow, { label: '优先读项目里的 AGENT.md', note: '仓库自带的人设文件；有就优先于这里这份', disabled: !agent, on: agent ? Array.isArray(agent.localNames) && agent.localNames.length > 0 : false, onChange: (v) => agentConfig({ localNames: v ? ['AGENT.md'] : [] }) }))),
            h(Card, { title: '人格正文', sub: dirty ? '有未保存的修改' : '改动会在下一个回合生效' },
              h('textarea', { className: 'dc-textarea', value: draft === null ? '' : draft, spellCheck: false, 'aria-label': '人格正文',
                disabled: draft === null, placeholder: draft === null ? (loading ? '读取中…' : '先选一个项目') : '这个项目还没有局部人格；可以直接写，或点「按模板新建」',
                onChange: (e) => { setDraft(e.target.value); setDirty(true); draftRef.current.dirty = true; draftRef.current.text = e.target.value } }),
              h('div', { className: 'dc-note', style: { marginTop: '8px' } }, '字数：' + String((draft || '').length) + ' · 只影响语气与行事风格'))) : null,

          tab === 'chat' ? h('div', { className: 'dc-list', style: { gap: '16px' } },
            qqbotV056.hasPending ? h(QqbotV056Banner, { qqbotPatch, configSummary: qqbotConfigSummary, placement: 'chat' }) : null,
            h('div', { className: 'dc-grid two' },
              h(GlobalModelCard, {
                modelsInfo, pick: globalPick, saved: globalModel && globalModel.saved, busy,
                onPick: setGlobalPick, onSave: saveGlobalModel, onClear: clearGlobalModel,
              }),
              h(GlobalPresetCard, {
                presetsInfo: effectivePresetsInfo,
                saved: savedDefaultPreset,
                effective: effectiveDefaultPreset,
                fallback: fallbackDefaultPreset,
                busy,
                onSave: saveGlobalPreset,
                onRefresh: loadPresets,
              })),
            h(ModelInputCard, { caps: modelCaps, busy, onSet: setModelInputType, onRefresh: loadModelCaps }),
            h(Card, {
              title: 'QQ 绑定',
              sub: !agent ? (loading ? '读取中…' : 'dsh-agent-md 没响应') : (qq && qq.installed ? (qq.running ? '网关运行中' : '网关未运行') : '网关未加载'),
              actions: h(Btn, { icon: 'qr', disabled: busy['qq-qr'], onClick: qqBindRefresh }, busy['qq-qr'] ? '出码中…' : '扫码绑定机器人'),
            },
              h('div', { className: 'dc-row' },
                h(Badge, { tone: qq && qq.running ? 'ok' : 'warn' }, qq && qq.installed ? (qq.running ? '网关运行中' : '网关未运行') : '网关未加载'),
                h('div', { style: { flex: 1 } })),
              qqPeers.length ? h('div', { style: { marginTop: '10px' } },
                h('label', { className: 'dc-label', htmlFor: 'dc-bind-peer' }, '要接哪个 QQ 聊天（私聊 / 群聊分开选）'),
                h('select', { id: 'dc-bind-peer', className: 'dc-select', value: bindPeerKey, onChange: (e) => setBindPeer(e.target.value) },
                  qqPeers.map((p) => h('option', { key: p.key, value: p.key },
                    peerLabel(p) + (p.boundSessionId ? '（已接到对话）' : '')))),
                h('div', { style: { marginTop: '10px', paddingTop: '10px', borderTop: '1px solid var(--cy-line)' } },
                  h('label', { className: 'dc-label', style: { marginTop: 0 }, htmlFor: 'dc-bind-preset' }, '为这个 QQ 聊天新建对话并绑定（私聊 / 群聊可选当前 DSH 版本支持的模式）'),
                  h('div', { className: 'dc-row' },
                    h('select', {
                      id: 'dc-bind-preset',
                      className: 'dc-select',
                      value: bindPresetValue,
                      disabled: Boolean(busy['chat-new-' + bindPeerKey]) || !bindPeerKey,
                      onChange: (e) => {
                        const val = e.target.value
                        setBindPresetByPeer((prev) => ({ ...prev, [bindPeerKey]: val }))
                      },
                    }, renderPresetOptions(effectivePresetsInfo, bindPresetValue)),
                    h(Btn, {
                      icon: 'spark', kind: 'primary',
                      disabled: Boolean(busy['chat-new-' + bindPeerKey]) || !bindPeerKey,
                      onClick: () => createQqSession(bindPeerKey, bindPresetValue),
                    }, busy['chat-new-' + bindPeerKey] ? '新建中…' : '按所选模式新建对话并绑定')),
                  h('div', { className: 'dc-note', style: { marginTop: '6px' } },
                    (formatPresetDesc(bindPresetValue, effectivePresetsInfo) ? formatPresetDesc(bindPresetValue, effectivePresetsInfo) + ' ' : '')
                    + '默认「' + formatPresetLabel(effectiveDefaultPreset, effectivePresetsInfo) + '」；新建后会立刻绑定到当前选中的 QQ 私聊 / 群聊。')),
                h('div', { style: { marginTop: '10px', paddingTop: '10px', borderTop: '1px solid var(--cy-line)' } },
                  h('div', { className: 'dc-note' },
                    '或绑定已有对话：' + (selectedTitle || '还没选') + ' · 要接到：' + (bindPeerInfo ? peerLabel(bindPeerInfo) : '—')),
                  h('div', { className: 'dc-row', style: { marginTop: '8px' } },
                    h(Btn, { icon: 'link', disabled: busy.qq || selectedChat === '' || !bindPeerKey, onClick: () => bindQqChat(selectedChat, bindPeerKey) }, bindPeerInfo && bindPeerInfo.boundSessionId === selectedChat && selectedChat !== '' ? '这个对话就接在这里' : '把选中的对话接到这个 QQ 聊天'),
                    bindPeerInfo && bindPeerInfo.boundSessionId ? h(Btn, { icon: 'link', onClick: () => unbindQqPeer(bindPeerKey), disabled: busy.qq }, '解除这个聊天的绑定') : null)))
                : h('div', { className: 'dc-note', style: { marginTop: '8px' } }, '还没有记录到任何 QQ 聊天：先在 QQ 里给机器人发一条消息（私聊或群里 @ 它），再回来。'),
              boundPeers.length ? h('div', { style: { marginTop: '12px' } },
                h('div', { className: 'dc-label' }, '当前绑定（私聊 / 群聊分开显示）'),
                h('div', { className: 'dc-list' }, boundPeers.map((p) => {
                  const boundRow = conversations.find((c) => c.id === p.boundSessionId) || null
                  const modeId = String(p.sessionAgentPreset || (boundRow && boundRow.agentPreset) || p.effectiveAgentPreset || '').trim()
                  return h('div', { key: p.key, className: 'dc-item' },
                    h('div', { className: 'dc-item-main' },
                      h('div', { className: 'dc-item-title' }, peerLabel(p) + ' → ' + ((boundRow && boundRow.title) || p.boundSessionId)),
                      h('div', { className: 'dc-item-sub' }, (p.scope === 'group' ? '群聊' : '私聊') + (modeId ? ' · 模式 ' + formatPresetLabel(modeId, effectivePresetsInfo) : ''))),
                    h('div', { className: 'dc-row', style: { gap: '6px' } },
                      modeId ? h(Badge, null, formatPresetLabel(modeId, effectivePresetsInfo)) : null,
                      h(Badge, { tone: p.scope === 'group' ? 'warn' : 'ok' }, p.scope === 'group' ? '群聊' : '私聊'),
                      h(Btn, { icon: 'open', kind: 'ghost', onClick: () => openChat(p.boundSessionId) }, '打开')))
                })))
                : h('div', { className: 'dc-note', style: { marginTop: '10px' } }, '当前没有绑定任何 QQ 聊天。'),
              mem && mem.qqbotPatch ? h('div', { className: 'dc-note', style: { marginTop: '4px' } }, '网关补丁：' + (mem.qqbotPatch.patched ? (mem.qqbotPatch.version ? '已打（' + mem.qqbotPatch.version + '）' : '已打') : (mem.qqbotPatch.found ? '未打，到「环境」页点「打 QQ 网关补丁」' : '没装 QQ 网关'))) : null,
              qqBindPanel),
            h(Card, {
              title: '对话',
              sub: '这个项目下的窗口；默认只显示最近 3 个（新建时可选择 DSH 模式，默认' + formatPresetLabel(effectiveDefaultPreset, effectivePresetsInfo) + '）',
              actions: h('div', { className: 'dc-row' },
                conversations.length > 3 ? h(Btn, { icon: 'refresh', onClick: () => setShowAllChats((v) => !v) }, showAllChats ? '收起' : '显示更多（+' + (conversations.length - 3) + '）') : null,
                h('select', {
                  className: 'dc-select',
                  'data-narrow': '',
                  'aria-label': '新建对话的 DSH 模式',
                  style: { width: 'auto', minWidth: '124px', padding: '7px 10px' },
                  value: newChatPresetValue,
                  disabled: Boolean(busy.chat),
                  onChange: (e) => setNewChatPreset(e.target.value),
                }, renderPresetOptions(effectivePresetsInfo, newChatPresetValue)),
                h(Btn, { icon: 'spark', kind: 'primary', onClick: () => newChat(newChatPresetValue), disabled: busy.chat || cwd === '' }, busy.chat ? '新建中…' : '新建')),
            },
              conversations.length ? h('div', { className: 'dc-list' },
                (showAllChats ? conversations : conversations.slice(0, 3)).map((c) => {
                  const expanded = Boolean(expandedChats[c.id])
                  const boundPeerOfChat = peerOfSession(c.id)
                  const isBound = Boolean(boundPeerOfChat)
                  const chatMode = String(c.agentPreset || (boundPeerOfChat && boundPeerOfChat.sessionAgentPreset) || '').trim()
                  const stop = (e) => { if (e && e.stopPropagation) e.stopPropagation() }
                  return h('div', { key: c.id, className: 'dc-block', 'data-on': selectedChat === c.id ? '' : undefined },
                    h('div', {
                      className: 'dc-block-head', role: 'button', tabIndex: 0, 'aria-expanded': expanded ? 'true' : 'false',
                      'aria-controls': 'dc-chat-' + c.id, 'aria-label': c.title + (isBound ? '（QQ 正在用）' : '') + (expanded ? '，收起' : '，展开'),
                      onClick: () => toggleChat(c.id),
                      onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleChat(c.id) } },
                    },
                      h('span', { className: 'dc-caret', 'data-open': expanded ? '' : undefined, 'aria-hidden': true }, '▸'),
                      h('div', { className: 'dc-item-main' },
                        h('div', { className: 'dc-item-title', title: c.title }, c.title),
                        h('div', { className: 'dc-item-sub' }, fmtTime(c.updatedAt) + (c.running ? ' · 运行中' : '') + (chatMode ? ' · ' + formatPresetLabel(chatMode, effectivePresetsInfo) : '') + (isBound ? ' · QQ ' + (boundPeerOfChat.scope === 'group' ? '群聊' : '私聊') + '正在用' : ''))),
                      h('div', { className: 'dc-row', style: { gap: '6px' } },
                        chatMode ? h(Badge, null, formatPresetLabel(chatMode, effectivePresetsInfo)) : null,
                        isBound ? h(Badge, { tone: boundPeerOfChat.scope === 'group' ? 'warn' : 'ok' }, 'QQ ' + (boundPeerOfChat.scope === 'group' ? '群聊' : '私聊')) : null)),
                    expanded ? h('div', { className: 'dc-block-body', id: 'dc-chat-' + c.id },
                      h('div', { className: 'dc-note', style: { wordBreak: 'break-all' } }, 'ID：' + c.id),
                      h('div', { className: 'dc-note', style: { wordBreak: 'break-all' } }, '目录：' + (c.cwd || '—')),
                      chatMode ? h('div', { className: 'dc-note' }, '模式：' + formatPresetLabel(chatMode, effectivePresetsInfo) + '（' + chatMode + '）') : null,
                      h('div', { className: 'dc-row', style: { marginTop: '4px' } },
                        h(Btn, { icon: 'open', onClick: (e) => { stop(e); openChat(c.id) } }, '打开'),
                        h(Btn, { icon: 'link', kind: 'primary', disabled: busy.qq || isBound, onClick: (e) => { stop(e); bindQqChat(c.id, bindPeerKey) } }, isBound ? '已接到 QQ' : '接到选中的 QQ 聊天'),
                        h(Btn, { icon: 'copy', onClick: (e) => { stop(e); copy(c.id, '对话 ID') } }, '复制 ID'))) : null)
                }))
                : h('div', { className: 'dc-empty' }, !sessionsSnap ? '读取对话列表中…' : (cwd === '' ? '先在「人格」页选一个项目' : '还没有对话；点右上角「新建」')),
              !showAllChats && conversations.length > 3
                ? h('div', { className: 'dc-note', style: { marginTop: '8px' } }, '还有 ' + (conversations.length - 3) + ' 个对话没显示；点「显示更多」展开。')
                : null),
            h(ChatProfileCard, {
              data: chatProfiles, modelsInfo, presetsInfo: effectivePresetsInfo, effectiveDefaultPreset, busy, draft: chatDraft, modelSel: chatModelSel,
              onDraft: (peerKey, text) => setChatDraft((prev) => ({ ...prev, [peerKey]: text })),
              onModel: (peerKey, patch) => setChatModelSel((prev) => {
                const savedList = (chatProfiles && Array.isArray(chatProfiles.models)) ? chatProfiles.models : []
                const savedRow = savedList.find((m) => m.peerKey === peerKey) || {}
                const base = prev[peerKey] || { provider: savedRow.provider || '', model: savedRow.model || '', reasoningEffort: savedRow.reasoningEffort || '' }
                return { ...prev, [peerKey]: { ...base, ...patch } }
              }),
              onSavePersona: saveChatPersona, onDeletePersona: removeChatPersona,
              onSaveModel: saveChatModel, onDeleteModel: removeChatModel, onWorkspace: saveChatWorkspace,
              onPreset: saveChatPreset, onNewSession: createQqSession, onOpenSession: openChat,
              onRefresh: loadChats,
            })) : null,

          tab === 'memory' ? h('div', null,
            h('div', { className: 'dc-grid' },
              h(Card, null, h(Metric, { loading: !world && loading, value: worldMemory.turns != null ? worldMemory.turns : 0, unit: '轮', label: '已经记住的最近对话' })),
              h(Card, null, h(Metric, { loading: !world && loading, value: worldMemory.records != null ? worldMemory.records : 0, label: '归档消息' })),
              h(Card, null, h(Metric, { loading: !mem && loading, value: memSessions, unit: '个', label: '参与记忆的对话（所有 QQ 聊天合计）' })),
              h(Card, null, h(Metric, { loading: !world && loading, value: !world ? '没连上' : (worldRunning ? '运行中' : '停着'), label: '记忆引擎' }))),
            h(Card, { title: '按 QQ 聊天分组', sub: '私聊和每个群各一组：各记各的，不会串', className: 'dc-span-all' },
              memPeers.length
                ? h('div', { className: 'dc-list' }, memPeers.map((p) => h('div', { key: p.peerKey, className: 'dc-item' },
                  h('div', { className: 'dc-item-main' },
                    h('div', { className: 'dc-item-title' }, (p.scope === 'group' ? '群聊' : '私聊') + ' · ' + String(p.peerId || '').slice(-8)),
                    h('div', { className: 'dc-item-sub' }, '记忆对话 ' + p.sessions + ' 个 · ' + (p.mirrorInfo && p.mirrorInfo.exists ? '镜像更新于 ' + fmtTime(p.mirrorInfo.updatedAt) : '还没有镜像'))),
                  p.current ? h(Badge, null, '当前 ' + String(p.current).slice(-8)) : null)))
                : h('div', { className: 'dc-empty' }, !mem ? (loading ? '读取中…' : '读不到 /api/companion/state。') : '还没有 QQ 聊天记忆；在 QQ 里说句话就会开始记。')),
            h('div', { className: 'dc-split', style: { marginTop: '16px' } },
              h(Card, { title: '记忆镜像', sub: '每个 QQ 聊天各一份，这里显示最近更新的那份（只显示最后一段）' },
                memInfo && memInfo.mirrorInfo && memInfo.mirrorInfo.exists
                  ? h('pre', { className: 'dc-pre', style: { maxHeight: '420px' }, tabIndex: 0, 'aria-label': '记忆镜像内容' }, memInfo.mirror || '（镜像文件是空的）')
                  : h('div', { className: 'dc-empty' }, !mem ? (loading ? '读取中…' : '读不到 /api/companion/state。') : '还没有记忆镜像。在 QQ 里说句话就会生成。')),
              h(Card, { title: '规则', sub: '简单说' },
                h('div', { className: 'dc-note', style: { lineHeight: '1.9', whiteSpace: 'pre-line' } },
                  '· 私聊和每个群各自一组记忆，只读自己这个聊天用过的对话；\n· 换过对话（比如悄悄开新窗口）时，上一段只作为「以前说过的话」被读取；\n· 别的 QQ 聊天不会读到这边说的话；\n· 私聊镜像在 .dsh/agents/qq-memory-c2c-<后8位>.md，群聊是 qq-memory-group-<群号后8位>.md。'),
                h('div', { className: 'dc-row', style: { marginTop: '12px' } },
                  h(Btn, { icon: 'copy', disabled: !(memInfo && memInfo.mirrorPath), onClick: () => copy(memInfo && memInfo.mirrorPath, '镜像文件路径') }, '复制镜像路径'),
                  h(Btn, { icon: 'copy', disabled: !(memInfo && memInfo.path), onClick: () => copy(memInfo && memInfo.path, '记忆清单路径') }, '复制清单路径'),
                  h(Btn, { icon: 'memory', onClick: () => load() }, '刷新'))))) : null,

          tab === 'bili' ? h('div', { className: 'dc-split' },
            h('div', { className: 'dc-list', style: { gap: '16px' } },
              h(Card, { title: '账号', sub: !biliReady ? (loading ? '读取中…' : 'B站 值班插件没响应') : (loggedIn ? '已登录专用号' : '还没登录；扫码就行') },
                !biliReady ? h('div', { className: 'dc-empty' }, loading ? '读取中…' : '读不到 dsh-bili-scroll 的状态；看「环境」页是否装好。')
                  : loggedIn
                    ? h('div', null,
                      h('div', { className: 'dc-row' },
                        h(Badge, { tone: 'ok' }, 'B站 已登录'),
                        h('span', { className: 'dc-note' }, '关注 ' + focusCount + ' 个 UP 主'),
                        h('div', { style: { marginLeft: 'auto' } },
                          logoutConfirm
                            ? h('div', { className: 'dc-row' },
                              h(Btn, { icon: 'check', kind: 'danger', disabled: busy.logout, onClick: biliLogout }, busy.logout ? '退出中…' : '确认退出'),
                              h(Btn, { icon: 'refresh', onClick: () => setLogoutConfirm(false) }, '取消'))
                            : h(Btn, { icon: 'open', kind: 'danger', onClick: () => setLogoutConfirm(true) }, '退出登录'))),
                      logoutConfirm
                        ? h('div', { className: 'dc-note', style: { marginTop: '8px' } }, '退出后这个专用号就不能再跑值班了；已生成的日报、已发出去的私信不会删。')
                        : null)
                    : h('div', null,
                      h('div', { className: 'dc-note', style: { marginBottom: '10px' } }, '用给机器人单独开的小号扫；手机上确认时选「记住我」。'),
                      h('div', { className: 'dc-row' },
                        h(Btn, { icon: 'qr', kind: 'primary', disabled: busy['bili-login'], onClick: biliLogin }, loginQr ? '重新出码' : '扫码登录'),
                        qrStateText ? h('span', { className: 'dc-note', role: 'status' }, qrStateText) : null),
                      loginQr ? h('div', { className: 'dc-qr-wrap', 'data-stale': loginStale ? '' : undefined },
                        h('img', { className: 'dc-qr', src: loginQr, alt: 'B站 登录二维码' }),
                        loginStale ? h('div', { className: 'dc-qr-mask' }, loginState === 'expired' ? '已过期' : '出错了') : null) : null)),
              h(Card, { title: '什么时候跑', sub: '内置谷时 + 自定义时间点可以并存' },
                (biliReady && !biliCfg.peakValley && customTimes.length === 0) ? h('div', { className: 'dc-banner' }, '自动跑已关闭：现在只能手动点「现在跑一轮」') : null,
                h(ToggleRow, { label: '峰谷时段自动刷', note: '工作日 12–14、18:00 之后（周末也算）', disabled: !biliReady, on: Boolean(biliCfg.peakValley), onChange: (v) => biliPatch({ peakValley: v }) }),
                h('label', { className: 'dc-label', htmlFor: 'dc-times' }, '自定义时间点（HH:MM，逗号或换行；回车或点别处保存）'),
                h(DraftField, { id: 'dc-times', disabled: !biliReady, value: customTimes.join('、'), placeholder: '例：00:30、13:00', onCommit: (v) => biliPatch({ customTimes: String(v || '') }) }),
                h(ToggleRow, { label: '联网校时', note: '用服务器时间校准定时器', disabled: !biliReady, on: biliCfg.timeSync !== false, onChange: (v) => biliPatch({ timeSync: v }) }),
                h('div', { className: 'dc-row', style: { marginTop: '12px' } },
                  h(Btn, { icon: 'play', kind: 'primary', disabled: !canRun, onClick: biliRun }, busy['bili-run'] ? '正在开跑…' : (dutyRunning ? '正在跑…' : '现在跑一轮')),
                  h(Btn, { icon: 'copy', disabled: !bili || !bili.reportPath, onClick: () => copy(bili && bili.reportPath, '报告路径') }, '复制报告路径'))),
              h(Card, { title: '关注什么', sub: '关注 UP 主 / 自己写的分区，可以只开一边，也可以都开' },
                h(ToggleRow, { label: '关注 UP 主（专用号的关注列表）', note: '每轮从关注列表里随机挑；不想看他们就把这个关掉', disabled: !biliReady, on: biliCfg.focusFollowings !== false, onChange: (v) => biliPatch({ focusFollowings: v }) }),
                h('div', { className: 'dc-row', style: { marginTop: '8px' } },
                  h('label', { className: 'dc-label', style: { margin: 0 }, htmlFor: 'dc-focus-limit' }, '每轮最多看'),
                  h(DraftField, { id: 'dc-focus-limit', 'data-narrow': '', style: { width: '88px' }, type: 'number', min: 1, max: 30, disabled: !biliReady,
                    value: String(biliCfg.focusLimit ?? 12), normalize: (v) => Math.max(1, Math.min(30, Number(v) || 12)), onCommit: (v) => biliPatch({ focusLimit: v }) }),
                  h('span', { className: 'dc-note' }, '个 UP 主')),
                h(ToggleRow, { label: '按我写的分区 / 题材', note: '和上面的 UP 主互不冲突；关掉就只看 UP 主或默认来源', disabled: !biliReady, on: Boolean(biliCfg.focusTopicsEnabled), onChange: (v) => biliPatch({ focusTopicsEnabled: v }) }),
                h('div', { className: 'dc-note', style: { marginTop: '4px' } }, '写下你平时想看的分区 / 题材 / 会搜的词；模型会按这些去搜。改完点「确认」。'),
                h('textarea', {
                  className: 'dc-textarea', style: { minHeight: '86px' }, disabled: !biliReady, 'aria-label': '想看的分区 / 题材',
                  value: topicsEdit === null ? String(biliCfg.focusTopics || '') : topicsEdit,
                  placeholder: '例：科技区、AI、原神、大学生活、纪录片；也可以写具体关键词',
                  onChange: (e) => setTopicsEdit(e.target.value),
                }),
                h('div', { className: 'dc-row', style: { marginTop: '8px' } },
                  h(Btn, {
                    icon: 'save', kind: 'primary', disabled: busy['focus-save'] || !biliReady,
                    onClick: () => runBusy('focus-save', async () => {
                      const ok = await biliPatch({ focusTopics: String(topicsEdit === null ? (biliCfg.focusTopics || '') : topicsEdit) })
                      if (ok) say('关注范围已保存', 'ok')
                    }),
                  }, busy['focus-save'] ? '保存中…' : '确认')),
                h(ToggleRow, { label: '带 QQ 记忆摘要', note: '让这一轮知道你们最近在聊什么', disabled: !biliReady, on: biliCfg.memoryExcerpt !== false, onChange: (v) => biliPatch({ memoryExcerpt: v }) }),
                h('div', { className: 'dc-note', style: { marginTop: '8px' } }, '语气、称呼与性格由「人格」页决定（' + (bili && bili.personaChars ? '读到 ' + bili.personaChars + ' 字' : '没读到') + '）。'),
                h('div', { className: 'dc-row', style: { marginTop: '8px' } },
                  h('label', { className: 'dc-label', style: { margin: 0 }, htmlFor: 'dc-per-day' }, '每天最多挑'),
                  h(DraftField, { id: 'dc-per-day', 'data-narrow': '', style: { width: '88px' }, type: 'number', min: 0, disabled: !biliReady,
                    value: String(biliCfg.perDay ?? 5), normalize: (v) => Math.max(0, Number(v) || 0), onCommit: (v) => biliPatch({ perDay: v }) }),
                  h('span', { className: 'dc-note' }, '条'))),
              h(Card, { title: '值班模型', sub: 'B站 这一轮单独用哪个模型；留空就跟「默认模型（全局）」' },
                (() => {
                  const providers = (modelsInfo && Array.isArray(modelsInfo.providers)) ? modelsInfo.providers : []
                  const pick = roundPick || { provider: String(biliCfg.roundProvider || ''), model: String(biliCfg.roundModel || '') }
                  const models = (modelsInfo && modelsInfo.models && pick.provider) ? (modelsInfo.models[pick.provider] || []) : []
                  return h('div', null,
                    h('div', { className: 'dc-row' },
                      h('div', { style: { flex: 1 } },
                        h('label', { className: 'dc-label' }, '提供商'),
                        providers.length
                          ? h('select', { className: 'dc-select', value: pick.provider, onChange: (e) => setRoundPick({ provider: e.target.value, model: '' }) },
                              h('option', { value: '' }, '（跟默认模型）'),
                              providers.map((p) => h('option', { key: p.id, value: p.id }, p.label || p.id)))
                          : h('input', { className: 'dc-input', value: pick.provider, placeholder: 'deepseek-account', onChange: (e) => setRoundPick({ provider: e.target.value, model: pick.model }) })),
                      h('div', { style: { flex: 1 } },
                        h('label', { className: 'dc-label' }, '模型'),
                        models.length
                          ? h('select', { className: 'dc-select', value: pick.model, disabled: !pick.provider, onChange: (e) => setRoundPick({ ...pick, model: e.target.value }) },
                              h('option', { value: '' }, '（跟默认）'),
                              models.map((m) => h('option', { key: m.id, value: m.id }, m.label || m.id)))
                          : h('input', { className: 'dc-input', value: pick.model, placeholder: 'deepseek-flash', onChange: (e) => setRoundPick({ provider: pick.provider, model: e.target.value }) }))),
                    h('div', { className: 'dc-row', style: { marginTop: '10px' } },
                      h(Btn, { icon: 'save', kind: 'primary', disabled: busy['round-model'] || !biliReady, onClick: saveRoundModel }, busy['round-model'] ? '保存中…' : '确认')),
                    h('div', { className: 'dc-note', style: { marginTop: '8px' } },
                      '现在：' + (biliCfg.roundProvider ? biliCfg.roundProvider + ' / ' + (biliCfg.roundModel || '默认') : '跟「默认模型（全局）」')))
                })()),
              h(Card, { title: '私信互通', sub: '你在 B站 私信里说话，它用「人格」页的语气回你' },
                h(ToggleRow, { label: '收到你的私信就回', note: '只回你本人（UID ' + (biliCfg.dmUid || biliCfg.dmOwnerUid || '没填') + '）；查私信是纯代码、不花 token，只有真的回复才花', disabled: !biliReady, on: biliCfg.dmWatch === true, onChange: (v) => biliPatch({ dmWatch: v }) }),
                h(ToggleRow, { label: '读图', note: '用 DSH 当前的主模型读图（模型需要支持图片输入）；只有新消息真正读图时才花 token', disabled: !biliReady, on: biliCfg.dmReadImages !== false, onChange: (v) => biliPatch({ dmReadImages: v }) }),
                h('div', { className: 'dc-row', style: { marginTop: '8px' } },
                  h('span', { className: 'dc-note' }, '每'),
                  h(DraftField, { 'data-narrow': '', style: { width: '80px' }, type: 'number', min: 1, disabled: !biliReady, 'aria-label': '查私信间隔（分钟）',
                    value: String(biliCfg.dmWatchMinutes ?? 1), normalize: (v) => Math.max(1, Number(v) || 1), onCommit: (v) => biliPatch({ dmWatchMinutes: v }) }),
                  h('span', { className: 'dc-note' }, '分钟查一次')),
                h('div', { className: 'dc-note', style: { marginTop: '8px' } },
                  '语气来自「人格」页（' + (bili && bili.personaChars ? bili.personaChars + ' 字' : '没读到') + '）；读图走 DSH 主模型。',
                  h('br'), '按上面的间隔查私信是纯 B站 HTTP，不花 token；只有新消息的回复和读图才花 token。开关即时生效。')),
              h(Card, { title: '更多设置', sub: '评论 / 收藏 / 转写这些默认关' },
                h('div', { className: 'dc-row', style: { marginBottom: '4px' } },
                  h('label', { className: 'dc-label', style: { margin: 0 }, htmlFor: 'dc-dm-mode' }, '投递'),
                  h('select', { id: 'dc-dm-mode', className: 'dc-select', 'data-narrow': '', style: { width: '130px' }, disabled: !biliReady, value: biliCfg.dmMode || 'only', onChange: (e) => biliPatch({ dmMode: e.target.value }) },
                    h('option', { value: 'only' }, '只私信'),
                    h('option', { value: 'both' }, '评论 + 私信'),
                    h('option', { value: 'off' }, '只写报告')),
                  h('label', { className: 'dc-note', htmlFor: 'dc-dm-uid' }, '收件人'),
                  h(DraftField, { id: 'dc-dm-uid', 'data-narrow': '', style: { width: '120px' }, type: 'number', min: 0, disabled: !biliReady,
                    value: String(biliCfg.dmUid || 0), normalize: (v) => Math.max(0, Math.floor(Number(v) || 0)), onCommit: (v) => biliPatch({ dmUid: v }) })),
                h(ToggleRow, { label: '自动公开评论', note: '默认关；开了会真的在视频下 @ 人', disabled: !biliReady, on: Boolean(biliCfg.autoComment), onChange: (v) => biliPatch({ autoComment: v }) }),
                biliCfg.autoComment ? h('div', { className: 'dc-row' },
                  h(DraftField, { placeholder: '@ 谁（昵称）', 'aria-label': '@ 谁（昵称）', value: biliCfg.mentionName || '', onCommit: (v) => biliPatch({ mentionName: v }) }),
                  h(DraftField, { 'data-narrow': '', style: { width: '90px' }, type: 'number', min: 1, 'aria-label': '每轮评论数',
                    value: String(biliCfg.commentPerRound ?? 1), normalize: (v) => Math.max(1, Number(v) || 1), onCommit: (v) => biliPatch({ commentPerRound: v }) })) : null,
                h(ToggleRow, { label: '回复别人的评论', note: '默认关；只回直接回在你那条下面的人', disabled: !biliReady, on: Boolean(biliCfg.replyToComments), onChange: (v) => biliPatch({ replyToComments: v }) }),
                biliCfg.replyToComments ? h('div', { className: 'dc-row' },
                  h('span', { className: 'dc-note' }, '每轮最多回'),
                  h(DraftField, { 'data-narrow': '', style: { width: '80px' }, type: 'number', min: 1, 'aria-label': '每轮最多回复数',
                    value: String(biliCfg.replyPerRound ?? 1), normalize: (v) => Math.max(1, Number(v) || 1), onCommit: (v) => biliPatch({ replyPerRound: v }) }),
                  h('span', { className: 'dc-note' }, '条（你本人不受限）')) : null,
                h('div', { className: 'dc-row', style: { marginTop: '6px' } },
                  h('label', { className: 'dc-label', style: { margin: 0 }, htmlFor: 'dc-report' }, '日报'),
                  h('select', { id: 'dc-report', className: 'dc-select', 'data-narrow': '', style: { width: '130px' }, disabled: !biliReady, value: biliCfg.reportLevel || 'full', onChange: (e) => biliPatch({ reportLevel: e.target.value }) },
                    h('option', { value: 'full' }, '完整'),
                    h('option', { value: 'brief' }, '薄版'),
                    h('option', { value: 'off' }, '不写')),
                  h('label', { className: 'dc-label', style: { margin: 0, marginLeft: '10px' }, htmlFor: 'dc-fav' }, '收藏夹 ID'),
                  h(DraftField, { id: 'dc-fav', 'data-narrow': '', style: { width: '110px' }, type: 'number', min: 0, disabled: !biliReady,
                    value: String(biliCfg.favFolderId || 0), normalize: (v) => Math.max(0, Math.floor(Number(v) || 0)), onCommit: (v) => biliPatch({ favFolderId: v }) })),
                h(ToggleRow, { label: '无字幕时本地转写', note: '要另装 Whisper 依赖；默认关', disabled: !biliReady, on: Boolean(biliCfg.transcribe), onChange: (v) => biliPatch({ transcribe: v }) }),
                biliCfg.transcribe ? h(Btn, { icon: 'save', disabled: busy.asr, onClick: () => runBusy('asr', () => post(BILI + '/install-asr', {}).then(() => say('开始装转写依赖，日志里看进度', 'ok')).catch((e) => say(errText(e), 'err'))) }, '装转写依赖') : null,
              )),
            h('div', { className: 'dc-list', style: { gap: '16px' } },
            h(VideoCard, { info: videoInfo, busy, onLogin: setVideoLogin, onSniff: setVideoSniff, onInstallYtdlp: installYtdlp, onRefresh: loadVideo, biliLoggedIn: loggedIn }),
            h(Card, { title: '今天', sub: '日志与报告' },
              h('pre', { className: 'dc-pre' }, logLines.length ? logLines.join('\n') : (!bili ? (loading ? '读取中…' : 'B站 值班插件没响应') : '还没有日志')),
              h('div', { className: 'dc-note', style: { marginTop: '10px', wordBreak: 'break-all' } }, (bili && bili.reportPath) || '报告还没生成'),
              h('div', { className: 'dc-row', style: { marginTop: '8px' } },
                h(Btn, { icon: 'refresh', onClick: () => load() }, '刷新'))))) : null,

          tab === 'meme' ? h('div', { className: 'dc-split' },
            h('div', { className: 'dc-list', style: { gap: '16px' } },
            h(Card, { title: '表情包（dsh-meme）', sub: meme ? '已装 v' + (meme.pluginVersion || '?') : (memeStatus === 'missing' ? '还没装上' : memeStatus === 'error' ? '读取失败' : '读取中…') },
              meme ? h('div', null,
                meme.promptEnabled === false ? h('div', { className: 'dc-banner' }, 'AI 斗图已关闭：模型不会主动发图；图库和手动发送工具还在') : null,
                h(ToggleRow, {
                  label: 'AI 主动斗图',
                  note: '关掉后模型不再主动配图/发图；send_meme 工具和图库不受影响',
                  on: meme.promptEnabled !== false,
                  onChange: (v) => memeOp('setPromptEnabled', { enabled: v }),
                  disabled: isMemeBusy,
                }),
                h('div', { className: 'dc-row', style: { margin: '8px 0' } },
                  h(Badge, { tone: qqServiceOk ? 'ok' : 'warn' }, qqServiceOk ? 'QQ 发图通道已接' : 'QQ 发图通道未接'),
                  h(Badge, null, '发送方式：' + (meme.sendMode || 'auto')),
                  h(Badge, null, '图库：' + ((meme.packs || []).filter((p) => p.enabled).length) + ' / ' + ((meme.packs || []).length))),
                (meme.packs || []).length ? h('div', { className: 'dc-list' },
                  (meme.packs || []).map((p) => h('div', { key: p.id, className: 'dc-item', 'data-off': p.enabled ? undefined : '' },
                    h('div', { className: 'dc-item-main' },
                      h('div', { className: 'dc-item-title' }, p.name || p.id),
                      h('div', { className: 'dc-item-sub' }, (p.count || 0) + ' 张' + (p.enabled ? ' · 已启用' : ' · 已关闭'))),
                    h('div', { className: 'dc-switch-ctl' },
                      h('span', { className: 'dc-switch-state', 'data-on': p.enabled ? '' : undefined, 'aria-hidden': true }, p.enabled ? '开' : '关'),
                      h(Switch, { on: Boolean(p.enabled), disabled: isMemeBusy, label: '图库 ' + (p.name || p.id), onChange: (v) => memeOp('setPackEnabled', { packId: p.id, enabled: v }) })))))
                  : h('div', { className: 'dc-empty' }, '还没有图库；在图库管理里上传或导入。'),
                h('div', { className: 'dc-row', style: { marginTop: '12px' } },
                  h(Btn, { icon: 'open', onClick: () => window.open('/memes-panel', '_blank', 'noopener') }, '打开图库管理'),
                  h(Btn, { icon: 'refresh', disabled: memeStatus === 'loading', onClick: loadMeme }, '刷新')),
                h('div', { className: 'dc-note', style: { marginTop: '10px' } }, '图库管理就在下面（添加 / 改描述 / 删除 / 扫描目录）；导入导出和图库市场仍在 /memes-panel。'))
                : memeStatus === 'missing' ? h('div', null,
                  h('div', { className: 'dc-empty' }, 'dsh-meme 还没装；在插件页装上后这里会出现开关。'),
                  h(Btn, { icon: 'open', onClick: () => window.open('/plugins', '_blank', 'noopener') }, '打开插件页'))
                  : memeStatus === 'error' ? h('div', null,
                    h('div', { className: 'dc-banner', 'data-tone': 'err' }, 'dsh-meme 没答上来；稍后点「刷新」再试。'),
                    h(Btn, { icon: 'refresh', onClick: loadMeme }, '刷新'))
                    : h('div', { className: 'dc-empty' }, '读取中…')),
            h(Card, { title: '图库管理', sub: '默认精简展示前 6 张，可按需展开更多；支持添加 / 改描述 / 删除' },
              !memeView ? h('div', { className: 'dc-empty' }, memeStatus === 'missing' ? 'dsh-meme 没装，图库管理用不了。' : '读取图库…')
                : (() => {
                  const packs = memeView.packs || []
                  const activeId = (meme && meme.packId) || memeView.packId || ''
                  const activeName = ((packs.find((p) => p.id === activeId) || {}).name) || activeId
                  const viewingId = memeQs.packId || ''
                  const isActiveView = viewingId === '' || viewingId === activeId
                  const rows = memeView.memes || []
                  const shownRows = rows.slice(0, memeLimit)
                  const remaining = Math.max(0, rows.length - shownRows.length)
                  return h('div', null,
                    h('div', { className: 'dc-meme-upload', style: { marginTop: 0 } },
                      h('div', { className: 'dc-label', style: { marginTop: 0 } }, '批量导入：直接打开文件夹拷图片'),
                      h('div', { className: 'dc-row', style: { flexWrap: 'wrap' } },
                        h(Btn, { icon: 'folder', disabled: isMemeBusy, onClick: () => openMemeFolder('user') }, '打开「我的收藏」文件夹'),
                        h(Btn, { icon: 'folder', disabled: isMemeBusy, onClick: () => openMemeFolder('packs') }, '打开图库根目录'),
                        h(Btn, { icon: 'refresh', kind: 'primary', disabled: isMemeBusy || !isActiveView, onClick: scanMemeGallery }, '扫描当前图库目录'),
                        h(Btn, { icon: 'copy', disabled: !memeFolders, onClick: () => copy((memeFolders && memeFolders.userPack) || '', '文件夹路径') }, '复制路径')),
                      h('div', { className: 'dc-note', style: { marginTop: '6px' } },
                        '把图片拷进去后点「扫描当前图库目录」。自己拷进去的图默认只有文件名，需要补分类和描述 —— 右侧上方「让 AI 分类 / 写描述」有现成提示词，展开可编辑。'),
                      memeFolders ? h('div', { className: 'dc-note', style: { marginTop: '4px', wordBreak: 'break-all' } },
                        '我的收藏：' + memeFolders.userPack + (memeFolders.userPackExists ? '' : '（还没建，点「打开」会自动建）')) : null),
                    isActiveView ? h('div', { className: 'dc-meme-upload' },
                      h('div', { className: 'dc-label', style: { marginTop: 0 } }, '添加表情包（自动存进「我的收藏」，升级不丢）'),
                      h('input', { type: 'file', className: 'dc-input', accept: 'image/png,image/jpeg,image/gif,image/webp', onChange: (e) => { pickMemeFile(e.target.files && e.target.files[0]); e.target.value = '' } }),
                      h('div', { className: 'dc-row', style: { marginTop: '6px', gap: '8px' } },
                        h('input', { className: 'dc-input', value: memeUpload.tag, placeholder: '分类（必填）', onChange: (e) => setMemeUpload((u) => ({ ...u, tag: e.target.value })) }),
                        h('input', { className: 'dc-input', value: memeUpload.caption, placeholder: '描述（模型看这个）', onChange: (e) => setMemeUpload((u) => ({ ...u, caption: e.target.value })) })),
                      h('input', { className: 'dc-input', style: { marginTop: '6px' }, value: memeUpload.keywords, placeholder: '关键词（空格分隔，方便以后搜）', onChange: (e) => setMemeUpload((u) => ({ ...u, keywords: e.target.value })) }),
                      h('div', { className: 'dc-row', style: { marginTop: '8px' } },
                        h(Btn, { icon: 'save', kind: 'primary', disabled: isMemeBusy || !memeUpload.dataBase64 || !memeUpload.tag, onClick: uploadMeme }, memeUpload.dataBase64 ? '上传这张' : '先选一张图'),
                        h('span', { className: 'dc-note' }, memeUpload.fileName || '支持 png / jpg / gif / webp，最大 8MB')),
                      h('div', { className: 'dc-note', style: { marginTop: '6px' } }, '「大肥鱼」这类内置图库会随插件升级重置：要长期收藏请用「我的收藏」；动图 GIF 会保留动画。')) : null,
                    h('div', { style: { marginTop: '14px', paddingTop: '12px', borderTop: '1px solid var(--cy-line)' } },
                      h('div', { className: 'dc-row', style: { gap: '10px', alignItems: 'flex-end', flexWrap: 'wrap' } },
                        h('div', { style: { flex: '1 1 180px' } },
                          h('label', { className: 'dc-label', style: { marginTop: 0 } }, '图库'),
                          h('select', { className: 'dc-select', value: viewingId, onChange: (e) => { const v = e.target.value; setMemeLimit(6); setMemeQs((q) => ({ ...q, packId: v, tag: '', q: '' })); loadMemeView(v ? { packId: v } : {}) } },
                            h('option', { value: '' }, '当前图库' + (activeName ? '（' + activeName + '）' : '')),
                            packs.map((p) => h('option', { key: p.id, value: p.id }, (p.name || p.id) + '（' + (p.count || 0) + ' 张）')))),
                        h('div', { style: { flex: '1 1 150px' } },
                          h('label', { className: 'dc-label', style: { marginTop: 0 } }, '分类'),
                          h('select', { className: 'dc-select', value: memeQs.tag, onChange: (e) => { const v = e.target.value; setMemeLimit(6); setMemeQs((q) => ({ ...q, tag: v })); loadMemeView({ ...(memeQs.packId ? { packId: memeQs.packId } : {}), tag: v, q: memeQs.q }) } },
                            h('option', { value: '' }, '全部分类'),
                            (memeView.tags || []).map((t) => h('option', { key: t, value: t }, t)))),
                        h('div', { style: { flex: '2 1 200px' } },
                          h('label', { className: 'dc-label', style: { marginTop: 0 } }, '搜描述 / 关键词'),
                          h('div', { className: 'dc-row' },
                            h('input', { className: 'dc-input', value: memeQs.q, placeholder: '例：猫 / 无语 / 笑', onChange: (e) => { const v = e.target.value; setMemeQs((q) => ({ ...q, q: v })) } }),
                            h(Btn, { icon: 'search', onClick: () => { setMemeLimit(6); loadMemeView(memeQs) } }, '搜')))),
                      !isActiveView ? h('div', { className: 'dc-banner', style: { marginTop: '10px' } },
                        '正在查看别的图库：可以浏览，但要编辑 / 删除 / 上传，先把它设为当前图库。',
                        h('div', { className: 'dc-row', style: { marginTop: '6px' } },
                          h(Btn, { icon: 'check', kind: 'primary', disabled: isMemeBusy, onClick: () => memeManage('setPack', { packId: viewingId }, {}) }, '设为当前图库'))) : null,
                      shownRows.length ? h('div', null,
                        h('div', { className: 'dc-meme-grid' }, shownRows.map((m) => {
                          const editing = memeEdit && memeEdit.path === m.path
                          return h('div', { key: m.path, className: 'dc-meme-card' },
                            h('img', { className: 'dc-meme-thumb', src: m.url || '', alt: m.caption || '表情包', loading: 'lazy' }),
                            h('div', { className: 'dc-meme-meta' },
                              h('div', { className: 'dc-item-title', title: m.caption || m.path }, m.caption || m.file_name || m.path),
                              h('div', { className: 'dc-item-sub' }, '#' + (m.tag || '未分类') + (m.keywords ? ' · ' + m.keywords : ''))),
                            editing
                              ? h('div', null,
                                h('input', { className: 'dc-input', value: memeEdit.tag, placeholder: '分类（小写字母/数字/-/_）', onChange: (e) => setMemeEdit((x) => ({ ...x, tag: e.target.value })) }),
                                h('input', { className: 'dc-input', style: { marginTop: '4px' }, value: memeEdit.caption, placeholder: '描述（模型看这个）', onChange: (e) => setMemeEdit((x) => ({ ...x, caption: e.target.value })) }),
                                h('input', { className: 'dc-input', style: { marginTop: '4px' }, value: memeEdit.keywords, placeholder: '关键词（空格分隔）', onChange: (e) => setMemeEdit((x) => ({ ...x, keywords: e.target.value })) }),
                                h('div', { className: 'dc-row', style: { marginTop: '4px' } },
                                  h(Btn, { icon: 'save', kind: 'primary', disabled: isMemeBusy, onClick: saveMemeEdit }, '保存'),
                                  h(Btn, { disabled: isMemeBusy, onClick: () => setMemeEdit(null) }, '取消')))
                              : h('div', { className: 'dc-row' },
                                h(Btn, { icon: 'save', disabled: !isActiveView || isMemeBusy, onClick: () => setMemeEdit({ path: m.path, tag: m.tag || '', caption: m.caption || '', keywords: m.keywords || '' }) }, '编辑'),
                                h(Btn, { icon: 'trash', kind: 'danger', disabled: !isActiveView || isMemeBusy, onClick: () => memeManage('delete', { path: m.path }, memeQs) }, '删除')))
                        })),
                        rows.length > 6 ? h('div', { className: 'dc-row', style: { marginTop: '10px', justifyContent: 'space-between' } },
                          h(Badge, null, `当前显示 ${shownRows.length} / ${rows.length} 张`),
                          h('div', { className: 'dc-row', style: { gap: '6px' } },
                            remaining > 0 ? h(Btn, { onClick: () => setMemeLimit((n) => n + 6) }, `展开更多（+${Math.min(6, remaining)} 张）`) : null,
                            remaining > 6 ? h(Btn, { kind: 'ghost', onClick: () => setMemeLimit(rows.length) }, `显示全部（${rows.length} 张）`) : null,
                            memeLimit > 6 ? h(Btn, { kind: 'ghost', onClick: () => setMemeLimit(6) }, '收起到 6 张') : null)) : null)
                        : h('div', { className: 'dc-empty', style: { marginTop: '10px' } }, '这个图库里还没有表情包：在上方上传，或点「扫描当前图库目录」把手动拷进去的图片收进来。'),
                      h('div', { className: 'dc-row', style: { marginTop: '10px', flexWrap: 'wrap' } },
                        h(Btn, { icon: 'refresh', disabled: isMemeBusy, onClick: () => loadMemeView(memeQs) }, '刷新列表'))))
                })())),
            h('div', { className: 'dc-list', style: { gap: '16px' } },
              h(Card, {
                title: '让 AI 分类 / 写描述',
                sub: '导入新图后：一键复制或展开编辑提示词发给 AI',
                actions: h('div', { className: 'dc-row', style: { gap: '6px' } },
                  h(Btn, { icon: 'copy', kind: 'primary', onClick: () => copy(memePromptShown, '提示词') }, '复制'),
                  h(Btn, { onClick: () => setMemePromptOpen((v) => !v) }, memePromptOpen ? '收起 ▴' : '展开 ▾')),
              },
                memeBatch ? h('div', { className: 'dc-banner', style: { marginBottom: '10px' } },
                  '检测到刚导入了 ' + memeBatch.count + ' 张：已把图片路径写进提示词，建议开启 Agent Teams 后发给 AI。') : null,
                !memePromptOpen ? h('div', { className: 'dc-note' }, 'AI 会自动调用 meme_list / meme_update 批量补齐分类、描述与关键词；点右上角「复制」可直接用，或点「展开」查看与自定义提示词。') : null,
                h('div', { className: 'dc-collapse', 'data-open': memePromptOpen ? '' : undefined },
                  h('div', { className: 'dc-collapse-inner' },
                    h('div', { className: 'dc-note', style: { lineHeight: '1.75', marginBottom: '8px' } },
                      'AI 会用 meme_list 看图库、meme_update 改分类 / 描述 / 关键词。提示词可直接修改；改完点「复制提示词」发给 AI 即可。'),
                    h('textarea', {
                      className: 'dc-textarea',
                      style: { minHeight: '180px', fontFamily: 'var(--cy-mono)' },
                      value: memePromptShown,
                      spellCheck: false,
                      'aria-label': 'AI 分类描述提示词',
                      onChange: (e) => setMemePrompt(e.target.value),
                    }),
                    h('div', { className: 'dc-row', style: { marginTop: '8px', flexWrap: 'wrap' } },
                      h(Btn, { icon: 'copy', kind: 'primary', onClick: () => copy(memePromptShown, '提示词') }, '复制提示词'),
                      h(Btn, { icon: 'spark', onClick: () => setMemePrompt(buildMemePrompt({ tags: memeView ? memeView.tags : [], paths: memeBatch ? memeBatch.paths : [] })) }, '重新生成'),
                      memePrompt ? h(Btn, { icon: 'refresh', onClick: () => setMemePrompt('') }, '恢复默认') : null),
                    h('div', { className: 'dc-note', style: { marginTop: '8px' } },
                      '一次导入较多图片时，建议先开启 DSH「多智能体协作 / Agent Teams」分头处理；也可在左侧逐张点「编辑」手填。')))),
              h(Card, { title: '怎么用', sub: '装好之后' },
                h('div', { className: 'dc-note', style: { lineHeight: '1.9' } },
                  '· 聊天里模型会按气氛主动配图（send_meme 工具，不是聊天输入框里的按钮）；', h('br'),
                  '· 这里有 AI 主动斗图的开关，关掉后模型就不再主动发图；', h('br'),
                  '· 图库管理（添加 / 改描述 / 删除 / 扫描目录）在左侧；导入导出 / 图库市场在 /memes-panel；', h('br'),
                  '· QQ 发图需要 companionQq 通道（显示「已接」就说明服务在了）；', h('br'),
                  '· 刚热装表情包后，重启一次 DSH，send_meme 才会切到 QQ 原生图片；', h('br'),
                  '· 重载后先在 QQ 里发一句话，机器人有「最近聊天目标」才能发图。')))) : null,

          tab === 'voice' ? (
            !ttsForm && !ttsError
              ? h(Card, { title: '语音设置', sub: '正在读取当前语音配置…' }, h('div', { className: 'dc-empty' }, '读取中…'))
              : ttsOff
              ? h(Card, {
                  title: '语音设置 · 只发送文字（默认）',
                  sub: '已自动隐藏多余的显卡、本地模型、克隆与试听板块；开启语音后自动展开',
                  actions: h(Badge, { tone: 'ok' }, '只发送文字'),
                },
                h('div', { className: 'dc-banner', 'data-tone': 'info' }, '当前默认「只发送文字」，不占本机显卡/内存，也不会消耗云端额度。这里还有更多选择：DeepSeek 官方云端语音（零配置）、阿里云百炼、本机 5 款 CUDA 开源大模型（样本克隆 / 写提示词），以及接入本地自训 CUDA 语音模型的 MCP 接口。'),
                h('label', { className: 'dc-label', htmlFor: 'dc-tts-provider' }, '切换语音方案'),
                h('select', { id: 'dc-tts-provider', className: 'dc-select', value: ttsForm.provider, onChange: (e) => { setTtsProbe(null); pickTtsProvider(e.target.value) } },
                  h('optgroup', { label: '文字 / 云端语音（省心不占显卡）' }, ttsPresets.filter((p) => p.group !== 'local').map((p) => h('option', { key: p.id, value: p.id }, p.name))),
                  h('optgroup', { label: '本地开源 CUDA 大模型 / 自训 MCP' }, ttsPresets.filter((p) => p.group === 'local').map((p) => {
                    const suit = localHub && localHub.engines && localHub.engines[p.id] && localHub.engines[p.id].suitability
                    return h('option', { key: p.id, value: p.id }, p.name + (suit ? ` [${suit.badge}]` : ''))
                  }))),
                h('div', { className: 'dc-row', style: { marginTop: '14px', flexWrap: 'wrap' } },
                  h(Btn, { icon: 'spark', kind: 'primary', onClick: () => pickTtsProvider('deepseek') }, '试试 DeepSeek 云端语音'),
                  h(Btn, { icon: 'play', onClick: () => pickTtsProvider('qwen3-local') }, '配置本地 CUDA 开源模型'),
                  h(Btn, { icon: 'link', onClick: () => pickTtsProvider('mcp-local') }, '接入本地 CUDA 语音 MCP'),
                  tts && (tts.provider !== 'off' || tts.customModelId) ? h(Btn, { icon: 'save', disabled: busy.tts, onClick: () => saveTts({ provider: 'off', customModelId: '', localVoiceMode: 'clone' }) }, busy.tts ? '保存中…' : '保存「只发送文字」') : null))
              : h('div', { className: 'dc-list', style: { gap: '16px' } },
                ttsLocal ? h(HardwareCudaCard, {
                  hardware: localHub && localHub.hardware,
                  busy,
                  onRefresh: refreshHardware,
                  onApplyBest: applyBestVoice,
                  onCopy: copy,
                }) : null,
                h('div', { className: 'dc-split' },
                  h('div', { className: 'dc-list', style: { gap: '16px' } },
                    h(Card, {
                      title: '文字转语音设置',
                      sub: !tts ? (ttsError ? '读取失败' : '读取中…') : (tts.enabled && tts.provider === (ttsForm && ttsForm.provider) ? (tts.local ? '本地通道：' + ((ttsPresets.find((p) => p.id === tts.provider) || {}).name || tts.provider) : (tts.sharedKey ? '共用 DSH DeepSeek Key' : '已配置 ' + (tts.keyHint || ''))) : '改完参数后点「保存设置」或直接点右侧「保存并试听」'),
                    },
                      ttsError && !tts ? h('div', { className: 'dc-banner', 'data-tone': 'err' }, '读不到语音设置：' + ttsError) : null,
                      ttsForm && ttsForm.provider === 'deepseek' && tts && !tts.deepseekKeyReady
                        ? h('div', { className: 'dc-banner' }, '还没读到 DeepSeek Key：先到 DSH「设置 → 模型」里填写 DeepSeek API Key，这里会自动共用。') : null,
                      ttsForm ? (() => {
                        const isDualLocal = LOCAL_DUAL_MODE_IDS.includes(ttsForm.provider)
                        const supportsPrompt = PROMPT_CAPABLE_LOCAL_IDS.includes(ttsForm.provider)
                        const localMode = (supportsPrompt && ttsForm.localVoiceMode === 'prompt') ? 'prompt' : 'clone'
                        const activeClone = String(ttsForm.voice || '').startsWith('clone:')
                          ? ((voiceList && voiceList.voices) || []).find((v) => 'clone:' + v.id === ttsForm.voice)
                          : null
                        return h('div', null,
                          h('label', { className: 'dc-label', style: { marginTop: 0 }, htmlFor: 'dc-tts-provider' }, '语音方案'),
                          h('select', { id: 'dc-tts-provider', className: 'dc-select', value: ttsForm.provider, onChange: (e) => { setTtsProbe(null); setMcpProbe(null); pickTtsProvider(e.target.value) } },
                            h('optgroup', { label: '文字 / 云端语音（省心不占显卡）' }, ttsPresets.filter((p) => p.group !== 'local').map((p) => h('option', { key: p.id, value: p.id }, p.name))),
                            h('optgroup', { label: '本地开源 CUDA 大模型 / 自训 MCP' }, ttsPresets.filter((p) => p.group === 'local').map((p) => {
                              const suit = localHub && localHub.engines && localHub.engines[p.id] && localHub.engines[p.id].suitability
                              return h('option', { key: p.id, value: p.id }, p.name + (suit ? ` [${suit.badge}]` : ''))
                            }))),
                          ttsPreset && ttsPreset.note ? h('div', { className: 'dc-note', style: { marginTop: '6px' } }, ttsPreset.note) : null,
                          ttsForm.customModelId ? h('div', { className: 'dc-banner', 'data-tone': 'info', style: { marginTop: '8px', marginBottom: 0, alignItems: 'center', justifyContent: 'space-between' } },
                            h('span', null, '当前选用自定义模型：' + (((customModels.find((m) => m.id === ttsForm.customModelId) || {}).name) || ttsForm.customModelId)),
                            h(Btn, { kind: 'ghost', disabled: busy.tts, onClick: deselectCustomModel }, '取消选用')) : null,

                          // 本地开源大模型 & MCP：支持纯提示词的引擎展示双模式；其余引擎（GPT-SoVITS / CosyVoice / Fish-Speech）固定走样本克隆
                          isDualLocal ? h('div', { style: { marginTop: '12px' } },
                            h('label', { className: 'dc-label', style: { marginTop: 0 } }, supportsPrompt ? '声音生成方式（本地模型仅保留样本克隆与写提示词）' : '声音生成方式（当前引擎需使用样本克隆）'),
                            supportsPrompt ? h('div', { className: 'dc-seg' },
                              h('button', { type: 'button', className: 'dc-seg-btn', 'data-active': localMode === 'clone' ? '' : undefined, onClick: () => switchLocalVoiceMode('clone') }, '样本克隆（推荐）'),
                              h('button', { type: 'button', className: 'dc-seg-btn', 'data-active': localMode === 'prompt' ? '' : undefined, onClick: () => switchLocalVoiceMode('prompt') }, '写提示词合成')) : null,
                            localMode === 'clone'
                              ? h('div', { style: { marginTop: '10px' } },
                                h('div', { className: 'dc-row', style: { marginBottom: '6px' } },
                                  activeClone
                                    ? h(Badge, { tone: 'ok' }, '当前克隆样本：' + activeClone.name)
                                    : h(Badge, { tone: 'warn' }, ttsForm.refAudio ? '已指定本地参考音频' : '请在下方「角色声音」上传 3–30 秒样本并点「用这个声音」')),
                                h('div', { className: 'dc-row', style: { gap: '10px', alignItems: 'flex-start' } },
                                  h('div', { style: { flex: '1 1 190px' } },
                                    h('label', { className: 'dc-label', htmlFor: 'dc-tts-ref' }, '参考音频路径（可选手动填）'),
                                    h('input', { id: 'dc-tts-ref', className: 'dc-input', value: ttsForm.refAudio || '', placeholder: '下方上传会自动填；或手填绝对路径', onChange: (e) => editTts('refAudio', e.target.value) })),
                                  h('div', { style: { flex: '1 1 190px' } },
                                    h('label', { className: 'dc-label', htmlFor: 'dc-tts-reftext' }, '参考音频原文（推荐填）'),
                                    h('input', { id: 'dc-tts-reftext', className: 'dc-input', value: ttsForm.refText || '', placeholder: '音频里说的原话', onChange: (e) => editTts('refText', e.target.value) }))))
                              : h('div', { style: { marginTop: '10px' } },
                                h('div', { className: 'dc-banner', role: 'alert' }, PROMPT_INCONSISTENT_WARNING),
                                h('label', { className: 'dc-label', style: { marginTop: '4px' }, htmlFor: 'dc-tts-inst' }, '声音风格提示词'),
                                h('textarea', { id: 'dc-tts-inst', className: 'dc-textarea', style: { minHeight: '72px' }, value: ttsForm.instructions || '', placeholder: '例：清脆温柔的年轻女声，语速偏轻快，带一点笑意', onChange: (e) => editTts('instructions', e.target.value) }))) : null,

                          // 本地 CUDA 自训语音 MCP 客户端配置
                          ttsForm.provider === 'mcp-local' ? h('div', { style: { marginTop: '12px', paddingTop: '10px', borderTop: '1px solid var(--cy-line)' } },
                            h('label', { className: 'dc-label', style: { marginTop: 0 } }, '接入你的本地 CUDA 语音 MCP 服务'),
                            h('div', { className: 'dc-seg', style: { marginBottom: '10px' } },
                              h('button', { type: 'button', className: 'dc-seg-btn', 'data-active': (ttsForm.mcpTransport || 'http') === 'http' ? '' : undefined, onClick: () => editTts('mcpTransport', 'http') }, 'HTTP JSON-RPC'),
                              h('button', { type: 'button', className: 'dc-seg-btn', 'data-active': ttsForm.mcpTransport === 'stdio' ? '' : undefined, onClick: () => editTts('mcpTransport', 'stdio') }, '本地命令（stdio）')),
                            (ttsForm.mcpTransport || 'http') === 'http'
                              ? h('div', null,
                                h('label', { className: 'dc-label', style: { marginTop: 0 }, htmlFor: 'dc-mcp-url' }, 'MCP HTTP 地址'),
                                h('input', { id: 'dc-mcp-url', className: 'dc-input', value: ttsForm.mcpUrl || '', placeholder: '例：http://127.0.0.1:8765/mcp', onChange: (e) => editTts('mcpUrl', e.target.value) }),
                                h('label', { className: 'dc-label', htmlFor: 'dc-mcp-key' }, 'Bearer Token / API Key（可选，只存本机不回显）'),
                                h('input', { id: 'dc-mcp-key', className: 'dc-input', type: 'password', value: ttsKey, placeholder: tts && tts.hasKey ? '已保存 ' + tts.keyHint + '（留空使用已保存）' : '若 MCP 服务需要 Bearer 鉴权可填在这里', onChange: (e) => setTtsKey(e.target.value), autoComplete: 'off' }))
                              : h('div', null,
                                h('div', { className: 'dc-row', style: { gap: '10px' } },
                                  h('div', { style: { flex: '1 1 130px' } },
                                    h('label', { className: 'dc-label', style: { marginTop: 0 }, htmlFor: 'dc-mcp-cmd' }, '启动命令'),
                                    h('input', { id: 'dc-mcp-cmd', className: 'dc-input', value: ttsForm.mcpCommand || '', placeholder: 'python 或 node', onChange: (e) => editTts('mcpCommand', e.target.value) })),
                                  h('div', { style: { flex: '2 1 200px' } },
                                    h('label', { className: 'dc-label', style: { marginTop: 0 }, htmlFor: 'dc-mcp-args' }, '参数（空格分隔）'),
                                    h('input', { id: 'dc-mcp-args', className: 'dc-input', value: ttsForm.mcpArgs || '', placeholder: '/path/to/my_cuda_tts_mcp.py', onChange: (e) => editTts('mcpArgs', e.target.value) }))),
                                h('label', { className: 'dc-label', htmlFor: 'dc-mcp-cwd' }, '工作目录（可选）'),
                                h('input', { id: 'dc-mcp-cwd', className: 'dc-input', value: ttsForm.mcpCwd || '', placeholder: '留空使用默认工作目录', onChange: (e) => editTts('mcpCwd', e.target.value) })),
                            h('div', { className: 'dc-row', style: { marginTop: '10px', gap: '8px', alignItems: 'flex-end' } },
                              h('div', { style: { flex: '1 1 180px' } },
                                h('label', { className: 'dc-label', style: { marginTop: 0 }, htmlFor: 'dc-mcp-tool' }, '合成工具名（留空自动匹配）'),
                                mcpProbe && Array.isArray(mcpProbe.tools) && mcpProbe.tools.length
                                  ? h('select', { id: 'dc-mcp-tool', className: 'dc-select', value: ttsForm.mcpTool || '', onChange: (e) => editTts('mcpTool', e.target.value) },
                                      h('option', { value: '' }, '（自动识别 tts/synthesize 工具）'),
                                      mcpProbe.tools.map((t) => h('option', { key: t.name, value: t.name }, t.name + (t.description ? ' — ' + t.description.slice(0, 28) : ''))))
                                  : h('input', { id: 'dc-mcp-tool', className: 'dc-input', value: ttsForm.mcpTool || '', placeholder: '例：tts_synthesize', onChange: (e) => editTts('mcpTool', e.target.value) })),
                              h(Btn, { icon: 'search', disabled: busy['mcp-probe'], onClick: probeMcpTools }, busy['mcp-probe'] ? '探测中…' : '探测 MCP 工具')),
                            mcpProbe ? h('div', { className: 'dc-banner', 'data-tone': mcpProbe.ok ? 'ok' : 'err', style: { marginTop: '8px', marginBottom: 0 } },
                              mcpProbe.ok ? `已连接 MCP 服务，发现 ${(mcpProbe.tools || []).length} 个工具：${(mcpProbe.tools || []).map((t) => t.name).join('、') || '无'}` : ('连接失败：' + String(mcpProbe.error || '请检查地址或命令'))) : null) : null,

                          // 云端 API Key / Base URL / Workspace
                          !ttsLocal && ttsForm.provider !== 'deepseek' ? h('div', null,
                            h('label', { className: 'dc-label', htmlFor: 'dc-tts-key' }, 'API Key（只存本机，不回显）'),
                            h('div', { className: 'dc-row' },
                              h('input', { id: 'dc-tts-key', className: 'dc-input', type: 'password', value: ttsKey, placeholder: tts && tts.hasKey ? '已保存 ' + tts.keyHint + '（留空不改）' : 'sk-…', onChange: (e) => setTtsKey(e.target.value), autoComplete: 'off' }),
                              h(Btn, { icon: 'save', disabled: busy.tts, onClick: () => saveTts({}) }, '保存'))) : null,
                          !['qwen3-local', 'mcp-local'].includes(ttsForm.provider) ? h('div', null,
                            h('label', { className: 'dc-label', htmlFor: 'dc-tts-base' }, ttsForm.provider === 'custom-http' ? '接口完整地址' : (ttsLocal ? '服务地址（本机托管启动后自动填；连局域网可改 IP）' : 'Base URL')),
                            h('div', { className: 'dc-row' },
                              h('input', { id: 'dc-tts-base', className: 'dc-input', value: ttsForm.baseUrl || '', placeholder: (ttsPreset && ttsPreset.baseUrl) || 'http://127.0.0.1:8000/v1', onChange: (e) => { setTtsProbe(null); editTts('baseUrl', e.target.value) } }),
                              ttsLocal ? h(Btn, { icon: 'link', disabled: busy['tts-test'], onClick: testTts }, busy['tts-test'] ? '连接中…' : '测试连接') : null)) : null,
                          ttsProbe ? h('div', { className: 'dc-banner', 'data-tone': ttsProbe.ok ? 'ok' : 'err', style: { marginTop: '8px', marginBottom: 0 }, role: 'status' },
                            (ttsProbe.ok ? '能连上：' : '连不上：') + String(ttsProbe.detail || '') + (ttsProbe.voices && ttsProbe.voices.length ? '；可用声音：' + ttsProbe.voices.slice(0, 10).join('、') : '')) : null,
                          !ttsLocal && String(ttsForm.provider || '').startsWith('dashscope') ? h('div', null,
                            h('label', { className: 'dc-label', htmlFor: 'dc-tts-ws' }, 'Workspace ID（可选）'),
                            h('input', { id: 'dc-tts-ws', className: 'dc-input', value: ttsForm.workspace || '', placeholder: '百炼业务空间 ID，留空走默认', onChange: (e) => editTts('workspace', e.target.value) })) : null,

                          // 模型 & 云端/自定义 HTTP 音色（本地开源双模式引擎不再展示冗余内置说话人列表）
                          !isDualLocal ? h('div', { className: 'dc-row', style: { gap: '10px', alignItems: 'flex-start' } },
                            ['custom-http', 'deepseek'].includes(ttsForm.provider) ? null : h('div', { style: { flex: '1 1 160px' } },
                              h('label', { className: 'dc-label', htmlFor: 'dc-tts-model' }, '模型'),
                              h('input', { id: 'dc-tts-model', className: 'dc-input', value: ttsForm.model || '', placeholder: '模型名', onChange: (e) => editTts('model', e.target.value) })),
                            h('div', { style: { flex: '1 1 160px' } },
                              h('label', { className: 'dc-label', htmlFor: 'dc-tts-voice' }, '声音 / 音色'),
                              h('input', { id: 'dc-tts-voice', className: 'dc-input', list: ttsForm.provider === 'deepseek' ? 'dc-deepseek-voices' : undefined, value: ttsForm.voice || '', placeholder: ttsForm.provider === 'deepseek' ? 'stella（女声）或 tide（男声）' : '', onChange: (e) => editTts('voice', e.target.value) }))) : null,
                          h('datalist', { id: 'dc-deepseek-voices' }, ['stella', 'tide'].map((x) => h('option', { key: x, value: x }))),
                          ENGLISH_SAMBERT.test(String(ttsForm.model || '').trim())
                            ? h('div', { className: 'dc-banner', style: { marginTop: '8px' } }, '「' + String(ttsForm.model).trim() + '」是英文音色，读中文几乎没声音，请改用 sambert-zhida-v1 等中文音色。') : null,

                          ttsForm.provider === 'custom-http' ? h('div', null,
                            h('label', { className: 'dc-label', htmlFor: 'dc-tts-body' }, 'JSON 请求模板（占位：{{text}} {{voice}} {{lang}} {{instructions}} {{ref_audio}} {{ref_text}}）'),
                            h('textarea', { id: 'dc-tts-body', className: 'dc-textarea', style: { minHeight: '84px', fontFamily: 'var(--cy-mono)' }, value: ttsForm.customBody || '', placeholder: '{"text": "{{text}}", "speaker": "{{voice}}", "lang": "{{lang}}"}', onChange: (e) => editTts('customBody', e.target.value) }),
                            h('div', { className: 'dc-row', style: { marginTop: '6px' } },
                              h('label', { className: 'dc-note', htmlFor: 'dc-tts-field' }, 'JSON 音频字段'),
                              h('input', { id: 'dc-tts-field', className: 'dc-input', 'data-narrow': '', style: { width: '160px' }, value: ttsForm.customAudioField || '', placeholder: 'audio 或 data.audio', onChange: (e) => editTts('customAudioField', e.target.value) }))) : null,

                          ttsForm.provider !== 'deepseek' ? h('div', { className: 'dc-row', style: { marginTop: '8px', gap: '10px', flexWrap: 'wrap' } },
                            h('div', { style: { flex: '1 1 130px' } },
                              h('label', { className: 'dc-label', style: { marginTop: 0 }, htmlFor: 'dc-tts-lang' }, '语言'),
                              h('select', { id: 'dc-tts-lang', className: 'dc-select', value: ttsForm.language || 'Auto', onChange: (e) => editTts('language', e.target.value) },
                                ['Auto', 'Chinese', 'English', 'Japanese', 'Korean', 'Cantonese', 'French', 'German', 'Spanish'].map((x) => h('option', { key: x, value: x }, x)))),
                            ttsLocal ? h('div', { style: { flex: '0 1 100px' } },
                              h('label', { className: 'dc-label', style: { marginTop: 0 }, htmlFor: 'dc-tts-timeout' }, '超时（秒）'),
                              h('input', { id: 'dc-tts-timeout', className: 'dc-input', type: 'number', min: 10, max: 900, value: String(ttsForm.timeoutSec || 180), onChange: (e) => editTts('timeoutSec', e.target.value) })) : null,
                            ttsLocal && ttsForm.provider !== 'cosyvoice' && ttsForm.provider !== 'fish-speech' ? h('div', { style: { flex: '0 1 88px' } },
                              h('label', { className: 'dc-label', style: { marginTop: 0 }, htmlFor: 'dc-tts-speed' }, '语速'),
                              h('input', { id: 'dc-tts-speed', className: 'dc-input', type: 'number', step: '0.1', min: 0.5, max: 2, value: String(ttsForm.speed || 1), onChange: (e) => editTts('speed', e.target.value) })) : null,
                            ['cosyvoice', 'custom-http'].includes(ttsForm.provider) ? h('div', { style: { flex: '0 1 120px' } },
                              h('label', { className: 'dc-label', style: { marginTop: 0 }, htmlFor: 'dc-tts-rate' }, 'PCM 采样率'),
                              h('select', { id: 'dc-tts-rate', className: 'dc-select', value: String(ttsForm.sampleRate || 0), onChange: (e) => editTts('sampleRate', Number(e.target.value)) },
                                [[0, '自动'], [16000, '16000'], [22050, '22050'], [24000, '24000'], [44100, '44100']].map(([v, l]) => h('option', { key: v, value: String(v) }, l)))) : null) : null,

                          h('div', { className: 'dc-row', style: { marginTop: '14px' } },
                            h(Btn, { icon: 'save', kind: 'primary', disabled: busy.tts, onClick: () => saveTts({}) }, busy.tts ? '保存中…' : '保存设置'),
                            h(Btn, { icon: 'refresh', onClick: () => { loadTts(); loadLocalHub(false); loadMcpInfo() } }, '刷新'),
                            h(Btn, { kind: 'ghost', onClick: () => quickPickVoice('off') }, '切回只发文字')))
                      })() : (ttsError ? null : h('div', { className: 'dc-empty' }, '读取语音设置中…'))),

                    ttsForm && MANAGED_LOCAL_IDS.includes(ttsForm.provider) ? h(LocalEngineManagerCard, {
                      engineId: ttsForm.provider,
                      engineState: localHub && localHub.engines ? localHub.engines[ttsForm.provider] : null,
                      engCfg: (ttsForm.localEngines && ttsForm.localEngines[ttsForm.provider]) || {},
                      form: ttsForm,
                      editEng: editLocalEngine,
                      editRoot: editTts,
                      busy,
                      onInstall: engineInstall,
                      onCancel: engineCancel,
                      onStart: engineStart,
                      onStop: engineStop,
                      logOpen: localLogOpen,
                      setLogOpen: setLocalLogOpen,
                    }) : null,

                    ttsForm && CLONE_LOCAL_IDS.includes(ttsForm.provider) && (!PROMPT_CAPABLE_LOCAL_IDS.includes(ttsForm.provider) || (ttsForm.localVoiceMode || 'clone') === 'clone') ? h(VoiceCloneCard, {
                      list: voiceList && voiceList.voices,
                      current: voiceList && voiceList.current,
                      busy,
                      onCreate: createVoice,
                      onUse: useVoice,
                      onDelete: deleteVoice,
                      provider: ttsForm.provider,
                    }) : null,

                    ttsLocal ? h(LocalMcpHubCard, {
                      mcpInfo,
                      customModels,
                      activeCustomId: (ttsForm && ttsForm.customModelId) || '',
                      busy,
                      onCopy: copy,
                      onRefresh: loadMcpInfo,
                      onRegisterModel: registerCustomModel,
                      onDeleteModel: deleteCustomModel,
                      onSelectModel: selectCustomModel,
                      onDeselectModel: deselectCustomModel,
                    }) : null),

                  h(Card, { title: '试听与测试', sub: '改完参数直接点「保存并试听」；QQ 语音失败时会自动退回发文字' },
                    h('textarea', { className: 'dc-textarea', style: { minHeight: '126px' }, value: voiceText, 'aria-label': '要朗读的文字', placeholder: '留空会用默认测试句；也可以自己写一段（Qwen-TTS ≤600字 / DeepSeek ≤1万字 / 本地 ≤2000字）', onChange: (e) => setVoiceText(e.target.value) }),
                    h('div', { className: 'dc-note', style: { marginTop: '4px', textAlign: 'right' } }, String(voiceText.trim().length) + ' 字'),
                    h('div', { className: 'dc-row', style: { marginTop: '8px', flexWrap: 'wrap' } },
                      playing
                        ? h(Btn, { icon: 'check', kind: 'primary', onClick: stopSpeaking }, '停止播放')
                        : h(Btn, { icon: 'play', kind: 'primary', disabled: Boolean(voiceBusy) || busy.tts, onClick: () => speak(true) }, voiceBusy === '1' ? '生成中…' : '保存并试听'),
                      h(Btn, { icon: 'link', disabled: Boolean(voiceBusy) || !ttsReady, onClick: speakToQq }, voiceBusy === 'qq' ? '发送中…' : '发到 QQ 测试'),
                      h(Btn, { icon: 'refresh', disabled: voiceText === '', onClick: () => setVoiceText('') }, '清空')),
                    voiceNote ? h('div', { className: 'dc-note', style: { marginTop: '8px' }, role: 'status' }, voiceNote) : null,
                    h('div', { className: 'dc-note', style: { marginTop: '12px' } },
                      '· 云端语音（DeepSeek / 百炼）零显卡占用；本地 5 款开源模型仅保留「样本克隆」和「写提示词」双模式。', h('br'),
                      '· QQ 回复在语音就绪时自动转原生 SILK 发出；未开服务或失败时自动回退文字，不会丢消息。'))))) : null,

          tab === 'doctor' ? h('div', { className: 'dc-env' },
            // 常驻新手快速上手卡片（完成后固定在「环境」页，支持随时重开 4 步向导）
            h(Card, {
              title: '新手快速上手进度',
              sub: envOk && channelOk ? '必配项已完成；人格与语音均为可选，随时可在这里回看或重开完整引导' : '建议先完成必配的 ① 核心依赖 与 ② 接通频道（绑定 QQ 或 绑定 B站）',
              actions: h(Btn, { icon: 'spark', kind: 'primary', onClick: () => { setWizardStep(0); setShowWizard(true) } }, '打开完整引导页'),
            },
              h('div', { className: 'dc-guide' },
                h('div', { className: 'dc-guide-step', 'data-done': envOk ? '' : undefined },
                  h('div', { className: 'dc-spread' }, h('div', { className: 'dc-item-title' }, '① 安装核心依赖'), h(Badge, { tone: envOk ? 'ok' : 'warn' }, envOk ? '已完成' : '必配')),
                  h('div', { className: 'dc-note', style: { flex: 1 } }, envOk ? 'Python、ffmpeg、yt-dlp 等核心依赖已就绪' : '点击下方「一键安装全部」自动补齐'),
                  h(Btn, { kind: envOk ? undefined : 'primary', disabled: busy['setup-all'] || setupRunning, onClick: runAllSetup }, setupRunning ? '安装中…' : (envOk ? '重新检查' : '一键安装'))),
                h('div', { className: 'dc-guide-step', 'data-done': channelOk ? '' : undefined },
                  h('div', { className: 'dc-spread' }, h('div', { className: 'dc-item-title' }, '② 接通频道'), h(Badge, { tone: channelOk ? 'ok' : 'warn' }, channelOk ? '已完成' : '必配')),
                  h('div', { className: 'dc-note', style: { flex: 1 } }, (qqReady ? 'QQ 已连接' : 'QQ 未绑') + ' · ' + (loggedIn ? 'B站 已登录' : 'B站 未登')),
                  h('div', { className: 'dc-row', style: { gap: '6px' } },
                    h(Btn, { kind: qqReady ? undefined : 'primary', onClick: () => setTab('chat') }, '绑定 QQ'),
                    h(Btn, { kind: loggedIn ? undefined : 'primary', onClick: () => setTab('bili') }, '绑定 B站'))),
                h('div', { className: 'dc-guide-step', 'data-done': personaOk ? '' : undefined },
                  h('div', { className: 'dc-spread' }, h('div', { className: 'dc-item-title' }, '③ 角色人格'), h(Badge, { tone: personaOk ? 'ok' : 'neutral' }, personaOk ? '已写' : '可选')),
                  h('div', { className: 'dc-note', style: { flex: 1 } }, personaOk ? `已写 ${String(draft || '').trim().length} 字；可随时微调` : '可去 aigengtu.com 查找角色提示词'),
                  h('div', { className: 'dc-row', style: { gap: '6px' } },
                    h(Btn, { onClick: () => setTab('persona') }, personaOk ? '修改人格' : '去写人格'),
                    h(Btn, { icon: 'open', kind: 'ghost', onClick: () => window.open(AIGENGTU_URL, '_blank', 'noopener') }, 'aigengtu.com'))),
                h('div', { className: 'dc-guide-step', 'data-done': '' },
                  h('div', { className: 'dc-spread' }, h('div', { className: 'dc-item-title' }, '④ 语音设置'), h(Badge, { tone: voiceOk ? 'ok' : 'neutral' }, voiceOk ? '已开启' : '可选')),
                  h('div', { className: 'dc-note', style: { flex: 1 } }, voiceOk ? `当前方案：${tts && tts.provider}` : '默认只发送文字，也可选云端/本地 CUDA 模型或 MCP'),
                  h(Btn, { onClick: () => setTab('voice') }, '前往语音设置')))),

            // 一键安装：整行；步骤横向铺开，一点就展开那一步的日志
            h(Card, {
              title: '一键安装核心依赖',
              sub: setupState && setupState.running
                ? '正在安装：' + ((setupState.steps || []).find((x) => x.state === 'running') || {}).label
                : (setupPlan && setupPlan.length > 0 && setupPlan.filter((x) => x.required).every((x) => x.ok) ? '核心依赖全部就绪' : '按顺序自动测速择优安装；已就绪的会自动跳过'),
              actions: h('div', { className: 'dc-row' },
                h(Btn, { icon: 'save', kind: 'primary', disabled: busy['setup-all'] || (setupState && setupState.running), onClick: runAllSetup }, setupState && setupState.running ? '安装中…' : '一键安装全部'),
                h(Btn, { icon: 'refresh', onClick: loadSetup }, '刷新')),
            },
              h('div', { className: 'dc-stepgrid' },
                resolveSetupRows(setupPlan, setupState).map((row, idx) => {
                  const state = row.state || 'pending'
                  const tone = state === 'ok' ? 'ok' : state === 'failed' ? 'warn' : 'neutral'
                  const text = setupStepBadgeText(row, '未装')
                  return h('div', {
                    key: row.id, className: 'dc-stepcard', 'data-state': state, role: 'button', tabIndex: 0,
                    'aria-label': row.label + '：' + text,
                    onClick: () => setSetupLogId(setupLogId === row.id ? '' : row.id),
                    onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSetupLogId(setupLogId === row.id ? '' : row.id) } },
                  },
                    h('div', { className: 'dc-step-name' }, (idx + 1) + '. ' + String(row.label || '').replace(/（.*?）/g, '')),
                    h('div', { className: 'dc-step-meta' },
                      h(Badge, { tone }, text),
                      row.ms ? h('span', null, Math.round(row.ms / 1000) + 's') : null,
                      row.detail ? h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, row.detail) : null))
                })),
              (() => {
                const row = (setupState && Array.isArray(setupState.steps) ? setupState.steps : []).find((x) => x.id === setupLogId)
                if (!row) return null
                return h('div', null,
                  h('div', { className: 'dc-row', style: { marginTop: '10px' } },
                    h('div', { className: 'dc-item-title' }, '日志：' + row.label),
                    h('div', { style: { flex: 1 } }),
                    h(Btn, { icon: 'refresh', onClick: () => setSetupLogId('') }, '收起')),
                  h('pre', { className: 'dc-pre', style: { maxHeight: '220px', marginTop: '6px' } }, row.log || row.hint || row.detail || '（这一步还没有输出）'))
              })()),

            // 去重合并后的单张「运行环境与内置引擎」卡片（剔除已在一键安装卡片展示的重复项）
            h(Card, {
              title: '运行环境与内置引擎',
              sub: '系统/硬件核心状态 + 五大内置引擎与 QQ 网关（已合并去重）',
              actions: h(Btn, { icon: 'refresh', disabled: busy['doctor-check'] || busy['doctor-install'] || busy['doctor-patch'], onClick: checkDoctor }, busy['doctor-check'] ? '体检中…' : '重新体检'),
            },
              qqbotV056.active && qqbotV056.allReady
                ? h(QqbotV056Banner, { qqbotPatch, configSummary: qqbotConfigSummary, placement: 'doctor', compact: true })
                : null,
              h('div', { className: 'dc-checks' },
                [
                  ...(doctor && Array.isArray(doctor.checks)
                    ? doctor.checks.filter((c) => c && !HIDDEN_DOCTOR_IDS.has(c.id) && !(qqbotV056.active && qqbotV056.allReady && c.id === 'qqbot-v056-settings'))
                    : []),
                  engineRow('agent-md', 'dsh-agent-md · 项目人格 / QQ 绑定', Boolean(agent), '已加载', ''),
                  engineRow('bili-scroll', 'dsh-bili-scroll · B站 值班', Boolean(bili), '已加载', ''),
                  engineRow('world', 'dsh-world · QQ 专属记忆', Boolean(world), '已加载', ''),
                  engineRow('meme', 'dsh-meme · 表情包', Boolean(meme), meme ? 'v' + (meme.pluginVersion || '?') : '已随插件内置', ''),
                  { id: 'storyboard', label: 'dsh-video-storyboard · 视频分镜', ok: Boolean(videoInfo && videoInfo.storyboard && videoInfo.storyboard.installed), detail: videoInfo && videoInfo.storyboard && videoInfo.storyboard.installed ? (videoInfo.storyboard.bundled ? '已内置 v' + videoInfo.storyboard.version : '已单独安装 v' + videoInfo.storyboard.version) : '等待检测', command: '' },
                  { id: 'qq', label: 'QQ 网关（companionQq）', ok: qqServiceOk, detail: mem && mem.qqService ? (mem.qqService.available ? '服务已提供' : '未提供服务') : '未检测到', command: 'dsh plugin --profile web add @tencent-connect/dsh-qqbot@latest' },
                  { id: 'qq-patch', label: 'QQ 网关联动补丁', ok: Boolean(mem && mem.qqbotPatch && mem.qqbotPatch.patched), detail: mem && mem.qqbotPatch ? (mem.qqbotPatch.patched ? '已打（' + (mem.qqbotPatch.version || '') + '）' : (mem.qqbotPatch.found ? (mem.qqbotPatch.error || '未打') : '未装 QQ 网关')) : '等待检测', command: '' },
                ].map((c) => h('div', { key: c.id, className: 'dc-item' },
                  h('span', { className: 'dc-state-dot', 'data-ok': c.ok ? '' : undefined, role: 'img', 'aria-label': c.ok ? '正常' : '有问题' }),
                  h('div', { className: 'dc-item-main' },
                    h('div', { className: 'dc-item-title' }, c.label),
                    h('div', { className: 'dc-item-sub' }, c.detail + (c.hint ? ' · ' + c.hint : '')),
                    !c.ok && c.command ? h('div', { className: 'dc-row', style: { marginTop: '4px', gap: '6px' } },
                      h('code', { className: 'dc-code', style: { marginTop: 0, flex: 1 } }, c.command),
                      h(Btn, { icon: 'copy', kind: 'ghost', onClick: () => copy(c.command, '命令') }, '复制')) : null)))),
              h('div', { className: 'dc-row', style: { marginTop: '12px', flexWrap: 'wrap' } },
                doctor && (doctor.checks || []).some((c) => c.id === 'python' && !c.ok)
                  ? h(Btn, { icon: 'save', kind: 'primary', disabled: busy['doctor-install'] || busy['doctor-check'], onClick: installDashscope }, busy['doctor-install'] ? '安装中…' : '补装 dashscope') : null,
                h(Btn, { icon: 'link', disabled: busy['doctor-patch'] || busy['doctor-check'], onClick: patchQqbot }, busy['doctor-patch'] ? '打补丁中…' : '打 QQ 网关补丁'),
                h(Btn, { icon: 'refresh', disabled: busy['engines-repair'] || busy['doctor-check'], onClick: repairEngines }, busy['engines-repair'] ? '修复中…' : '一键修复内置引擎'),
                h(Btn, { icon: 'save', disabled: busy['bili-setup'] || busy['doctor-check'], onClick: setupBili }, busy['bili-setup'] ? '配置中…' : '重配 B站 Python 环境')))) : null,

          tab === 'appearance' ? h(AppearanceView, {
            theme: uiTheme,
            dirty: themeDirty,
            busy,
            onPatch: patchTheme,
            onPickPreset: pickThemePreset,
            onSave: () => saveUi({ theme: uiTheme }),
            onResetPreset: resetThemePreset,
            onResetDefault: resetThemeDefault,
          }) : null,

          tab === 'about' ? h('div', { className: 'dc-grid two' },
            h(Card, { title: 'dsh-chat-comprehension', sub: '一站式陪伴套件 · 兼容 DSH 0.2 / 0.3 / 0.4+' },
              h('div', { className: 'dc-note', style: { lineHeight: '1.9' } },
                '已内置五大引擎与「空白」对话模式：局部人格（dsh-agent-md）、B站 值班（dsh-bili-scroll）、QQ 专属记忆（dsh-world）、表情包（dsh-meme）、视频分镜（dsh-video-storyboard）与空白模式（blank）；', h('br'),
                '支持按当前 DSH 版本自动适配可选模式并新建 QQ 私聊 / 群聊对话（DSH 0.3–0.4.0 默认聊天模式，DSH 0.4.1+ 自动适配智能体模式与空白模式）、本地语音 CUDA 自动匹配与托管（Qwen3-TTS / vLLM-Omni / CosyVoice / Fish-Speech / GPT-SoVITS）、双向本地 CUDA 语音 MCP 接口，以及可自定义外观参数。', h('br'),
                '各引擎许可与版权归各自作者所有；本插件以 MIT 发布。'),
              h('div', { className: 'dc-row', style: { marginTop: '12px' } }, h(Badge, { tone: 'ok' }, mem && mem.version ? 'v' + mem.version : 'v0.6.4'), mem && mem.dshVersion ? h(Badge, null, 'DSH ' + mem.dshVersion) : h(Badge, null, 'DSH 0.4+ 兼容'), h(Badge, null, '空白模式'), h(Badge, null, 'MCP'), h(Badge, null, 'MIT'))),
            h(Card, { title: '安装与快速上手', sub: '装一次就好' },
              h('div', { className: 'dc-note', style: { lineHeight: '1.9' } },
                '安装本套件：', h('br'), h('code', null, 'dsh plugin --profile web add dsh-chat-comprehension'), h('br'),
                '首次打开会进入 4 步独立新手引导页（完成后常驻「环境」页）；角色提示词可前往 ',
                h('a', { href: AIGENGTU_URL, target: '_blank', rel: 'noopener noreferrer', style: { color: 'var(--cy-cyan)' } }, 'https://aigengtu.com/'),
                ' 查找。', h('br'),
                '在「外观」页可切换配色主题，并调节卡片不透明度、背景模糊度、圆角与字号。'))) : null),

          h('div', { 'aria-live': 'polite', 'aria-atomic': 'true' },
            toast ? h('button', { type: 'button', className: 'dc-toast', 'data-tone': toast.tone || '', title: '点一下关掉', onClick: dismissToast }, toast.text) : null)))
    }

    function pickedTone(bili) {
      const picked = bili ? Number(bili.pickedToday || 0) : 0
      return picked > 0 ? 'ok' : 'neutral'
    }

    async function copyText(text) {
      const value = String(text || '')
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(value); return true }
      } catch { /* fall through */ }
      try {
        const el = document.createElement('textarea')
        el.value = value
        el.setAttribute('readonly', '')
        el.style.position = 'fixed'
        el.style.opacity = '0'
        document.body.appendChild(el)
        el.select()
        const ok = document.execCommand('copy')
        document.body.removeChild(el)
        return Boolean(ok)
      } catch {
        return false
      }
    }

    function apply(ctx) {
      CTX = ctx
      CLIENT_CONN = null
      try {
        if (typeof ctx.inject === 'function') {
          ctx.inject(['connection'], (scoped) => {
            CLIENT_CONN = (typeof scoped.get === 'function' ? scoped.get('connection') : undefined) || scoped.connection || null
            if (typeof scoped.effect === 'function') scoped.effect(() => () => { CLIENT_CONN = null }, 'dsh-chat-comprehension: connection')
          })
        }
      } catch { /* 老宿主没有 connection 服务 */ }
      const style = document.createElement('style')
      style.setAttribute('data-plugin-css', 'dsh-chat-comprehension')
      style.textContent = CSS
      document.head.appendChild(style)
      ctx.effect(() => () => { CLIENT_CONN = null; style.remove() }, 'dsh-chat-comprehension: styles')

      const slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
      if (!slots) return
      try {
        slots.inject('sidebar.panellist', () => slots.register({
          name: 'sidebar.panellist', id: 'companion', order: 6, label: '陪伴',
        }, (props) => h(CompanionIcon, props)))
      } catch (error) { /* 老宿主没有这个槽位 */ }
      try {
        slots.inject('main', () => slots.register({ name: 'main', key: 'companion' }, () => h(CompanionPage)))
      } catch (error) { /* 同上 */ }
    }

    return { name: 'dsh-chat-comprehension', inject: ['slots'], apply }
  },
})
