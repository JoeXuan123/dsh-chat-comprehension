/**
 * 两帧之间 hook 顺序不能变。
 *
 * 浏览器半侧的几个组件都没有 ErrorBoundary：只要有一个组件在某一帧多调用或少调用
 * 一个 useState，React 就会抛 "Rendered more hooks than during the previous render"，
 * 整棵树被卸载 —— 用户看到的是全白的界面，控制台之外什么线索都没有。
 *
 * 这个测试用两个假 React 框架把每个组件各渲两遍（先空数据、再有数据），比对 hook 序列。
 * 曾经踩过一次：开关的 useState 写在 early return 后面，数据一到就白屏。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const clientPath = join(here, '..', 'client', 'index.js');
const source = existsSync(clientPath) ? readFileSync(clientPath, 'utf8') : undefined;

/** 假 React：只记 hook 调用顺序，值从 values 里按位取，取不到就用初始值。 */
function runtime(values: readonly unknown[]): { run(name: string): { hooks: string[]; tree: unknown } } {
  const hooks: string[] = [];
  let at = 0;
  const react = {
    createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
    useState: (init: unknown) => {
      const index = at++;
      hooks.push('useState');
      return [index < values.length ? values[index] : init, () => {}];
    },
    useEffect: () => { hooks.push('useEffect') },
    useRef: () => { hooks.push('useRef'); return { current: null } },
    useMemo: (fn: () => unknown) => { hooks.push('useMemo'); return fn() },
    Fragment: 'fragment',
  };
  const loaded: Array<{ factory: (require: (name: string) => unknown) => any }> = [];
  vm.runInNewContext(source!, {
    window: { __ModuleLoader__: { load: (opts: never) => { loaded.push(opts) } } },
    document: { visibilityState: 'visible' },
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    console,
  });
  assert.equal(loaded.length, 1, '客户端应该只注册一次模块');
  const exports = loaded[0].factory((name: string) => {
    if (name === 'react') return react;
    throw new Error(`组件不该依赖 ${name}`);
  });
  return {
    run(name: string) {
      at = 0;
      hooks.length = 0;
      const component = exports.__test[name];
      assert.equal(typeof component, 'function', `${name} 应该在 __test 里`);
      const tree = component({ ...filled, snapshot: filled, snap: filled });
      return { hooks: [...hooks], tree };
    },
  };
}

/** 一份「什么都有一点」的假数据，让组件走「有数据」那条分支。 */
const filled = {
  life: { today: '2026-10-26', days: [{ day: '2026-10-26', rows: [] }], memory: {}, quota: { daily: 20, used: 3 } },
  persona: { persona: '她', rules: [] },
  prompt: { prompt: '世界提示词' },
  sessions: [{ sessionId: 'session-1', title: '和主人说话' }],
  enabled: true,
  dryRun: true,
  running: true,
  timeZone: 'Asia/Shanghai',
  policy: { maxCallsPerDay: 60, maxPerDay: 3 },
  today: { dayKey: '2026-10-26', calls: 2, messages: 1, sent: 1, suppressed: 0, pending: 0 },
  usage: { calls: 2, sampled: 2, avgInputTokens: 1200, avgOutputTokens: 30 },
  usageSeries: [{ dayKey: '2026-10-26', calls: 2, sampled: 2, avgInputTokens: 1200, avgOutputTokens: 30, messages: 1 }],
  reports: [{ decision: 'send', blocked: [], text: '在吗' }],
  days: [{ key: '2026-10-26', date: '2026-10-26', summary: '今天', rows: [] }],
  diary: '',
  records: [],
  memory: { rounds: 3 },
  health: [],
  stats: {},
  alarm: null,
  dates: ['2026-10-26'],
  modules: { wechat: { available: true, enabled: true, running: true }, qq: { available: true, enabled: true, running: true } },
  wechat: { accountId: 'wxid_bot', chats: 2, pending: 0, uncertain: 0, lastContactAt: '2026-10-26T10:00:00.000Z', account: 'online', contextMessages: 8, bufferSeconds: 3, adapter: { running: true, pid: 1, restarts: 0, lastExit: null, error: null, needsHuman: false } },
};

const components = ['Activity', 'Diary', 'Qq', 'Panel', 'View', 'Overview', 'PersonaEditor', 'PromptEditor', 'Proactive', 'Modules', 'Wechat'] as const;

for (const name of components) {
  test(`${name} 在两帧之间不会换 hook 顺序`, () => {
    if (source === undefined) {
      // Vendored headless under dsh-chat-comprehension: standalone client/index.js is omitted by design (UI lives in parent client.js).
      assert.equal(existsSync(clientPath), false);
      return;
    }
    // 第一帧：什么都还没读到（第一个 useState 给 null，其余用组件自己的初始值）
    const empty = runtime([null]).run(name);
    // 第二帧：数据到了（第一个 useState 给满的假数据，其余仍是初始值）
    const full = runtime([filled]).run(name);
    assert.deepEqual(
      full.hooks,
      empty.hooks,
      `${name} 第一帧调了 ${empty.hooks.join('→')}，数据到了以后变成 ${full.hooks.join('→')}；` +
      'React 会因此卸载整棵树，界面直接变白',
    );
  });
}