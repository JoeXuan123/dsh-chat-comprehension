import { readFileSync, statSync } from 'node:fs';

/**
 * QQ 作用域的会话清单（dsh-agent-md 写、这里读）。
 *
 * v2（2026-11-08）：按 QQ 聊天分组 —— `{ version: 2, peers: { <peerKey>: { current, sessions } } }`。
 * 私聊和每个群各是一组：每组的 current 只读到**本组** sessions 的记忆，互不串。
 * v1（`{ current, sessions }`）照旧能读，当成一组 `legacy`。
 */
interface PeerGroup { peer: string; current: string; sessions: Set<string> }
interface Snapshot {
  file: string;
  mtime: number;
  groups: Map<string, PeerGroup>;
  bySession: Map<string, PeerGroup>;
  currents: Set<string>;
  all: Set<string>;
}
const empty = (file: string): Snapshot => ({ file, mtime: -1, groups: new Map(), bySession: new Map(), currents: new Set(), all: new Set() });
let cache: Snapshot = empty('');
const ids = (list: unknown): string[] => (Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string' && id !== '') : []);

function snapshot(file: string | undefined): Snapshot {
  if (!file) return empty('');
  try {
    const info = statSync(file);
    if (cache.file === file && cache.mtime === info.mtimeMs) return cache;
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { peers?: unknown; current?: unknown; sessions?: unknown };
    const next = empty(file);
    next.mtime = info.mtimeMs;
    const add = (peer: string, current: unknown, sessions: unknown): void => {
      const set = new Set(ids(sessions));
      const cur = typeof current === 'string' ? current : '';
      if (cur !== '') set.add(cur);
      const group: PeerGroup = { peer, current: cur, sessions: set };
      next.groups.set(peer, group);
      for (const id of set) {
        next.all.add(id);
        if (!next.bySession.has(id)) next.bySession.set(id, group);
      }
      if (group.current !== '') {
        next.currents.add(group.current);
        next.bySession.set(group.current, group);
      }
    };
    if (raw && typeof raw.peers === 'object' && raw.peers !== null) {
      for (const [peer, row] of Object.entries(raw.peers as Record<string, unknown>)) {
        if (row && typeof row === 'object') {
          const entry = row as { current?: unknown; sessions?: unknown };
          add(peer, entry.current, entry.sessions);
        }
      }
    } else if (raw && typeof raw === 'object') {
      add('legacy', raw.current, raw.sessions);
    }
    cache = next;
    return cache;
  } catch {
    return empty(file);
  }
}

/** Every conversation whose messages belong to this world's memory (all QQ chats, current + earlier). */
export function qqScopeSessions(file: string | undefined): ReadonlySet<string> {
  return snapshot(file).all;
}

/** The conversations QQ currently speaks through — one per QQ chat. */
export function qqScopeCurrents(file: string | undefined): ReadonlySet<string> {
  return snapshot(file).currents;
}

/** Kept for callers that expect one current: the first group's current ('' when none). */
export function qqScopeCurrent(file: string | undefined): string {
  for (const id of snapshot(file).currents) return id;
  return '';
}

/** Whether this session is one of the QQ-bound conversations (any chat, current or earlier). */
export function inQqScope(sessionId: string, file: string | undefined): boolean {
  return qqScopeSessions(file).has(String(sessionId));
}

/** Whether this session is the conversation some QQ chat currently speaks through. */
export function isQqCurrent(sessionId: string, file: string | undefined): boolean {
  return snapshot(file).currents.has(String(sessionId));
}

/**
 * The conversations whose memory this session may read: its own QQ chat's group only.
 * A session outside every group reads nothing (empty set).
 */
export function qqGroupOf(sessionId: string, file: string | undefined): ReadonlySet<string> {
  const group = snapshot(file).bySession.get(String(sessionId));
  return group ? group.sessions : new Set();
}

/** Which QQ chat (peerKey) this session belongs to; '' when none. */
export function qqPeerOf(sessionId: string, file: string | undefined): string {
  const group = snapshot(file).bySession.get(String(sessionId));
  return group ? group.peer : '';
}
