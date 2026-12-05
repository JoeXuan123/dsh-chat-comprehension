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

    const CSS = `
      .dc-root {
        --cy-bg: #07070f; --cy-bg-2: #0b0c1a; --cy-panel: rgba(16, 18, 36, .78); --cy-panel-solid: #11132a; --cy-sunken: rgba(5, 6, 16, .72);
        --cy-line: rgba(0, 240, 255, .16); --cy-line-strong: rgba(0, 240, 255, .42);
        --cy-text: #e8f6ff; --cy-dim: #a3acd2; --cy-faint: #8790b8;
        --cy-cyan: #00f0ff; --cy-cyan-soft: rgba(0, 240, 255, .12); --cy-magenta: #ff2bd6; --cy-magenta-soft: rgba(255, 43, 214, .14);
        --cy-yellow: #f8e45c; --cy-green: #39ffa0; --cy-red: #ff4d6d;
        --cy-glow: 0 0 0 1px rgba(0, 240, 255, .35), 0 0 18px rgba(0, 240, 255, .28);
        --cy-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
        /* Apple 风：大圆角 + 连续曲率（支持 corner-shape 的浏览器里是 squircle） */
        --r-xl: 30px; --r-lg: 22px; --r-md: 14px; --r-sm: 11px;
        color-scheme: dark; height: 100%; overflow: auto; color: var(--cy-text);
        background:
          radial-gradient(900px 520px at 8% -10%, rgba(255, 43, 214, .16), transparent 60%),
          radial-gradient(800px 600px at 105% 10%, rgba(0, 240, 255, .14), transparent 55%),
          linear-gradient(rgba(0, 240, 255, .035) 1px, transparent 1px) 0 0 / 100% 32px,
          linear-gradient(90deg, rgba(0, 240, 255, .035) 1px, transparent 1px) 0 0 / 32px 100%,
          var(--cy-bg);
        scrollbar-color: rgba(0, 240, 255, .35) transparent; scrollbar-width: thin; }
      @supports (corner-shape: superellipse(2)) {
        .dc-root, .dc-root *, .dc-root *::before, .dc-root *::after, .dc-toast { corner-shape: superellipse(1.8); }
        .dc-root .dc-chip, .dc-root .dc-badge, .dc-root .dc-toggle, .dc-root .dc-toggle i, .dc-root .dc-dot, .dc-root .dc-state-dot { corner-shape: round; }
      }
      .dc-root :focus-visible { outline: 2px solid var(--cy-cyan); outline-offset: 2px; box-shadow: 0 0 14px rgba(0, 240, 255, .45); }
      .dc-root ::selection { background: rgba(255, 43, 214, .35); color: #fff; }
      .dc-page { max-width: 1120px; margin: 0 auto; padding: 28px 30px 76px; }

      .dc-hero { position: relative; overflow: hidden; border-radius: var(--r-xl); padding: 28px 30px 26px; color: var(--cy-text);
        background:
          linear-gradient(135deg, rgba(255, 43, 214, .20), rgba(0, 240, 255, .10) 55%, rgba(7, 7, 15, 0) 80%),
          repeating-linear-gradient(0deg, rgba(255, 255, 255, .025) 0 1px, transparent 1px 4px),
          var(--cy-panel-solid);
        border: 1px solid var(--cy-line-strong);
        box-shadow: 0 0 0 1px rgba(255, 43, 214, .18) inset, 0 30px 60px -30px rgba(255, 43, 214, .45), 0 0 40px -10px rgba(0, 240, 255, .30); }
      .dc-hero::before { content: ""; position: absolute; left: 0; right: 0; top: 0; height: 2px; pointer-events: none;
        background: linear-gradient(90deg, transparent, var(--cy-cyan) 20%, var(--cy-magenta) 70%, transparent); opacity: .9; }
      .dc-hero::after { content: ""; position: absolute; right: -120px; top: -160px; width: 420px; height: 420px; border-radius: 50%; pointer-events: none;
        background: radial-gradient(circle, rgba(0, 240, 255, .22), rgba(0, 240, 255, 0) 62%); }
      .dc-hero-top { display: flex; align-items: center; gap: 16px; position: relative; z-index: 1; }
      .dc-avatar { width: 60px; height: 60px; border-radius: 20px; display: grid; place-items: center; color: var(--cy-cyan); flex: 0 0 auto;
        background: rgba(0, 240, 255, .08); border: 1px solid var(--cy-line-strong); box-shadow: var(--cy-glow); }
      .dc-hero h1 { margin: 0; font-family: var(--cy-mono); font-size: 23px; font-weight: 700; letter-spacing: .6px; overflow-wrap: anywhere;
        color: #fff; text-shadow: 0 0 12px rgba(0, 240, 255, .55), 2px 0 0 rgba(255, 43, 214, .55); }
      .dc-hero p { margin: 6px 0 0; font-size: 12.5px; color: var(--cy-dim); letter-spacing: .3px; }
      .dc-chips { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 18px; position: relative; z-index: 1; }
      .dc-chip { display: inline-flex; align-items: center; gap: 7px; padding: 6px 12px; border-radius: 999px; font-size: 11.5px;
        background: rgba(5, 6, 16, .55); border: 1px solid var(--cy-line); color: var(--cy-text); backdrop-filter: blur(8px); }
      .dc-chip b { font-weight: 600; font-family: var(--cy-mono); color: var(--cy-cyan); }
      .dc-dot { width: 7px; height: 7px; border-radius: 50%; background: #4a5078; }
      .dc-dot.ok { background: var(--cy-green); box-shadow: 0 0 8px var(--cy-green); }
      .dc-dot.warn { background: var(--cy-yellow); box-shadow: 0 0 8px var(--cy-yellow); }
      .dc-hero-actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 20px; position: relative; z-index: 1; }

      .dc-tabs { display: flex; gap: 4px; margin: 22px 0 18px; padding: 5px; border-radius: 18px; width: fit-content; max-width: 100%;
        box-sizing: border-box; overflow-x: auto; scrollbar-width: none;
        background: rgba(10, 11, 24, .82); border: 1px solid var(--cy-line); backdrop-filter: blur(12px); }
      .dc-tabs::-webkit-scrollbar { display: none; }
      .dc-tab { flex: 0 0 auto; white-space: nowrap; border: 1px solid transparent; background: transparent; color: var(--cy-dim); font: inherit; font-size: 12.5px;
        padding: 8px 15px; border-radius: 13px; cursor: pointer; letter-spacing: .3px; transition: color .15s, background .15s, border-color .15s; }
      .dc-tab:hover { color: var(--cy-text); background: rgba(0, 240, 255, .06); }
      .dc-tab[aria-selected=true] { color: var(--cy-cyan); font-weight: 600; background: rgba(0, 240, 255, .10); border-color: var(--cy-line-strong);
        box-shadow: 0 0 16px -4px rgba(0, 240, 255, .6), inset 0 -2px 0 var(--cy-magenta); }

      .dc-grid { display: grid; gap: 14px; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); }
      .dc-grid.two { grid-template-columns: repeat(auto-fit, minmax(min(320px, 100%), 1fr)); }
      .dc-card { position: relative; min-width: 0; background: var(--cy-panel); border: 1px solid var(--cy-line);
        border-radius: var(--r-lg); padding: 20px 20px 18px; backdrop-filter: blur(14px);
        box-shadow: 0 1px 0 rgba(255, 255, 255, .04) inset, 0 18px 40px -28px rgba(0, 0, 0, .9); transition: border-color .2s, box-shadow .2s; }
      .dc-card:hover { border-color: rgba(0, 240, 255, .28); box-shadow: 0 1px 0 rgba(255, 255, 255, .04) inset, 0 18px 40px -28px rgba(0, 0, 0, .9), 0 0 24px -12px rgba(0, 240, 255, .5); }
      .dc-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 14px; flex-wrap: wrap; }
      .dc-card-title { font-size: 13.5px; font-weight: 650; letter-spacing: .4px; color: #fff; }
      .dc-card-title:not(:empty)::before { content: "//"; margin-right: 7px; font-family: var(--cy-mono); color: var(--cy-magenta); font-weight: 700; }
      .dc-card-sub { margin-top: 4px; font-size: 11.5px; color: var(--cy-faint); line-height: 1.55; }
      .dc-metric { font-family: var(--cy-mono); font-size: 30px; font-weight: 700; letter-spacing: .5px; line-height: 1.1; overflow-wrap: anywhere;
        color: var(--cy-cyan); text-shadow: 0 0 16px rgba(0, 240, 255, .55); }
      .dc-metric[data-loading] { color: var(--cy-faint); text-shadow: none; }
      .dc-metric small { font-family: inherit; font-size: 12px; font-weight: 500; color: var(--cy-magenta); text-shadow: none; margin-left: 5px; }
      .dc-metric-label { margin-top: 8px; font-size: 11.5px; color: var(--cy-dim); letter-spacing: .3px; }
      .dc-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
      .dc-spread { display: flex; align-items: center; justify-content: space-between; gap: 10px; }

      .dc-btn { display: inline-flex; align-items: center; gap: 6px; border: 1px solid var(--cy-line-strong);
        background: rgba(0, 240, 255, .05); color: var(--cy-text); font: inherit; font-size: 12px; letter-spacing: .3px;
        padding: 8px 14px; border-radius: var(--r-md); cursor: pointer; white-space: nowrap;
        transition: background .15s, box-shadow .15s, transform .12s, border-color .15s; }
      .dc-btn:hover:not([disabled]) { background: rgba(0, 240, 255, .12); box-shadow: 0 0 16px -4px rgba(0, 240, 255, .7); }
      .dc-btn:active:not([disabled]) { transform: scale(.97); }
      .dc-btn[data-kind=primary] { color: #04050c; font-weight: 650; border-color: transparent;
        background: linear-gradient(135deg, #00f0ff, #4fc3ff 55%, #b48cff); box-shadow: 0 0 18px -6px rgba(0, 240, 255, .9); }
      .dc-btn[data-kind=primary]:hover:not([disabled]) { background: linear-gradient(135deg, #5cf6ff, #7fd3ff 55%, #c9a8ff); box-shadow: 0 0 22px -4px rgba(0, 240, 255, 1); }
      .dc-btn[data-kind=ghost] { background: transparent; border-color: transparent; color: var(--cy-dim); }
      .dc-btn[data-kind=danger] { color: var(--cy-red); border-color: rgba(255, 77, 109, .45); background: rgba(255, 77, 109, .06); }
      .dc-btn[data-kind=danger]:hover:not([disabled]) { background: rgba(255, 77, 109, .14); box-shadow: 0 0 16px -4px rgba(255, 77, 109, .8); }
      .dc-btn[disabled] { opacity: .38; cursor: not-allowed; box-shadow: none; }
      .dc-hero-actions .dc-btn:not([data-kind=primary]) { background: rgba(5, 6, 16, .55); }

      .dc-input, .dc-textarea, .dc-select { width: 100%; box-sizing: border-box; font: inherit; font-size: 12.5px; color: var(--cy-text);
        background: var(--cy-sunken); border: 1px solid var(--cy-line); border-radius: var(--r-sm); padding: 9px 12px;
        transition: border-color .15s, box-shadow .15s; }
      .dc-input::placeholder, .dc-textarea::placeholder { color: #6a7299; }
      .dc-select option { background: var(--cy-panel-solid); color: var(--cy-text); }
      .dc-row > .dc-input, .dc-row > .dc-select { flex: 1 1 140px; }
      .dc-row > .dc-input[data-narrow], .dc-row > .dc-select[data-narrow] { flex: 0 0 auto; }
      .dc-input[disabled], .dc-textarea[disabled], .dc-select[disabled] { opacity: .5; cursor: not-allowed; }
      .dc-input[type=file] { padding: 6px 8px; cursor: pointer; }
      .dc-input[type=file]::file-selector-button { margin-right: 10px; padding: 6px 12px; border-radius: var(--r-sm); border: 1px solid var(--cy-line-strong);
        background: rgba(0, 240, 255, .08); color: var(--cy-text); font: inherit; cursor: pointer; }
      .dc-input[type=file]::file-selector-button:hover { background: rgba(0, 240, 255, .16); }
      .dc-textarea { min-height: 260px; line-height: 1.7; resize: vertical; }
      .dc-input:focus, .dc-textarea:focus, .dc-select:focus { outline: none; border-color: var(--cy-cyan); box-shadow: 0 0 0 3px var(--cy-cyan-soft), 0 0 18px -6px rgba(0, 240, 255, .8); }
      .dc-label { display: block; font-size: 11.5px; color: var(--cy-dim); margin: 14px 0 7px; letter-spacing: .3px; }
      .dc-note { font-size: 11px; color: var(--cy-faint); line-height: 1.65; }
      .dc-note code, .dc-code { font-family: var(--cy-mono); }

      .dc-switch { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 0;
        border-bottom: 1px solid rgba(0, 240, 255, .08); }
      .dc-switch:last-child { border-bottom: 0; }
      .dc-switch-label { font-size: 12.5px; color: var(--cy-text); }
      .dc-switch-note { margin-top: 3px; font-size: 11px; color: var(--cy-faint); line-height: 1.5; }
      /* iOS 尺寸的开关：关 = 暗灰底 + 灰钮，开 = 霓虹渐变 + 发光 */
      .dc-toggle { flex: 0 0 auto; width: 46px; height: 28px; border-radius: 999px; padding: 0; cursor: pointer; position: relative;
        border: 1px solid #3a3f63; background: #1c1f38; box-shadow: inset 0 1px 3px rgba(0, 0, 0, .6); transition: background .22s, border-color .22s, box-shadow .22s; }
      .dc-toggle[aria-checked=true] { background: linear-gradient(135deg, #00d8ff, #ff2bd6); border-color: transparent; box-shadow: 0 0 14px -2px rgba(0, 240, 255, .75); }
      .dc-toggle i { position: absolute; top: 2px; left: 2px; width: 22px; height: 22px; border-radius: 50%; background: #8a90b2;
        box-shadow: 0 2px 4px rgba(0, 0, 0, .5); transition: left .22s cubic-bezier(.3, .7, .4, 1.2), background .22s; }
      .dc-toggle[aria-checked=true] i { left: 20px; background: #fff; }
      .dc-toggle[disabled] { opacity: .4; cursor: not-allowed; }
      .dc-switch-ctl { display: inline-flex; align-items: center; gap: 9px; flex: 0 0 auto; }
      .dc-switch-state { min-width: 14px; text-align: right; font-family: var(--cy-mono); font-size: 11px; font-weight: 700; color: var(--cy-faint); }
      .dc-switch-state[data-on] { color: var(--cy-cyan); text-shadow: 0 0 8px rgba(0, 240, 255, .7); }

      .dc-meme-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; margin-top: 10px; }
      .dc-meme-card { background: var(--cy-sunken); border: 1px solid var(--cy-line); border-radius: 12px; padding: 8px; display: flex; flex-direction: column; gap: 6px; }
      .dc-meme-thumb { width: 100%; height: 120px; object-fit: contain; border-radius: 8px; background: rgba(0, 0, 0, .25); }
      .dc-meme-meta { min-width: 0; }
      .dc-meme-meta .dc-item-title { font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .dc-meme-card .dc-row { gap: 6px; }
      .dc-meme-upload { margin-top: 12px; padding: 10px; border: 1px dashed var(--cy-line-strong); border-radius: 12px; }

      .dc-block { background: var(--cy-sunken); border: 1px solid var(--cy-line); border-radius: 16px; overflow: hidden; transition: border-color .15s, box-shadow .15s; }
      .dc-block[data-on] { border-color: var(--cy-cyan); box-shadow: 0 0 18px -8px rgba(0, 240, 255, .9); background: rgba(0, 240, 255, .04); }
      .dc-block-head { display: flex; align-items: center; gap: 10px; padding: 11px 13px; cursor: pointer; border-radius: 16px; }
      .dc-block-head:hover { background: rgba(0, 240, 255, .06); }
      .dc-block-head:focus-visible { outline-offset: -2px; }
      .dc-caret { width: 12px; flex: 0 0 auto; font-size: 11px; color: var(--cy-magenta); transition: transform .18s; }
      .dc-caret[data-open] { transform: rotate(90deg); }
      .dc-block-body { padding: 2px 13px 13px 35px; display: flex; flex-direction: column; gap: 6px; }
      .dc-list { display: flex; flex-direction: column; gap: 8px; }
      /* 环境页：小块横向铺开，尽量一格塞更多信息 */
      .dc-stepgrid { display: grid; gap: 8px; grid-template-columns: repeat(auto-fit, minmax(168px, 1fr)); }
      .dc-stepcard { display: flex; flex-direction: column; gap: 4px; padding: 9px 11px; border-radius: 12px;
        background: var(--cy-sunken); border: 1px solid var(--cy-line); cursor: pointer; min-width: 0; }
      .dc-stepcard:hover { border-color: var(--cy-cyan); }
      .dc-stepcard[data-state='running'] { border-color: var(--cy-cyan); box-shadow: 0 0 0 1px var(--cy-cyan) inset; }
      .dc-stepcard[data-state='failed'] { border-color: var(--cy-yellow); }
      .dc-stepcard[data-state='ok'] { border-color: rgba(80, 200, 160, .55); }
      .dc-stepcard .dc-step-name { font-size: 12px; color: var(--cy-text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .dc-stepcard .dc-step-meta { font-size: 10.5px; color: var(--cy-faint); display: flex; gap: 6px; align-items: center; }
      /* 体检 / 引擎：小块横向流动排列，一行尽量多放几个，两行文字也不会撑太高 */
      .dc-checks { display: flex; flex-wrap: wrap; gap: 8px; align-content: flex-start; }
      .dc-checks > .dc-item { flex: 1 1 150px; min-width: 0; padding: 7px 9px; border-radius: 12px; align-items: flex-start; }
      .dc-checks > .dc-item > .dc-state-dot { margin-top: 4px; }
      .dc-checks .dc-item-sub { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
      .dc-checks .dc-item-title { font-size: 12px; }
      /* 环境页：整行铺开，每块内部横向流式排列（和一键安装的步骤卡一样） */
      .dc-env { display: grid; gap: 12px; grid-template-columns: minmax(0, 1fr); align-items: start; }
      .dc-env .dc-card { padding: 14px 14px 12px; }
      .dc-env .dc-card-title { font-size: 13px; }
      .dc-span-all { grid-column: 1 / -1; }
      .dc-item { display: flex; align-items: center; gap: 11px; padding: 11px 13px; border-radius: 16px; background: var(--cy-sunken); border: 1px solid var(--cy-line); }
      .dc-item[data-on] { border-color: var(--cy-cyan); }
      .dc-item[data-off] .dc-item-title { color: var(--cy-faint); }
      .dc-item-main { flex: 1; min-width: 0; }
      .dc-item-title { font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--cy-text); }
      .dc-item-sub { margin-top: 3px; font-size: 10.5px; color: var(--cy-faint); overflow-wrap: anywhere; }
      .dc-code { display: block; margin-top: 5px; font-size: 10.5px; word-break: break-all; color: var(--cy-yellow); opacity: .9; }
      .dc-badge { display: inline-flex; align-items: center; padding: 3px 9px; border-radius: 999px; font-size: 10px; white-space: nowrap; letter-spacing: .3px;
        background: rgba(163, 172, 210, .10); border: 1px solid rgba(163, 172, 210, .22); color: var(--cy-dim); }
      .dc-badge[data-tone=ok] { background: rgba(57, 255, 160, .10); border-color: rgba(57, 255, 160, .40); color: var(--cy-green); }
      .dc-badge[data-tone=warn] { background: rgba(248, 228, 92, .10); border-color: rgba(248, 228, 92, .40); color: var(--cy-yellow); }
      .dc-pre { margin: 0; padding: 14px; border-radius: 16px; max-height: 260px; overflow: auto; white-space: pre-wrap; word-break: break-word;
        font-family: var(--cy-mono); font-size: 11px; line-height: 1.65; color: #9ef7ff;
        background: repeating-linear-gradient(0deg, rgba(0, 240, 255, .03) 0 1px, transparent 1px 3px), #04050d;
        border: 1px solid var(--cy-line); box-shadow: inset 0 0 24px rgba(0, 240, 255, .06); }
      .dc-qr-wrap { position: relative; display: inline-block; margin-top: 14px; }
      .dc-qr { display: block; width: 168px; height: 168px; border-radius: 22px; background: #fff; padding: 10px;
        border: 1px solid var(--cy-cyan); box-shadow: 0 0 0 4px rgba(0, 240, 255, .10), 0 0 26px -4px rgba(0, 240, 255, .8); transition: opacity .2s; }
      .dc-qr-wrap[data-stale] .dc-qr { opacity: .15; box-shadow: none; border-color: var(--cy-faint); }
      .dc-qr-mask { position: absolute; inset: 0; display: grid; place-items: center; text-align: center; padding: 16px; font-size: 12px; font-weight: 700;
        font-family: var(--cy-mono); color: var(--cy-magenta); text-shadow: 0 0 10px rgba(255, 43, 214, .8); }
      .dc-banner { display: flex; align-items: flex-start; gap: 8px; padding: 10px 14px; border-radius: 16px; margin-bottom: 12px; font-size: 12px; line-height: 1.55;
        background: rgba(248, 228, 92, .07); border: 1px solid rgba(248, 228, 92, .38); color: var(--cy-yellow); }
      .dc-banner::before { content: "!"; flex: 0 0 auto; font-family: var(--cy-mono); font-weight: 800; }
      .dc-banner[data-tone=err] { background: rgba(255, 77, 109, .08); border-color: rgba(255, 77, 109, .45); color: #ff8aa0; }
      .dc-state-dot { width: 9px; height: 9px; border-radius: 50%; background: var(--cy-red); box-shadow: 0 0 8px var(--cy-red); flex: 0 0 auto; align-self: flex-start; margin-top: 5px; }
      .dc-state-dot[data-ok] { background: var(--cy-green); box-shadow: 0 0 8px var(--cy-green); }
      .dc-empty { padding: 24px 10px; text-align: center; font-size: 12px; color: var(--cy-faint); letter-spacing: .3px; }
      .dc-toast { position: fixed; right: 24px; bottom: 24px; z-index: 80; max-width: min(420px, calc(100vw - 48px)); padding: 12px 16px; border-radius: 18px;
        font-size: 12px; line-height: 1.5; cursor: pointer; text-align: left; font-family: inherit; color: var(--cy-text);
        background: rgba(14, 16, 34, .92); border: 1px solid var(--cy-line-strong); backdrop-filter: blur(16px);
        box-shadow: 0 18px 40px rgba(0, 0, 0, .55), 0 0 22px -8px rgba(0, 240, 255, .8); }
      .dc-toast[data-tone=err] { color: #ff9aae; border-color: rgba(255, 77, 109, .6); box-shadow: 0 18px 40px rgba(0, 0, 0, .55), 0 0 22px -8px rgba(255, 77, 109, .9); }
      .dc-toast[data-tone=ok] { color: var(--cy-green); border-color: rgba(57, 255, 160, .5); }
      .dc-split { display: grid; gap: 16px; grid-template-columns: minmax(0, 1.65fr) minmax(280px, 1fr); align-items: start; }
      @media (max-width: 860px) { .dc-split { grid-template-columns: minmax(0, 1fr); } .dc-page { padding: 18px 14px 60px; } .dc-hero { padding: 22px 18px; } }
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

    function Card({ title, sub, actions, children, className }) {
      return h('section', { className: 'dc-card' + (className ? ' ' + className : ''), 'aria-label': typeof title === 'string' && title ? title : undefined },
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
    const TTS_FORM_KEYS = ['provider','baseUrl','model','voice','language','workspace','instructions','refAudio','refText','refLanguage','speed','sampleRate','timeoutSec','customBody','customAudioField','qwenModel','qwenSource','qwenDevice','qwenPort','qwenHost','qwenAutoStart','pipIndex']

    function errText(error) {
      return String((error && error.message) || error)
    }

    function samePath(a, b) {
      const norm = (v) => String(v || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
      return norm(a) !== '' && norm(a) === norm(b)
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
      stopped: '没在跑', starting: '启动中…', loading: '加载模型中（第一次会下载，较久）…', ready: '运行中', stopping: '停止中…', error: '出错了',
    }

    /** 自带的本地 Qwen3-TTS：装环境 → 选模型 / 设备 → 启动。 */
    function LocalQwenCard({ form, edit, local, busy, act, logOpen, setLogOpen }) {
      const installed = Boolean(local && local.installed)
      const inst = (local && local.install) || { state: 'idle' }
      const srv = (local && local.server) || { state: 'stopped' }
      const running = ['starting', 'loading', 'ready'].includes(srv.state)
      const log = String((inst.state === 'running' || !srv.log ? inst.log : srv.log) || '').trim()
      return h(Card, { title: '本地 Qwen3-TTS', sub: !local ? '读取中…' : (installed ? '环境已装好 · 服务' + (LOCAL_STATE_TEXT[srv.state] || srv.state) : '还没装环境') },
        inst.state === 'running' ? h('div', { className: 'dc-banner', role: 'status' }, '正在安装：' + (inst.step || '…') + '（PyTorch 有几百 MB 到几 GB，看网速）') : null,
        inst.state === 'error' ? h('div', { className: 'dc-banner', 'data-tone': 'err' }, '安装失败：' + (inst.step || '看下面的日志')) : null,
        srv.state === 'error' && srv.error ? h('div', { className: 'dc-banner', 'data-tone': 'err' }, '服务：' + srv.error) : null,
        h('div', { className: 'dc-row', style: { gap: '10px', alignItems: 'flex-start' } },
          h('div', { style: { flex: '1 1 140px' } },
            h('label', { className: 'dc-label', htmlFor: 'dc-q-device' }, '设备'),
            h('select', { id: 'dc-q-device', className: 'dc-select', value: form.qwenDevice || 'auto', onChange: (e) => edit('qwenDevice', e.target.value) },
              [['auto', '自动（有显卡用显卡）'], ['cuda', 'NVIDIA 显卡（CUDA）'], ['mps', '苹果芯片（MPS）'], ['cpu', '只用 CPU']].map(([v, l]) => h('option', { key: v, value: v }, l)))),
          h('div', { style: { flex: '1 1 140px' } },
            h('label', { className: 'dc-label', htmlFor: 'dc-q-source' }, '模型下载源'),
            h('select', { id: 'dc-q-source', className: 'dc-select', value: form.qwenSource || 'modelscope', onChange: (e) => edit('qwenSource', e.target.value) },
              [['modelscope', 'ModelScope（国内快）'], ['huggingface', 'Hugging Face'], ['hf-mirror', 'HF 镜像（hf-mirror.com）']].map(([v, l]) => h('option', { key: v, value: v }, l)))),
          h('div', { style: { flex: '0 1 110px' } },
            h('label', { className: 'dc-label', htmlFor: 'dc-q-port' }, '端口'),
            h('input', { id: 'dc-q-port', className: 'dc-input', type: 'number', min: 1024, max: 65535, value: String(form.qwenPort || 8077), onChange: (e) => edit('qwenPort', e.target.value) }))),
        h('label', { className: 'dc-label', htmlFor: 'dc-q-pip' }, 'Python 包镜像（可空；国内可填 https://pypi.tuna.tsinghua.edu.cn/simple）'),
        h('input', { id: 'dc-q-pip', className: 'dc-input', value: form.pipIndex || '', placeholder: '留空用 PyPI 官方源', onChange: (e) => edit('pipIndex', e.target.value) }),
        h('div', { style: { marginTop: '6px' } },
          h(ToggleRow, { label: '对局域网开放', note: '默认只本机能用；打开后虚拟机宿主 / 别的电脑也能连（自己确认网络可信）', on: form.qwenHost === '0.0.0.0', onChange: (v) => edit('qwenHost', v ? '0.0.0.0' : '127.0.0.1') }),
          h(ToggleRow, { label: '跟着 DSH 一起启动', note: '开着的话，DSH 一启动就在后台加载模型，QQ 语音不用等', on: form.qwenAutoStart === true, onChange: (v) => edit('qwenAutoStart', v) })),
        h('div', { className: 'dc-row', style: { marginTop: '12px' } },
          h(Btn, { icon: 'save', kind: installed ? undefined : 'primary', disabled: busy['local-install'] || inst.state === 'running' || running, onClick: () => act('install') }, inst.state === 'running' ? '安装中…' : (installed ? '重装 / 更新环境' : '安装环境')),
          running
            ? h(Btn, { icon: 'check', kind: 'danger', disabled: busy['local-stop'] || srv.state === 'stopping', onClick: () => act('stop') }, '停止')
            : h(Btn, { icon: 'play', kind: 'primary', disabled: !installed || busy['local-start'] || inst.state === 'running', onClick: () => act('start') }, '保存并启动'),
          log ? h(Btn, { icon: 'open', kind: 'ghost', onClick: () => setLogOpen(!logOpen) }, logOpen ? '收起日志' : '看日志') : null),
        logOpen && log ? h('pre', { className: 'dc-pre', style: { marginTop: '10px', maxHeight: '220px' }, tabIndex: 0, 'aria-label': '本地 Qwen3-TTS 日志' }, log.slice(-6000)) : null,
        h('div', { className: 'dc-note', style: { marginTop: '10px' } },
          '· 环境装在 DSH 目录的 tts-qwen3 里，不动系统 Python，也不动 B站 那个环境。', h('br'),
          '· 没显卡建议选 0.6B；1.7B 在 CPU 上一句话可能要几十秒。苹果芯片自动用 MPS。', h('br'),
          '· Linux + NVIDIA 想要更快，可以改用上面的「vLLM-Omni」预设，在那台机器上自己跑 vLLM。'))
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
      return h(Card, { title: '角色声音（克隆）', sub: '上传一段角色的声音，用 Qwen3-TTS Base 模型直接模仿；不用训练，几秒钟就能用' },
        h('div', { className: 'dc-note' }, '要求：一个人在说话、没有背景音乐，3–30 秒（超过 30 秒只取前 30 秒）。最好把这段话的原文也填上，像不像主要看这一步；不填也能用，但只模仿音色。'),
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
          '· 点「用这个声音」会把模型换成同尺寸的 Base（克隆）模型' + (provider === 'qwen3-vllm' ? '；vLLM-Omni 那边也要用 Base 模型启动。' : '；本地服务要重启一次才会换上。'), h('br'),
          '· 换好后在右边「试听」就能听效果；QQ 回复也会用这个声音。', h('br'),
          '· 只上传你有权使用的声音；不要用来冒充真人。', h('br'),
          '· 想要更像：可以再做「微调训练」，但要 NVIDIA 显卡和几十分钟的录音，目前没放进这个页面。'))
    }

    /** B站 页里的「QQ 分享视频」卡片：分镜插件、yt-dlp、高清登录开关、最近一张卡片。 */
    /**
     * 「QQ 会话人格 / 模型」：私聊和每个群都是一个独立对话，可以各自写人格、各自选模型。
     * 数据来自 dsh-agent-md 的 /chats（peerKey → 人格 + 模型）。
     */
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

    function ChatProfileCard({ data, modelsInfo, busy, draft, modelSel, onDraft, onModel, onSavePersona, onDeletePersona, onSaveModel, onDeleteModel, onWorkspace, onRefresh }) {
      const chats = data && Array.isArray(data.chats) ? data.chats : []
      const models = data && Array.isArray(data.models) ? data.models : []
      // 模型列表用 companion 的 /models（宿主 llm 服务）；agent-md 那边只是兜底
      const providers = (modelsInfo && Array.isArray(modelsInfo.providers) && modelsInfo.providers.length)
        ? modelsInfo.providers
        : (data && Array.isArray(data.providers) ? data.providers : [])
      const providerModels = (modelsInfo && modelsInfo.models) ? modelsInfo.models : (data && data.providerModels ? data.providerModels : {})
      const modelOf = (peerKey) => models.find((m) => m.peerKey === peerKey) || {}
      const labelFor = (c) => (c.scope === 'group' ? '群聊' : '私聊') + ' · ' + String(c.peerId || '').slice(-8)
      return h(Card, {
        title: 'QQ 会话人格 / 模型',
        sub: data ? (chats.length ? '私聊和每个群各自一份，互不影响' : '还没有 QQ 会话') : '读取中…',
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
                const sel = modelSel[peerKey] || { provider: saved.provider || '', model: saved.model || '', reasoningEffort: saved.reasoningEffort || '' }
                const providerOptions = providers.length ? providers : Object.keys(providerModels).map((id) => ({ id, label: id }))
                const modelOptions = sel.provider ? (providerModels[sel.provider] || []) : []
                return h('div', { key: peerKey, className: 'dc-block' },
                  h('div', { className: 'dc-block-head' },
                    h('div', { className: 'dc-item-main' },
                      h('div', { className: 'dc-item-title' }, labelFor(c)),
                      h('div', { className: 'dc-item-sub' },
                        (c.hasPersona ? '专属人格 ' + c.chars + ' 字' : '用项目人格')
                        + (saved.provider ? ' · 模型 ' + saved.provider + '/' + saved.model : ' · 模型跟默认'))),
                    c.hasPersona ? h(Badge, { tone: 'ok' }, '专属') : null),
                  h('div', { className: 'dc-block-body' },
                    h('label', { className: 'dc-label', htmlFor: 'dc-cp-' + peerKey }, '这个会话的人格（留空 = 用项目人格）'),
                    h('textarea', {
                      id: 'dc-cp-' + peerKey, className: 'dc-textarea', style: { minHeight: '110px' }, spellCheck: false,
                      value: shown, placeholder: '只写这个会话的人设：说话方式、称呼、边界…',
                      onChange: (e) => onDraft(peerKey, e.target.value),
                    }),
                    h('div', { className: 'dc-row', style: { marginTop: '6px' } },
                      h(Btn, { icon: 'save', kind: 'primary', disabled: busy['chat-' + peerKey], onClick: () => onSavePersona(peerKey) }, busy['chat-' + peerKey] ? '保存中…' : '保存人格'),
                      c.hasPersona ? h(Btn, { icon: 'refresh', disabled: busy['chat-del-' + peerKey], onClick: () => onDeletePersona(peerKey) }, '删除专属人格') : null),
                    h('div', { className: 'dc-note', style: { marginTop: '6px', wordBreak: 'break-all' } }, '文件：' + (c.file || '')),
                    h('div', { className: 'dc-row', style: { marginTop: '10px' } },
                      h('div', { style: { flex: 1 } },
                        h('label', { className: 'dc-label' }, '这个会话跑在哪个工作区'),
                        (() => {
                          const list = (data && Array.isArray(data.workspaces)) ? data.workspaces : []
                          const current = c.cwd || ''
                          return h('div', { className: 'dc-row' },
                            h('select', {
                              className: 'dc-select', value: current,
                              onChange: (e) => onWorkspace(peerKey, e.target.value),
                            },
                              h('option', { value: '' }, '（跟 QQ 网关默认目录）'),
                              list.map((w) => h('option', { key: w.cwd, value: w.cwd }, (w.displayName || w.cwd) + ' — ' + w.cwd)),
                              current && !list.some((w) => w.cwd === current) ? h('option', { value: current }, current) : null))
                        })()),
                      h('div', { style: { flex: 1 } },
                        h('label', { className: 'dc-label' }, '提供商'),
                        h('select', {
                          className: 'dc-select', value: sel.provider,
                          onChange: (e) => onModel(peerKey, { provider: e.target.value, model: '' }),
                        },
                          h('option', { value: '' }, '（跟默认模型）'),
                          providerOptions.map((p) => h('option', { key: p.id, value: p.id }, p.label || p.id)))),
                      h('div', { style: { flex: 1 } },
                        h('label', { className: 'dc-label' }, '模型'),
                        h('select', {
                          className: 'dc-select', value: sel.model, disabled: !sel.provider,
                          onChange: (e) => onModel(peerKey, { model: e.target.value }),
                        },
                          h('option', { value: '' }, '（选一个）'),
                          modelOptions.map((m) => h('option', { key: m.id, value: m.id }, m.label || m.id))))),
                    h('div', { className: 'dc-row', style: { marginTop: '6px' } },
                      h(Btn, { icon: 'save', kind: 'primary', disabled: busy['chatm-' + peerKey] || !sel.provider || !sel.model, onClick: () => onSaveModel(peerKey) }, busy['chatm-' + peerKey] ? '保存中…' : '保存模型'),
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
      const [localTts, setLocalTts] = useState(null)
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
      const [doctor, setDoctor] = useState(null)
      const sessionsSnap = useServiceList('sessions')
      const workspacesSnap = useServiceList('workspaces')
      const alive = useRef(true)
      const draftRef = useRef({ dirty: false, text: null })
      const audioRef = useRef(null)
      const audioUrlRef = useRef('')
      const toastTimer = useRef(null)
      const busyRef = useRef({})
      const cwdRef = useRef('')
      const loadSeq = useRef(0)
      const appliedSeq = useRef(0)
      const polling = useRef(false)

      cwdRef.current = cwd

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
          get('/qqbot/im-qqbot/bind'),
        ])
        // 更晚发出的那次已经回来过了：这次是旧数据，丢掉，免得切项目后被旧结果盖回去。
        if (!alive.current || seq < appliedSeq.current) return
        appliedSeq.current = seq
        if (agentRes.status === 'fulfilled') setAgent(agentRes.value)
        if (biliRes.status === 'fulfilled') setBili(biliRes.value)
        if (worldRes.status === 'fulfilled') setWorld(worldRes.value)
        if (memRes.status === 'fulfilled') setMem(memRes.value)
        if (qqRes.status === 'fulfilled') setQqBind(qqRes.value)
        const failed = []
        if (agentRes.status === 'rejected') failed.push('人格 / QQ（dsh-agent-md）')
        if (biliRes.status === 'rejected') failed.push('B站 值班（dsh-bili-scroll）')
        if (worldRes.status === 'rejected') failed.push('记忆（dsh-world）')
        if (memRes.status === 'rejected') failed.push('本插件 /api/companion')
        if (qqRes.status === 'rejected') failed.push('QQ 网关')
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

      const loadLocalTts = useCallback(async () => {
        try { const d = await get(CC + '/tts/local'); if (alive.current) setLocalTts(d) } catch { /* 旧宿主没有这个接口 */ }
      }, [])

      const loadVoices = useCallback(async () => {
        try { const d = await get(CC + '/voices'); if (alive.current) setVoiceList(d) } catch { /* 旧宿主没有这个接口 */ }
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
          biliPatch({ roundProvider: roundPick.provider, roundModel: roundPick.model })
          say('B站 值班模型已保存', 'ok')
        } catch (error) { say('保存失败：' + errText(error), 'err') }
      }), [runBusy, roundPick, say])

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

      const saveChatPersona = useCallback((peerKey) => runBusy('chat-' + peerKey, async () => {
        try {
          const text = chatDraft[peerKey] === undefined ? '' : chatDraft[peerKey]
          const r = await post(AG + '/chats/persona', { peerKey, text })
          if (r && r.ok) say('这个 QQ 会话的人格已保存', 'ok')
          else say('保存失败：' + String((r && r.error) || '未知'), 'err')
          // 保存成功后清掉本地草稿，重新用服务端正文（否则重开页面/刷新时会显示旧草稿）
          setChatDraft((prev) => { const next = { ...prev }; delete next[peerKey]; return next })
          await loadChats()
        } catch (error) { say('保存失败：' + errText(error), 'err') }
      }), [runBusy, chatDraft, loadChats, say])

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

      const saveChatModel = useCallback((peerKey) => runBusy('chatm-' + peerKey, async () => {
        try {
          const sel = chatModelSel[peerKey] || {}
          const r = await post(AG + '/chats/model', { peerKey, provider: sel.provider || '', model: sel.model || '', reasoningEffort: sel.reasoningEffort || '' })
          if (r && r.ok) say('这个 QQ 会话的模型已保存', 'ok')
          else say('保存失败：' + String((r && r.error) || '未知'), 'err')
          await loadChats()
        } catch (error) { say('保存失败：' + errText(error), 'err') }
      }), [runBusy, chatModelSel, loadChats, say])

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

      // 只在这几个页签打开时才拉重数据（表情包索引、环境体检），平时不跑。
      useEffect(() => {
        if (tab === 'voice') { loadTts(); loadLocalTts(); loadVoices() }
        if (tab === 'bili' || tab === 'home') loadVideo()
        if (tab === 'chat') loadChats()
        if (tab === 'meme') { loadMeme(); loadMemeView({}); loadMemeFolders() }
        if (tab === 'doctor') { checkDoctor(); loadVideo(); loadSetup(); loadModels() }
        if (tab === 'bili' || tab === 'chat') { loadModels() }
        if (tab === 'chat') loadModelCaps()
        if (tab === 'chat') loadGlobalModel()
      }, [tab, loadTts, loadLocalTts, loadVoices, loadVideo, loadMeme, loadMemeView, loadMemeFolders, loadChats, checkDoctor, loadSetup, loadModels, loadModelCaps, loadGlobalModel])

      // 一键安装在跑：每 2 秒拉一次进度（只在「环境」页开着时）。
      const setupRunning = Boolean(setupState && setupState.running)
      useEffect(() => {
        if (!setupRunning || tab !== 'doctor') return undefined
        const timer = setInterval(() => { if (!document.hidden) loadSetup() }, 2000)
        return () => clearInterval(timer)
      }, [setupRunning, tab, loadSetup])

      // 本地 Qwen3-TTS 在装 / 在启动时，语音页每 3 秒看一次进度；停下来就不再轮询。
      const localBusy = Boolean(localTts && ((localTts.install && localTts.install.state === 'running')
        || (localTts.server && ['starting', 'loading', 'stopping'].includes(localTts.server.state))))
      useEffect(() => {
        if (tab !== 'voice' || !localBusy) return undefined
        const timer = setInterval(() => { if (!document.hidden) loadLocalTts() }, 3000)
        return () => clearInterval(timer)
      }, [tab, localBusy, loadLocalTts])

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
        const form = {}
        for (const key of TTS_FORM_KEYS) form[key] = tts[key] === undefined || tts[key] === null ? '' : tts[key]
        form.provider = tts.provider || 'dashscope'
        form.language = tts.language || 'Chinese'
        setTtsForm(form)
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
          list.push({ id, title: row.displayTitle || row.title || id, updatedAt: Number(row.updatedAt) || 0, running: row.running === true, cwd: row.cwd || '' })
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

      const newChat = useCallback(() => runBusy('chat', async () => {
        const nav = service('uiWorkspace')
        const workspaces = service('workspaces')
        if (!nav || typeof nav.connectWorkspace !== 'function') { say('当前宿主不支持新建对话', 'err'); return }
        try {
          let id = workspaceId
          if (!id && workspaces && typeof workspaces.create === 'function') {
            const view = await workspaces.create({ path: cwd })
            id = view && view.workspaceId
          }
          if (!id) throw new Error('拿不到工作区 id')
          const sid = await nav.connectWorkspace(id)
          if (nav.openSession) nav.openSession(sid)
          if (sid) setSelectedChat(sid)
          say('已在这个项目里新建一个对话', 'ok')
          await load()
        } catch (error) { say('新建失败：' + errText(error), 'err') }
      }), [runBusy, cwd, workspaceId, load, say])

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

      const bindQq = useCallback(() => bindQqChat(selectedChat, bindPeer), [bindQqChat, selectedChat, bindPeer])

      const toggleChat = useCallback((id) => {
        setSelectedChat(id)
        setExpandedChats((prev) => ({ ...(prev || {}), [id]: !(prev && prev[id]) }))
      }, [])

      const unbindQq = useCallback(() => runBusy('qq', async () => {
        try {
          await post(AG + '/qq/unbind', bindPeer ? { peerKey: bindPeer } : {})
          say('已解除 QQ 绑定', 'ok')
          await load()
        } catch (error) { say('解绑失败：' + errText(error), 'err') }
      }), [runBusy, load, say, bindPeer])

      const biliPatch = useCallback(async (patch) => {
        try { await post(BILI + '/config', patch); await load() } catch (error) { say('保存失败：' + errText(error), 'err') }
      }, [load, say])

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
        try { const r = await get('/qqbot/im-qqbot/bind'); if (alive.current) setQqBind(r) } catch { /* ignore */ }
      }, [])

      const qqBindRefresh = useCallback(() => runBusy('qq-qr', async () => {
        try { await post('/qqbot/im-qqbot/bind/refresh', {}); await refreshQqBind() } catch (error) { say('出码失败：' + errText(error), 'err') }
      }), [runBusy, refreshQqBind, say])

      // QQ 机器人扫码时：只在「对话与 QQ」页、页面可见时每 3 秒看一次状态，扫完 / 失败就停。
      const qqPhase = qqBind && qqBind.phase ? qqBind.phase : ''
      useEffect(() => {
        if (tab !== 'chat' || !(qqPhase === 'starting' || qqPhase === 'waiting' || qqPhase === 'saving')) return undefined
        const timer = setInterval(() => { if (!document.hidden) refreshQqBind() }, 3000)
        return () => clearInterval(timer)
      }, [tab, qqPhase, refreshQqBind])

      const saveTts = useCallback((extra) => {
        if (!ttsForm) return undefined
        return runBusy('tts', async () => {
          try {
            const body = { ...ttsForm, ...(extra || {}) }
            if (String(ttsKey || '').trim() !== '') body.apiKey = String(ttsKey).trim()
            const r = await post(CC + '/tts/config', body)
            if (r && r.config && alive.current) setTts(r.config)
            setTtsKey('')
            say('语音设置已保存', 'ok')
          } catch (error) { say('保存失败：' + errText(error), 'err') }
        })
      }, [runBusy, ttsForm, ttsKey, say])

      const stopSpeaking = useCallback(() => {
        stopAudio()
        setPlaying(false)
        setVoiceNote('已停止')
      }, [stopAudio])

      const speak = useCallback(async () => {
        const text = String(voiceText || '').trim()
        if (text === '') { say('先写一段要读的文字', 'err'); return }
        if (voiceBusy) return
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
      }, [voiceText, voiceBusy, say, stopAudio])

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
          if (r && r.ok && alive.current) setMeme(r)
          say(r && r.message ? r.message : '已保存', 'ok')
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
          if (alive.current) setMemeUpload({ fileName: '', dataBase64: '', tag: '', caption: '', keywords: '' })
          // 内置图库上传会自动落到「我的收藏」：跟过去，不然刚传的图在当前图库里看不到
          if (r && r.message && String(r.message).includes('我的收藏')) {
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
        const done = () => { if (alive.current) setMemeEdit(null) }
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
        const activeId = (meme && meme.packId) || ''
        const before = new Set(((memeView && memeView.memes) || []).map((m) => m.path))
        try {
          const r = await post('/dsh-memes-api', { op: 'scanPack', packId: activeId })
          if (!r || !r.ok) {
            say('扫描失败：' + String((r && (r.error || r.message)) || '未知'), 'err')
            return
          }
          await loadMeme()
          const d = await loadMemeView({})
          const after = ((d && d.memes) || [])
          const addedPaths = after.map((m) => m.path).filter((path) => !before.has(path))
          const count = Number(r.added) || addedPaths.length
          if (count <= 0) {
            say(r.message || '没有发现新图片（目录里的图都已入索引）', 'ok')
            return
          }
          say('扫描完成：新增 ' + count + ' 张' + (r.pruned ? '，清理 ' + r.pruned + ' 条失效记录' : ''), 'ok')
          const tags = (d && d.tags) || (memeView && memeView.tags) || []
          setMemePrompt(buildMemePrompt({ paths: addedPaths, tags }))
          const batch = count >= 5 || (memeFolderOpened && count >= 2)
          if (batch) setMemeBatch({ count, paths: addedPaths, at: Date.now() })
          setMemeFolderOpened(false)
        } catch (error) { say('扫描失败：' + errText(error), 'err') }
      }), [meme, memeView, memeFolderOpened, loadMeme, loadMemeView, say])

      const pickTtsProvider = useCallback((id) => {
        const preset = (tts && Array.isArray(tts.presets) ? tts.presets : []).find((x) => x.id === id)
        setTtsForm((form) => ({
          ...(form || {}),
          provider: id,
          ...(preset ? { baseUrl: preset.baseUrl, model: preset.model, voice: preset.voice, language: preset.language } : {}),
        }))
      }, [tts])

      const editTts = useCallback((key, value) => setTtsForm((form) => ({ ...(form || {}), [key]: value })), [])

      const testTts = useCallback(() => runBusy('tts-test', async () => {
        setTtsProbe(null)
        try {
          const r = await post(CC + '/tts/test', { provider: ttsForm && ttsForm.provider, baseUrl: ttsForm && ttsForm.baseUrl, qwenPort: ttsForm && ttsForm.qwenPort })
          if (alive.current) setTtsProbe(r)
        } catch (error) { if (alive.current) setTtsProbe({ ok: false, detail: errText(error) }) }
      }), [runBusy, ttsForm])

      const localAction = useCallback((action) => runBusy('local-' + action, async () => {
        try {
          // 先把表单存了：启动 / 安装用的是保存后的模型、端口、设备
          if (ttsForm && (action === 'start' || action === 'install')) {
            const saved = await post(CC + '/tts/config', { ...ttsForm })
            if (saved && saved.config && alive.current) setTts(saved.config)
          }
          const r = await post(CC + '/tts/local/' + action, action === 'install' ? { device: ttsForm && ttsForm.qwenDevice, pipIndex: ttsForm && ttsForm.pipIndex } : {})
          if (r && r.ok === false) say(String(r.error || '操作失败'), 'err')
          else say(action === 'install' ? '开始安装（几分钟到几十分钟，看网速）' : action === 'start' ? '开始启动；第一次要下载模型，会比较久' : '已停止', 'ok')
        } catch (error) { say(errText(error), 'err') }
        await loadLocalTts()
      }), [runBusy, ttsForm, say, loadLocalTts])

      // 保存后的 TTS 配置回来时，表单也跟着换（模型 / 声音可能被「用这个声音」改了）
      const adoptTts = useCallback((config) => {
        if (!config || !alive.current) return
        setTts(config)
        const form = {}
        for (const key of TTS_FORM_KEYS) form[key] = config[key] === undefined || config[key] === null ? '' : config[key]
        setTtsForm(form)
      }, [])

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
        ['meme', '表情包'], ['voice', '语音'], ['doctor', '环境'], ['about', '关于'],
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
        if (qqPhase === 'failed') return h('div', { className: 'dc-banner', 'data-tone': 'err', style: { marginTop: '10px', marginBottom: 0 } }, '绑定失败：' + String(qqBind.reason || '未知原因') + '；点右上角重新扫码。')
        if (qqPhase === 'bound') return h('div', { className: 'dc-note', style: { marginTop: '8px' } }, 'QQ 机器人已绑定。')
        return h('div', { className: 'dc-note', style: { marginTop: '8px' } }, '需要绑定机器人时点右上角「扫码绑定机器人」。')
      })()

      // 网关补丁这次启动刚打上 / 刚升级：要重启一次 DSH 才加载到（不然 QQ 卡片、会话分开都还是旧行为）
      const patchNotice = mem && mem.qqbotPatch && mem.qqbotPatch.changed
        ? h('div', { className: 'dc-banner', role: 'status' }, 'QQ 网关补丁已更新（QQ 卡片、私聊 / 群聊分开记忆），重启一次 DSH 后才生效。')
        : null
      const loadNotice = loaded && loadErrors.length
        ? h('div', { className: 'dc-banner', role: 'status' }, '这些接口这次没响应，页面上对应的数据可能是旧的或空的：' + loadErrors.join('、') + '。缺插件看「环境」页；刚装的需要刷新或重启 DSH。')
        : null

      return h('div', { className: 'dc-root' },
        h('div', { className: 'dc-page' },
          h('div', { className: 'dc-hero' },
            h('div', { className: 'dc-hero-top' },
              h('div', { className: 'dc-avatar', 'aria-hidden': true }, h(Icon, { name: 'leaf', size: 30 })),
              h('div', null,
                h('h1', null, 'dsh-chat-comprehension'),
                h('p', null, '一个入口：局部人格 · QQ · 记忆 · B站 值班'))),
            h('div', { className: 'dc-chips', role: 'list', 'aria-label': '状态' },
              statusChips.map((chip) => h('span', { key: chip.label, className: 'dc-chip', role: 'listitem' },
                h('span', { className: 'dc-dot' + (chip.ok ? ' ok' : ''), 'aria-hidden': true }),
                chip.label + '：', h('b', null, chip.value)))),
            h('div', { className: 'dc-hero-actions' },
              h(Btn, { icon: 'play', disabled: !canRun, onClick: biliRun }, busy['bili-run'] ? '正在开跑…' : runLabel),
              h(Btn, { icon: 'link', onClick: () => setTab('chat') }, '对话与 QQ'),
              h(Btn, { icon: 'memory', onClick: () => setTab('memory') }, '看看记忆'))),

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
            h(Card, { title: '项目人格', sub: '每个项目一份；进这个项目时按它说话' },
              h('label', { className: 'dc-label', htmlFor: 'dc-project' }, '项目目录'),
              projects.length ? h('select', { id: 'dc-project', className: 'dc-select', value: cwd, onChange: (e) => changeProject(e.target.value) },
                projects.map((p) => h('option', { key: p.cwd, value: p.cwd }, (p.displayName || shortPath(p.cwd)) + ' — ' + p.cwd)))
                : h('div', { className: 'dc-empty' }, !agent ? (loading ? '读取中…' : 'dsh-agent-md 没响应，读不到工作区。') : '还没有工作区'),
              h('div', { className: 'dc-note', style: { marginTop: '8px' } }, '当前：' + (projectName || '未选择')),
              h('div', { className: 'dc-row', style: { marginTop: '12px' } },
                h(Btn, { icon: 'save', kind: 'primary', disabled: busy.save || !hasDraft || cwd === '', onClick: savePersona }, busy.save ? '保存中…' : (dirty ? '保存修改' : '保存')),
                h(Btn, { icon: 'spark', disabled: busy.create || cwd === '', onClick: () => createPersona(false) }, '按模板新建'),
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
            h(GlobalModelCard, {
              modelsInfo, pick: globalPick, saved: globalModel && globalModel.saved, busy,
              onPick: setGlobalPick, onSave: saveGlobalModel, onClear: clearGlobalModel,
            }),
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
                h('div', { className: 'dc-note', style: { marginTop: '6px' } },
                  '选中的对话：' + (selectedTitle || '还没选') + ' · 要接到：' + (bindPeerInfo ? peerLabel(bindPeerInfo) : '—')),
                h('div', { className: 'dc-row', style: { marginTop: '8px' } },
                  h(Btn, { icon: 'link', kind: 'primary', disabled: busy.qq || selectedChat === '' || !bindPeerKey, onClick: bindQq }, bindPeerInfo && bindPeerInfo.boundSessionId === selectedChat && selectedChat !== '' ? '这个对话就接在这里' : '把选中的对话接到这个 QQ 聊天'),
                  bindPeerInfo && bindPeerInfo.boundSessionId ? h(Btn, { icon: 'link', onClick: unbindQq, disabled: busy.qq }, '解除这个聊天的绑定') : null))
                : h('div', { className: 'dc-note', style: { marginTop: '8px' } }, '还没有记录到任何 QQ 聊天：先在 QQ 里给机器人发一条消息（私聊或群里 @ 它），再回来。'),
              boundPeers.length ? h('div', { style: { marginTop: '12px' } },
                h('div', { className: 'dc-label' }, '当前绑定（私聊 / 群聊分开显示）'),
                h('div', { className: 'dc-list' }, boundPeers.map((p) => h('div', { key: p.key, className: 'dc-item' },
                  h('div', { className: 'dc-item-main' },
                    h('div', { className: 'dc-item-title' }, peerLabel(p) + ' → ' + (((conversations.find((c) => c.id === p.boundSessionId) || {}).title) || p.boundSessionId)),
                    h('div', { className: 'dc-item-sub' }, p.scope === 'group' ? '群聊' : '私聊')),
                  h(Badge, { tone: p.scope === 'group' ? 'warn' : 'ok' }, p.scope === 'group' ? '群聊' : '私聊')))))
                : h('div', { className: 'dc-note', style: { marginTop: '10px' } }, '当前没有绑定任何 QQ 聊天。'),
              mem && mem.qqbotPatch ? h('div', { className: 'dc-note', style: { marginTop: '4px' } }, '网关补丁：' + (mem.qqbotPatch.patched ? '已打（' + (mem.qqbotPatch.version || '0.5.3') + '）' : (mem.qqbotPatch.found ? '未打，到「环境」页点「打 QQ 网关补丁」' : '没装 QQ 网关'))) : null,
              qqBindPanel),
            h(Card, {
              title: '对话',
              sub: '这个项目下的窗口；默认只显示最近 3 个',
              actions: h('div', { className: 'dc-row' },
                conversations.length > 3 ? h(Btn, { icon: 'refresh', onClick: () => setShowAllChats((v) => !v) }, showAllChats ? '收起' : '显示更多（+' + (conversations.length - 3) + '）') : null,
                h(Btn, { icon: 'spark', onClick: newChat, disabled: busy.chat || cwd === '' }, busy.chat ? '新建中…' : '新建')),
            },
              conversations.length ? h('div', { className: 'dc-list' },
                (showAllChats ? conversations : conversations.slice(0, 3)).map((c) => {
                  const expanded = Boolean(expandedChats[c.id])
                  const boundPeerOfChat = peerOfSession(c.id)
                  const isBound = Boolean(boundPeerOfChat)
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
                        h('div', { className: 'dc-item-sub' }, fmtTime(c.updatedAt) + (c.running ? ' · 运行中' : '') + (isBound ? ' · QQ ' + (boundPeerOfChat.scope === 'group' ? '群聊' : '私聊') + '正在用' : ''))),
                      isBound ? h(Badge, { tone: boundPeerOfChat.scope === 'group' ? 'warn' : 'ok' }, 'QQ ' + (boundPeerOfChat.scope === 'group' ? '群聊' : '私聊')) : null),
                    expanded ? h('div', { className: 'dc-block-body', id: 'dc-chat-' + c.id },
                      h('div', { className: 'dc-note', style: { wordBreak: 'break-all' } }, 'ID：' + c.id),
                      h('div', { className: 'dc-note', style: { wordBreak: 'break-all' } }, '目录：' + (c.cwd || '—')),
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
              data: chatProfiles, modelsInfo, busy, draft: chatDraft, modelSel: chatModelSel,
              onDraft: (peerKey, text) => setChatDraft((prev) => ({ ...prev, [peerKey]: text })),
              onModel: (peerKey, patch) => setChatModelSel((prev) => ({ ...prev, [peerKey]: { ...(prev[peerKey] || {}), ...patch } })),
              onSavePersona: saveChatPersona, onDeletePersona: removeChatPersona,
              onSaveModel: saveChatModel, onDeleteModel: removeChatModel, onWorkspace: saveChatWorkspace,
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
                  '· 私聊和每个群各自一组记忆，只读自己这个聊天用过的对话；\n· 换过对话（比如悄悄开新窗口）时，上一段只作为「以前说过的话」被读取；\n· 别的 QQ 聊天不会读到这边说的话；\n· 私聊镜像在 .dsh/agents/qq-memory.md，群聊是 qq-memory-group-<群号后8位>.md。'),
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
                      try {
                        biliPatch({ focusTopics: String(topicsEdit === null ? (biliCfg.focusTopics || '') : topicsEdit) })
                        say('关注范围已保存', 'ok')
                      } catch (error) { say('保存失败：' + errText(error), 'err') }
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
                          : h('input', { className: 'dc-input', defaultValue: pick.provider, placeholder: 'deepseek-account', onBlur: (e) => setRoundPick({ ...pick, provider: e.target.value.trim() }) })),
                      h('div', { style: { flex: 1 } },
                        h('label', { className: 'dc-label' }, '模型'),
                        models.length
                          ? h('select', { className: 'dc-select', value: pick.model, disabled: !pick.provider, onChange: (e) => setRoundPick({ ...pick, model: e.target.value }) },
                              h('option', { value: '' }, '（跟默认）'),
                              models.map((m) => h('option', { key: m.id, value: m.id }, m.label || m.id)))
                          : h('input', { className: 'dc-input', defaultValue: pick.model, placeholder: 'deepseek-flash', onBlur: (e) => setRoundPick({ ...pick, model: e.target.value.trim() }) }))),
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
                  h(DraftField, { id: 'dc-dm-uid', 'data-narrow': '', style: { width: '120px' }, type: 'number', disabled: !biliReady,
                    value: String(biliCfg.dmUid || 0), normalize: (v) => Number(v) || 0, onCommit: (v) => biliPatch({ dmUid: v }) })),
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
                  h(DraftField, { id: 'dc-fav', 'data-narrow': '', style: { width: '110px' }, type: 'number', disabled: !biliReady,
                    value: String(biliCfg.favFolderId || 0), normalize: (v) => Number(v) || 0, onCommit: (v) => biliPatch({ favFolderId: v }) })),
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

          tab === 'meme' ? h('div', null,
            h('div', { className: 'dc-split' },
            h('div', { className: 'dc-list', style: { gap: '16px' } },
            h(Card, { title: '表情包（dsh-meme）', sub: meme ? '已装 v' + (meme.pluginVersion || '?') : (memeStatus === 'missing' ? '还没装上' : memeStatus === 'error' ? '读取失败' : '读取中…') },
              meme ? h('div', null,
                meme.promptEnabled === false ? h('div', { className: 'dc-banner' }, 'AI 斗图已关闭：模型不会主动发图；图库和手动发送工具还在') : null,
                h(ToggleRow, {
                  label: 'AI 主动斗图',
                  note: '关掉后模型不再主动配图/发图；send_meme 工具和图库不受影响',
                  on: meme.promptEnabled !== false,
                  onChange: (v) => memeOp('setPromptEnabled', { enabled: v }),
                  disabled: Boolean(memeBusy),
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
                      h(Switch, { on: Boolean(p.enabled), disabled: Boolean(memeBusy), label: '图库 ' + (p.name || p.id), onChange: (v) => memeOp('setPackEnabled', { packId: p.id, enabled: v }) })))))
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
            h(Card, { title: '图库管理', sub: '添加 / 改描述 / 删除表情包（不用另外开面板）' },
              !memeView ? h('div', { className: 'dc-empty' }, memeStatus === 'missing' ? 'dsh-meme 没装，图库管理用不了。' : '读取图库…')
                : (() => {
                  const packs = memeView.packs || []
                  const activeId = (meme && meme.packId) || memeView.packId || ''
                  const activeName = ((packs.find((p) => p.id === activeId) || {}).name) || activeId
                  const viewingId = memeQs.packId || ''
                  const isActiveView = viewingId === '' || viewingId === activeId
                  const rows = memeView.memes || []
                  return h('div', null,
                    h('div', { className: 'dc-row', style: { gap: '10px', alignItems: 'flex-end', flexWrap: 'wrap' } },
                      h('div', { style: { flex: '1 1 180px' } },
                        h('label', { className: 'dc-label' }, '图库'),
                        h('select', { className: 'dc-select', value: viewingId, onChange: (e) => { const v = e.target.value; setMemeQs((q) => ({ ...q, packId: v, tag: '', q: '' })); loadMemeView(v ? { packId: v } : {}) } },
                          h('option', { value: '' }, '当前图库' + (activeName ? '（' + activeName + '）' : '')),
                          packs.map((p) => h('option', { key: p.id, value: p.id }, (p.name || p.id) + '（' + (p.count || 0) + ' 张）')))),
                      h('div', { style: { flex: '1 1 150px' } },
                        h('label', { className: 'dc-label' }, '分类'),
                        h('select', { className: 'dc-select', value: memeQs.tag, onChange: (e) => { const v = e.target.value; setMemeQs((q) => ({ ...q, tag: v })); loadMemeView({ ...(memeQs.packId ? { packId: memeQs.packId } : {}), tag: v, q: memeQs.q }) } },
                          h('option', { value: '' }, '全部分类'),
                          (memeView.tags || []).map((t) => h('option', { key: t, value: t }, t)))),
                      h('div', { style: { flex: '2 1 200px' } },
                        h('label', { className: 'dc-label' }, '搜描述 / 关键词'),
                        h('div', { className: 'dc-row' },
                          h('input', { className: 'dc-input', value: memeQs.q, placeholder: '例：猫 / 无语 / 笑', onChange: (e) => { const v = e.target.value; setMemeQs((q) => ({ ...q, q: v })) } }),
                          h(Btn, { icon: 'search', onClick: () => loadMemeView(memeQs) }, '搜')))),
                    !isActiveView ? h('div', { className: 'dc-banner', style: { marginTop: '10px' } },
                      '正在查看别的图库：可以浏览，但要编辑 / 删除 / 上传，先把它设为当前图库。',
                      h('div', { className: 'dc-row', style: { marginTop: '6px' } },
                        h(Btn, { icon: 'check', kind: 'primary', disabled: Boolean(memeBusy), onClick: () => memeManage('setPack', { packId: viewingId }, {}) }, '设为当前图库'))) : null,
                    rows.length ? h('div', { className: 'dc-meme-grid' }, rows.map((m) => {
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
                              h(Btn, { icon: 'save', kind: 'primary', disabled: Boolean(memeBusy), onClick: saveMemeEdit }, '保存'),
                              h(Btn, { onClick: () => setMemeEdit(null) }, '取消')))
                          : h('div', { className: 'dc-row' },
                            h(Btn, { icon: 'save', disabled: !isActiveView, onClick: () => setMemeEdit({ path: m.path, tag: m.tag || '', caption: m.caption || '', keywords: m.keywords || '' }) }, '编辑'),
                            h(Btn, { icon: 'trash', kind: 'danger', disabled: !isActiveView, onClick: () => memeManage('delete', { path: m.path }, memeQs) }, '删除')))
                    }))
                      : h('div', { className: 'dc-empty', style: { marginTop: '10px' } }, '这个图库里还没有表情包：下面上传，或点「扫描图库目录」把手动拷进去的图片收进来。'),
                    h('div', { className: 'dc-row', style: { marginTop: '10px', flexWrap: 'wrap' } },
                      h(Btn, { icon: 'refresh', disabled: Boolean(memeBusy) || !isActiveView, onClick: scanMemeGallery }, '扫描当前图库目录'),
                      h(Btn, { icon: 'refresh', disabled: Boolean(memeBusy), onClick: () => loadMemeView(memeQs) }, '刷新列表')),
                    h('div', { className: 'dc-meme-upload' },
                      h('div', { className: 'dc-label', style: { marginTop: 0 } }, '批量导入：直接打开文件夹拷图片'),
                      h('div', { className: 'dc-row', style: { flexWrap: 'wrap' } },
                        h(Btn, { icon: 'folder', disabled: Boolean(memeBusy), onClick: () => openMemeFolder('user') }, '打开「我的收藏」文件夹'),
                        h(Btn, { icon: 'folder', disabled: Boolean(memeBusy), onClick: () => openMemeFolder('packs') }, '打开图库根目录'),
                        h(Btn, { icon: 'copy', disabled: !memeFolders, onClick: () => copy((memeFolders && memeFolders.userPack) || '', '文件夹路径') }, '复制路径')),
                      h('div', { className: 'dc-note', style: { marginTop: '6px' } },
                        '把图片拷进去后回到这里点「扫描当前图库目录」。拷到哪个图库，就先在左边把那个图库设为当前。自己拷进去的图默认只有文件名，需要补分类和描述 —— 这一步可以交给 AI（下方有现成提示词，可改）。'),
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
                        h(Btn, { icon: 'save', kind: 'primary', disabled: Boolean(memeBusy) || !memeUpload.dataBase64 || !memeUpload.tag, onClick: uploadMeme }, memeUpload.dataBase64 ? '上传这张' : '先选一张图'),
                        h('span', { className: 'dc-note' }, memeUpload.fileName || '支持 png / jpg / gif / webp，最大 8MB')),
                      h('div', { className: 'dc-note', style: { marginTop: '6px' } }, '「大肥鱼」这类内置图库会随插件升级重置：要长期收藏请用「我的收藏」；动图 GIF 会保留动画。')) : null)
                })())),
            h(Card, { title: '怎么用', sub: '装好之后' },
              h('div', { className: 'dc-note', style: { lineHeight: '1.9' } },
                '· 聊天里模型会按气氛主动配图（send_meme 工具，不是聊天输入框里的按钮）；', h('br'),
                '· 这里有 AI 主动斗图的开关，关掉后模型就不再主动发图；', h('br'),
                '· 图库管理（添加 / 改描述 / 删除 / 扫描目录）就在上面；导入导出 / 图库市场在 /memes-panel；', h('br'),
                '· QQ 发图需要 companionQq 通道（这里显示「已接」就说明服务在了）；', h('br'),
                '· 刚热装表情包后，重启一次 DSH，send_meme 才会切到 QQ 原生图片；', h('br'),
                '· 重载后先在 QQ 里发一句话，机器人有「最近聊天目标」才能发图。'))),
            h(Card, { title: '让 AI 分类 / 写描述', sub: '导入新图后：复制提示词发给 AI（建议先打开「多智能体协作 / Agent Teams」）' },
              memeBatch ? h('div', { className: 'dc-banner', style: { marginBottom: '10px' } },
                '检测到刚导入了 ' + memeBatch.count + ' 张：' + (memeBatch.paths && memeBatch.paths.length ? '下面已经把图片路径写进提示词了。' : '') + '打开「多智能体协作 / Agent Teams」后再发给 AI，分类和写描述会快很多。') : null,
              h('div', { className: 'dc-note', style: { lineHeight: '1.8' } },
                'AI 会用 meme_list 看图库、meme_update 改分类 / 描述 / 关键词。提示词可以直接改；改完点「复制提示词」，到聊天里发给 AI 就行，不用再补充说明。'),
              h('textarea', {
                className: 'dc-textarea',
                style: { minHeight: '170px', marginTop: '10px', fontFamily: 'var(--cy-mono)' },
                value: memePromptShown,
                spellCheck: false,
                'aria-label': 'AI 分类描述提示词',
                onChange: (e) => setMemePrompt(e.target.value),
              }),
              h('div', { className: 'dc-row', style: { marginTop: '8px', flexWrap: 'wrap' } },
                h(Btn, { icon: 'copy', onClick: () => copy(memePromptShown, '提示词') }, '复制提示词'),
                h(Btn, { icon: 'spark', onClick: () => setMemePrompt(buildMemePrompt({ tags: memeView ? memeView.tags : [], paths: memeBatch ? memeBatch.paths : [] })) }, '按当前图库重新生成'),
                memePrompt ? h(Btn, { icon: 'refresh', onClick: () => setMemePrompt('') }, '恢复默认') : null),
              h('div', { className: 'dc-note', style: { marginTop: '8px' } },
                '少量几张直接发给 AI 也行；一次导入很多张时，建议先打开 DSH 的多智能体协作（Agent Teams），让它分头处理。不想交给 AI 的话，也可以在上面逐张点「编辑」自己写分类和描述。'))) : null,

          tab === 'voice' ? h('div', { className: 'dc-split' },
            h('div', { className: 'dc-list', style: { gap: '16px' } },
            h(Card, { title: '文字转语音', sub: !tts ? (ttsError ? '读取失败' : '读取中…') : (tts.provider === 'off' ? '已停用：QQ 只发文字' : (tts.enabled ? (tts.local ? '本地服务：' + ((ttsPresets.find((p) => p.id === tts.provider) || {}).name || tts.provider) : (tts.sharedKey ? '用 DSH 里的 DeepSeek Key' : 'Key 已保存 ' + tts.keyHint)) : (tts.sharedKey ? (tts.sharedKeyReady ? '模型没填：QQ 只发文字' : 'DSH 里还没有 DeepSeek Key') : (tts.needsKey ? (tts.hasKey ? '模型没填：QQ 只发文字' : '还没填 API Key') : '还没填服务地址')))) },
              ttsError && !tts ? h('div', { className: 'dc-banner', 'data-tone': 'err' }, '读不到语音设置：' + ttsError) : null,
              tts && !tts.enabled ? h('div', { className: 'dc-banner' }, '语音已关闭：QQ 回复只发文字' + (tts.provider === 'off' ? '（选的是「不启用」）' : tts.sharedKey && !tts.sharedKeyReady ? '（DSH 里还没有 DeepSeek API Key）' : tts.needsKey ? '（Key 或模型没填全）' : '（服务地址没填）')) : null,
              ttsForm && ttsForm.provider === 'deepseek' ? h('div', { className: 'dc-note', style: { marginTop: '6px' } },
                tts && tts.deepseekKeyReady
                  ? 'Key 不用填：直接用 DSH「设置 → 模型」里已经配好的 DeepSeek API Key。'
                  : '还没读到 DeepSeek Key：先到 DSH「设置 → 模型」里把 DeepSeek 的 API Key 填一次，这里会自动共用。') : null,
              ttsForm ? h('div', null,
                h('label', { className: 'dc-label', htmlFor: 'dc-tts-provider' }, '服务预设'),
                h('select', { id: 'dc-tts-provider', className: 'dc-select', value: ttsForm.provider, onChange: (e) => { setTtsProbe(null); pickTtsProvider(e.target.value) } },
                  h('optgroup', { label: '云端（要 API Key）' }, ttsPresets.filter((p) => p.group !== 'local').map((p) => h('option', { key: p.id, value: p.id }, p.name))),
                  h('optgroup', { label: '本地 / 自建（不用 Key）' }, ttsPresets.filter((p) => p.group === 'local').map((p) => h('option', { key: p.id, value: p.id }, p.name)))),
                h('div', { className: 'dc-note', style: { marginTop: '6px' } }, (ttsPreset && ttsPreset.note) || ''),
                h('div', { className: 'dc-note', style: { marginTop: '4px' } }, '选「不启用」、模型或地址没填：QQ 回复只发文字；合成失败（没额度 / 鉴权 / 网络 / 本地服务没开）也会自动退回文字。'),
                !ttsLocal && !ttsOff && ttsForm.provider !== 'deepseek' ? h('div', null,
                  h('label', { className: 'dc-label', htmlFor: 'dc-tts-key' }, 'API Key（只存本机，不回显）'),
                  h('div', { className: 'dc-row' },
                    h('input', { id: 'dc-tts-key', className: 'dc-input', type: 'password', value: ttsKey, placeholder: tts && tts.hasKey ? '已保存 ' + tts.keyHint + '（留空不改）' : 'sk-…', onChange: (e) => setTtsKey(e.target.value), autoComplete: 'off' }),
                    h(Btn, { icon: 'save', disabled: busy.tts, onClick: () => saveTts({}) }, '保存'))) : null,
                ttsOff ? null : ttsForm.provider === 'qwen3-local' ? null : h('div', null,
                  h('label', { className: 'dc-label', htmlFor: 'dc-tts-base' }, ttsForm.provider === 'custom-http' ? '接口完整地址' : (ttsLocal ? '服务地址（虚拟机 / 另一台电脑就填它的局域网 IP）' : 'Base URL')),
                  h('div', { className: 'dc-row' },
                    h('input', { id: 'dc-tts-base', className: 'dc-input', value: ttsForm.baseUrl || '', placeholder: (ttsPreset && ttsPreset.baseUrl) || 'http://127.0.0.1:8000/v1', onChange: (e) => { setTtsProbe(null); editTts('baseUrl', e.target.value) } }),
                    ttsLocal ? h(Btn, { icon: 'link', disabled: busy['tts-test'], onClick: testTts }, busy['tts-test'] ? '连接中…' : '测试连接') : null)),
                ttsProbe ? h('div', { className: 'dc-banner', 'data-tone': ttsProbe.ok ? undefined : 'err', style: { marginTop: '8px', marginBottom: 0, ...(ttsProbe.ok ? { color: 'var(--cy-green)', borderColor: 'rgba(57,255,160,.4)', background: 'rgba(57,255,160,.07)' } : {}) }, role: 'status' },
                  (ttsProbe.ok ? '能连上：' : '连不上：') + String(ttsProbe.detail || '') + (ttsProbe.voices && ttsProbe.voices.length ? '；服务端声音：' + ttsProbe.voices.slice(0, 12).join('、') : '')) : null,
                !ttsLocal && !ttsOff && String(ttsForm.provider || '').startsWith('dashscope') ? h('div', null,
                  h('label', { className: 'dc-label', htmlFor: 'dc-tts-ws' }, 'Workspace ID（可选；报 workspace 相关错误再填）'),
                  h('input', { id: 'dc-tts-ws', className: 'dc-input', value: ttsForm.workspace || '', placeholder: '百炼业务空间 ID，留空走默认', onChange: (e) => editTts('workspace', e.target.value) })) : null,
                ttsOff ? null : h('div', { className: 'dc-row', style: { gap: '10px', alignItems: 'flex-start' } },
                  ttsForm.provider === 'qwen3-local' ? h('div', { style: { flex: '2 1 240px' } },
                    h('label', { className: 'dc-label', htmlFor: 'dc-tts-qmodel' }, '模型'),
                    h('select', { id: 'dc-tts-qmodel', className: 'dc-select', value: ttsForm.qwenModel || '', onChange: (e) => editTts('qwenModel', e.target.value) },
                      (tts && Array.isArray(tts.qwen3Models) ? tts.qwen3Models : []).map((m) => h('option', { key: m.id, value: m.id }, m.name + ' · ' + m.size))))
                    : ['gpt-sovits', 'cosyvoice', 'fish-speech', 'custom-http', 'deepseek'].includes(ttsForm.provider) ? null : h('div', { style: { flex: '1 1 160px' } },
                      h('label', { className: 'dc-label', htmlFor: 'dc-tts-model' }, '模型'),
                      h('input', { id: 'dc-tts-model', className: 'dc-input', list: ttsForm.provider === 'qwen3-vllm' ? 'dc-qwen-models' : undefined, value: ttsForm.model || '', placeholder: ttsLocal ? '按服务的说明填（可留空）' : '留空 = 只发文字', onChange: (e) => editTts('model', e.target.value) })),
                  ttsForm.provider === 'gpt-sovits' ? null : h('div', { style: { flex: '1 1 160px' } },
                    h('label', { className: 'dc-label', htmlFor: 'dc-tts-voice' }, ttsForm.provider === 'cosyvoice' ? '声音（spk_id）' : ttsForm.provider === 'fish-speech' ? '参考音色 ID（可空）' : '声音 / 说话人'),
                    String(ttsForm.voice || '').startsWith('clone:')
                      ? h('div', { className: 'dc-row' },
                        h(Badge, { tone: 'ok' }, '角色声音：' + ((((voiceList && voiceList.voices) || []).find((v) => 'clone:' + v.id === ttsForm.voice) || {}).name || '（已删除）')),
                        h(Btn, { icon: 'refresh', kind: 'ghost', onClick: () => editTts('voice', 'Vivian') }, '换回内置音色'))
                      : h('input', { id: 'dc-tts-voice', className: 'dc-input', list: String(ttsForm.provider).startsWith('qwen3') ? 'dc-qwen-speakers' : (ttsForm.provider === 'deepseek' ? 'dc-deepseek-voices' : undefined), value: ttsForm.voice || '', placeholder: ttsForm.provider === 'deepseek' ? 'stella（女声）或 tide（男声）' : '', onChange: (e) => editTts('voice', e.target.value) }))),
                h('datalist', { id: 'dc-qwen-speakers' }, (tts && Array.isArray(tts.qwen3Speakers) ? tts.qwen3Speakers : []).map((x) => h('option', { key: x, value: x }))),
                h('datalist', { id: 'dc-deepseek-voices' }, ['stella', 'tide'].map((x) => h('option', { key: x, value: x }))),
                h('datalist', { id: 'dc-qwen-models' }, (tts && Array.isArray(tts.qwen3Models) ? tts.qwen3Models : []).map((m) => h('option', { key: m.id, value: m.id }))),
                !ttsLocal && !ttsOff ? h('div', { className: 'dc-note', style: { marginTop: '4px' } }, ttsForm.provider === 'deepseek' ? 'DeepSeek 官方语音只有 stella（女声）和 tide（男声）；语种按文本自动识别，不用选。' : '声音栏只对 Qwen-TTS / OpenAI 有效；Sambert 的模型名就是音色，留空即可。') : null,
                ENGLISH_SAMBERT.test(String(ttsForm.model || '').trim())
                  ? h('div', { className: 'dc-banner', style: { marginTop: '8px' } }, '「' + String(ttsForm.model).trim() + '」是英文音色，读中文几乎没声音（QQ 里会变成 1 秒的空语音）。中文请用 sambert-zhida-v1 这类中文音色；现在这种情况会自动改发文字。')
                  : null,
                ttsOff || ttsForm.provider === 'deepseek' ? null : h('div', null,
                  h('label', { className: 'dc-label', htmlFor: 'dc-tts-lang' }, '语言'),
                  h('select', { id: 'dc-tts-lang', className: 'dc-select', value: ttsForm.language || 'Auto', onChange: (e) => editTts('language', e.target.value) },
                    ['Auto', 'Chinese', 'English', 'Japanese', 'Korean', 'Cantonese', 'French', 'German', 'Spanish', 'Italian', 'Portuguese', 'Russian'].map((x) => h('option', { key: x, value: x }, x)))),
                ['qwen3-local', 'qwen3-vllm', 'openai-local'].includes(ttsForm.provider) ? h('div', null,
                  h('label', { className: 'dc-label', htmlFor: 'dc-tts-inst' }, '风格 / 音色描述（CustomVoice 当语气指令；VoiceDesign 必填，写想要的音色）'),
                  h('textarea', { id: 'dc-tts-inst', className: 'dc-textarea', style: { minHeight: '60px' }, value: ttsForm.instructions || '', placeholder: '例：用温柔、带点笑意的语气说 / 二十岁左右的女生，声音清亮', onChange: (e) => editTts('instructions', e.target.value) })) : null,
                ['qwen3-local', 'qwen3-vllm', 'gpt-sovits'].includes(ttsForm.provider) ? h('div', { className: 'dc-row', style: { gap: '10px', alignItems: 'flex-start' } },
                  h('div', { style: { flex: '1 1 200px' } },
                    h('label', { className: 'dc-label', htmlFor: 'dc-tts-ref' }, ttsForm.provider === 'gpt-sovits' ? '参考音频（服务端机器上的路径，必填）' : '参考音频（Base 克隆模型才要：路径或网址）'),
                    h('input', { id: 'dc-tts-ref', className: 'dc-input', value: ttsForm.refAudio || '', placeholder: ttsForm.provider === 'gpt-sovits' ? '例：D:/voices/ref.wav' : '例：/home/me/ref.wav', onChange: (e) => editTts('refAudio', e.target.value) })),
                  h('div', { style: { flex: '1 1 200px' } },
                    h('label', { className: 'dc-label', htmlFor: 'dc-tts-reftext' }, '参考文本（参考音频里说的话）'),
                    h('input', { id: 'dc-tts-reftext', className: 'dc-input', value: ttsForm.refText || '', onChange: (e) => editTts('refText', e.target.value) }))) : null,
                ttsForm.provider === 'custom-http' ? h('div', null,
                  h('label', { className: 'dc-label', htmlFor: 'dc-tts-body' }, 'JSON 请求模板（占位：{{text}} {{voice}} {{lang}} {{language}} {{instructions}} {{ref_audio}} {{ref_text}}）'),
                  h('textarea', { id: 'dc-tts-body', className: 'dc-textarea', style: { minHeight: '90px', fontFamily: 'var(--cy-mono)' }, value: ttsForm.customBody || '', placeholder: '{"text": "{{text}}", "speaker": "{{voice}}", "lang": "{{lang}}"}', onChange: (e) => editTts('customBody', e.target.value) }),
                  h('div', { className: 'dc-row', style: { marginTop: '6px' } },
                    h('label', { className: 'dc-note', htmlFor: 'dc-tts-field' }, '回 JSON 时的音频字段'),
                    h('input', { id: 'dc-tts-field', className: 'dc-input', 'data-narrow': '', style: { width: '160px' }, value: ttsForm.customAudioField || '', placeholder: 'audio 或 data.audio', onChange: (e) => editTts('customAudioField', e.target.value) }))) : null,
                ['cosyvoice', 'custom-http'].includes(ttsForm.provider) ? h('div', { className: 'dc-row', style: { marginTop: '8px' } },
                  h('label', { className: 'dc-note', htmlFor: 'dc-tts-rate' }, ttsForm.provider === 'cosyvoice' ? '裸 PCM 采样率' : '服务回裸 PCM 时的采样率（回 wav/mp3 选「自动」）'),
                  h('select', { id: 'dc-tts-rate', className: 'dc-select', 'data-narrow': '', style: { width: '120px' }, value: String(ttsForm.sampleRate || 0), onChange: (e) => editTts('sampleRate', Number(e.target.value)) },
                    [[0, ttsForm.provider === 'cosyvoice' ? '22050（默认）' : '自动'], [16000, '16000'], [22050, '22050'], [24000, '24000'], [44100, '44100'], [48000, '48000']].map(([v, l]) => h('option', { key: v, value: String(v) }, l)))) : null,
                ttsLocal ? h('div', { className: 'dc-row', style: { marginTop: '8px' } },
                  h('label', { className: 'dc-note', htmlFor: 'dc-tts-timeout' }, '超时（秒；CPU 跑大模型可以调长）'),
                  h('input', { id: 'dc-tts-timeout', className: 'dc-input', 'data-narrow': '', style: { width: '90px' }, type: 'number', min: 10, max: 900, value: String(ttsForm.timeoutSec || 180), onChange: (e) => editTts('timeoutSec', e.target.value) }),
                  ttsForm.provider !== 'cosyvoice' && ttsForm.provider !== 'fish-speech' ? h('label', { className: 'dc-note', htmlFor: 'dc-tts-speed' }, '语速') : null,
                  ttsForm.provider !== 'cosyvoice' && ttsForm.provider !== 'fish-speech' ? h('input', { id: 'dc-tts-speed', className: 'dc-input', 'data-narrow': '', style: { width: '80px' }, type: 'number', step: '0.1', min: 0.5, max: 2, value: String(ttsForm.speed || 1), onChange: (e) => editTts('speed', e.target.value) }) : null) : null,
                h('div', { className: 'dc-row', style: { marginTop: '12px' } },
                  h(Btn, { icon: 'save', kind: 'primary', disabled: busy.tts, onClick: () => saveTts({}) }, busy.tts ? '保存中…' : '保存设置'),
                  h(Btn, { icon: 'refresh', onClick: () => { loadTts(); loadLocalTts() } }, '刷新')))
                : (ttsError ? null : h('div', { className: 'dc-empty' }, '读取语音设置中…'))),
            ttsForm && ttsForm.provider === 'qwen3-local' ? h(LocalQwenCard, { form: ttsForm, edit: editTts, local: localTts, busy, act: localAction, logOpen: localLogOpen, setLogOpen: setLocalLogOpen }) : null,
            ttsForm && (ttsForm.provider === 'qwen3-local' || ttsForm.provider === 'qwen3-vllm') ? h(VoiceCloneCard, { list: voiceList && voiceList.voices, current: voiceList && voiceList.current, busy, onCreate: createVoice, onUse: useVoice, onDelete: deleteVoice, provider: ttsForm.provider }) : null),
            h(Card, { title: '试听', sub: '先在网页里听，确认声音再往下接' },
              !ttsReady && tts ? h('div', { className: 'dc-banner' }, ttsLocal ? '试听和「发到 QQ」要先填好服务地址并「保存设置」；自带 Qwen3-TTS 要先在左边启动。' : '试听和「发到 QQ」要先选一个预设、填好 Key 和模型并保存。') : null,
              h('textarea', { className: 'dc-textarea', style: { minHeight: '120px' }, value: voiceText, 'aria-label': '要朗读的文字', placeholder: '写一段要读的文字（Qwen-TTS 最多 600 字；Sambert / DeepSeek 最多 1 万字；本地模型最多 2000 字）', onChange: (e) => setVoiceText(e.target.value) }),
              h('div', { className: 'dc-note', style: { marginTop: '4px', textAlign: 'right' } }, String(voiceText.trim().length) + ' 字'),
              h('div', { className: 'dc-row', style: { marginTop: '6px' } },
                playing
                  ? h(Btn, { icon: 'check', kind: 'primary', onClick: stopSpeaking }, '停止')
                  : h(Btn, { icon: 'play', kind: 'primary', disabled: Boolean(voiceBusy) || !ttsReady, onClick: speak }, voiceBusy === '1' ? '生成中…' : '试听'),
                h(Btn, { icon: 'link', disabled: Boolean(voiceBusy) || !ttsReady, onClick: speakToQq }, voiceBusy === 'qq' ? '发送中…' : '发到 QQ'),
                h(Btn, { icon: 'refresh', disabled: voiceText === '', onClick: () => setVoiceText('') }, '清空')),
              voiceNote ? h('div', { className: 'dc-note', style: { marginTop: '8px' }, role: 'status' }, voiceNote) : null,
              h('div', { className: 'dc-note', style: { marginTop: '10px' } },
                '· DeepSeek 官方语音：不用单独填 Key，直接共用 DSH 里那份 DeepSeek API Key（设置 → 模型）；音色 stella / tide，语种自动识别。', h('br'),
                '· 阿里云百炼有两个预设：Qwen-TTS（qwen3-tts-flash / Cherry）和 Sambert（如 sambert-zhida-v1，模型名就是音色）；Key 在百炼控制台创建。', h('br'),
                '· Sambert 需要先在百炼控制台把模型「开启」；工作空间报错时再填 Workspace ID。', h('br'),
                '· 生成后返回音频地址，宿主下载再交给浏览器播放（地址 24 小时过期，不存进对话）。', h('br'),
                '· QQ 回复：语音可用就发语音；没填 / 没额度 / 鉴权失败时自动发文字。ASR 或乱填模型名会报配置错误。', h('br'),
                '· 「发到 QQ」按钮把上面这段文字合成后直接发一条语音，用来试通道。'))) : null,

          tab === 'doctor' ? h('div', { className: 'dc-env' },
            // 一键安装：整行；步骤横向铺开，一点就展开那一步的日志
            h('div', { className: 'dc-span-all' },
              h(Card, {
                title: '一键安装全部依赖',
                sub: setupState && setupState.running
                  ? '正在安装：' + ((setupState.steps || []).find((x) => x.state === 'running') || {}).label
                  : (setupPlan && setupPlan.every((x) => x.ok) ? '全部就绪' : '按顺序自动装；已就绪的会跳过'),
                actions: h('div', { className: 'dc-row' },
                  h(Btn, { icon: 'save', kind: 'primary', disabled: busy['setup-all'] || (setupState && setupState.running), onClick: runAllSetup }, setupState && setupState.running ? '安装中…' : '一键安装全部'),
                  h(Btn, { icon: 'refresh', onClick: loadSetup }, '刷新')),
              },
                h('div', { className: 'dc-note', style: { marginBottom: '8px' } },
                  '顺序：网速探测 → uv → B站 Python 环境 → dashscope → ffmpeg → yt-dlp →（可选）本地 Qwen3-TTS。',
                  h('br'), '装每个包之前都会先测网速，自动挑最快的源（国内镜像优先）；点某个步骤可以看它的日志。'),
                h('div', { className: 'dc-stepgrid' },
                  (setupState && Array.isArray(setupState.steps) && setupState.steps.length
                    ? setupState.steps
                    : (setupPlan || []).map((p) => ({ id: p.id, label: p.label, required: p.required, optional: p.optional, state: p.ok ? 'ok' : 'pending', detail: p.ok ? '已就绪' : '' }))
                  ).map((row, idx) => {
                    const state = row.state || 'pending'
                    const tone = state === 'ok' ? 'ok' : state === 'failed' ? 'warn' : 'neutral'
                    const text = state === 'ok' ? '就绪' : state === 'running' ? '安装中…' : state === 'failed' ? '失败' : state === 'skipped' ? '跳过' : '未装'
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
                })())),
            h(Card, {
              title: '环境体检',
              sub: doctor ? (doctor.ok ? '核心依赖齐了' : '有缺的，按提示补') : '点「重新体检」',
              actions: h(Btn, { icon: 'refresh', disabled: busy['doctor-check'] || busy['doctor-install'] || busy['doctor-patch'], onClick: checkDoctor }, busy['doctor-check'] ? '体检中…' : '重新体检'),
            },
              doctor ? h('div', { className: 'dc-checks' },
                (doctor.checks || []).map((c) => h('div', { key: c.id, className: 'dc-item' },
                  h('span', { className: 'dc-state-dot', 'data-ok': c.ok ? '' : undefined, role: 'img', 'aria-label': c.ok ? '正常' : '有问题' }),
                  h('div', { className: 'dc-item-main' },
                    h('div', { className: 'dc-item-title' }, c.label),
                    h('div', { className: 'dc-item-sub' }, c.detail + (c.hint ? ' · ' + c.hint : '')),
                    c.command ? h('code', { className: 'dc-code' }, c.command) : null))))
                : h('div', { className: 'dc-empty' }, busy['doctor-check'] ? '体检中…' : '还没有体检结果'),
              !doctor ? null : h('div', { className: 'dc-row', style: { marginTop: '12px', flexWrap: 'wrap' } },
                h(Btn, { icon: 'save', kind: 'primary', disabled: busy['doctor-install'] || busy['doctor-check'] || busy['doctor-patch'], onClick: installDashscope }, busy['doctor-install'] ? '安装中（最多 3 分钟）…' : '安装 dashscope'),
                (doctor.checks || []).some((c) => c.id === 'yt-dlp' && !c.ok) ? h(Btn, { icon: 'save', disabled: busy.ytdlp, onClick: installYtdlp }, busy.ytdlp ? '安装 yt-dlp 中…' : '安装 yt-dlp') : null,
                h(Btn, { icon: 'link', disabled: busy['doctor-patch'] || busy['doctor-check'], onClick: patchQqbot }, busy['doctor-patch'] ? '打补丁中…' : '打 QQ 网关补丁'),
                h(Btn, { icon: 'refresh', disabled: busy['engines-repair'] || busy['doctor-check'], onClick: repairEngines }, busy['engines-repair'] ? '重新挂载中…' : '一键修复内置引擎'),
                h(Btn, { icon: 'save', disabled: busy['bili-setup'] || busy['doctor-check'], onClick: setupBili }, busy['bili-setup'] ? '配置中…' : '配置 B站 环境'))),
            h(Card, { title: '引擎 / 插件', sub: '引擎已内置；QQ 网关单独装' },
              h('div', { className: 'dc-checks' },
                [
                  engineRow('agent-md', 'dsh-agent-md · 项目人格 / QQ 绑定', Boolean(agent), '已加载', ''),
                  engineRow('bili-scroll', 'dsh-bili-scroll · B站 值班', Boolean(bili), '已加载', ''),
                  engineRow('world', 'dsh-world · QQ 专属记忆', Boolean(world), '已加载', ''),
                  engineRow('meme', 'dsh-meme · 表情包', Boolean(meme), meme ? 'v' + (meme.pluginVersion || '?') : (memeStatus === 'idle' || memeStatus === 'loading' ? '打开「表情包」页后检测' : '没装/没加载'), ''),
                  { id: 'storyboard', label: 'dsh-video-storyboard · 视频分镜', ok: Boolean(videoInfo && videoInfo.storyboard && videoInfo.storyboard.installed), detail: videoInfo && videoInfo.storyboard && videoInfo.storyboard.installed ? (videoInfo.storyboard.bundled ? '已内置 v' + videoInfo.storyboard.version : '已单独安装 v' + videoInfo.storyboard.version) : (videoInfo ? '没装' : '打开「B站」页后检测'), command: '' },
                  { id: 'qq', label: 'QQ 网关（companionQq）', ok: qqServiceOk, detail: mem && mem.qqService ? (mem.qqService.available ? '服务已提供' : '服务没提供') : '没检测到', command: 'dsh plugin --profile web add @tencent-connect/dsh-qqbot@latest' },
                  { id: 'qq-patch', label: 'QQ 网关补丁（companionQq / 语音）', ok: Boolean(mem && mem.qqbotPatch && mem.qqbotPatch.patched), detail: mem && mem.qqbotPatch ? (mem.qqbotPatch.patched ? '已打（' + (mem.qqbotPatch.version || '') + '）' : (mem.qqbotPatch.found ? (mem.qqbotPatch.error || '未打') : '没装 QQ 网关')) : '等待检测', command: '' },
                ].map((c) => h('div', { key: c.id, className: 'dc-item' },
                  h('span', { className: 'dc-state-dot', 'data-ok': c.ok ? '' : undefined, role: 'img', 'aria-label': c.ok ? '正常' : '有问题' }),
                  h('div', { className: 'dc-item-main' },
                    h('div', { className: 'dc-item-title' }, c.label),
                    h('div', { className: 'dc-item-sub' }, c.detail),
                    c.ok ? null : (c.command ? h('code', { className: 'dc-code' }, c.command) : null))))),
              h('div', { className: 'dc-note', style: { marginTop: '10px' } }, '人格、B站、记忆、表情包、视频分镜随本插件提供；QQ 网关单独安装，本插件会自动打补丁。'))) : null,

          tab === 'about' ? h('div', { className: 'dc-grid two' },
            h(Card, { title: 'dsh-chat-comprehension', sub: '把几套东西收成一个入口' },
              h('div', { className: 'dc-note', style: { lineHeight: '1.9' } },
                '局部人格来自 dsh-agent-md；B站 值班来自 dsh-bili-scroll；记忆来自 dsh-world；表情包来自 dsh-meme；视频分镜来自 dsh-video-storyboard（SAOS-3624）；QQ 网关来自 @tencent-connect/dsh-qqbot；本地语音用通义 Qwen3-TTS（qwen-tts）；QQ 语音编码用 silk-wasm。',
                h('br'), '本插件只做聚合与界面，各引擎的许可与版权归各自作者所有；本插件以 MIT 发布。'),
              h('div', { className: 'dc-row', style: { marginTop: '12px' } }, h(Badge, null, mem && mem.version ? 'v' + mem.version : 'v0.5.0'), h(Badge, null, 'MIT'))),
            h(Card, { title: '发布方式', sub: '装一次就好' },
              h('div', { className: 'dc-note', style: { lineHeight: '1.9' } },
                '发布到 npm 后：', h('br'), h('code', null, 'dsh plugin --profile web add dsh-chat-comprehension'), h('br'),
                '这只装这一层界面；人格、B站、记忆、表情包、视频分镜、QQ 网关这些引擎是可选的独立插件，不会自动装上，缺哪个看「环境」页的命令。', h('br'),
                '装好之后第一次打开这个页面时按提示扫码登录 B站、扫码绑定 QQ 机器人。'))) : null),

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
      const style = document.createElement('style')
      style.setAttribute('data-plugin-css', 'dsh-chat-comprehension')
      style.textContent = CSS
      document.head.appendChild(style)
      ctx.effect(() => () => style.remove(), 'dsh-chat-comprehension: styles')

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
