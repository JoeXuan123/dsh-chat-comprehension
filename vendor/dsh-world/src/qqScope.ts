import { readFileSync, statSync } from 'node:fs';

/**
 * The sessions this world is allowed to remember and speak into, written by dsh-agent-md when it
 * binds a conversation to the QQ gateway. `scope: 'qq'` makes the memory line follow that binding
 * instead of the host preset or workspace: the current bound conversation reads what the earlier
 * QQ conversations wrote, and no other conversation is injected or archived.
 *
 * The file shape is `{ "version": 1, "sessions": ["session-…", "…"], "updatedAt": "…" }`.
 */
interface Snapshot { file: string; mtime: number; sessions: ReadonlySet<string>; current: string }
let cache: Snapshot = { file: '', mtime: -1, sessions: new Set(), current: '' };

function snapshot(file: string | undefined): Snapshot {
  if (!file) return { file: '', mtime: -1, sessions: new Set(), current: '' };
  try {
    const info = statSync(file);
    if (cache.file === file && cache.mtime === info.mtimeMs) return cache;
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { sessions?: unknown; current?: unknown };
    const sessions = new Set(Array.isArray(raw?.sessions) ? raw.sessions.filter((id): id is string => typeof id === 'string' && id !== '') : []);
    const current = typeof raw?.current === 'string' ? raw.current : '';
    cache = { file, mtime: info.mtimeMs, sessions, current };
    return cache;
  } catch {
    return { file, mtime: -1, sessions: new Set(), current: '' };
  }
}

/** Every conversation whose messages belong to this world's memory (current + the earlier QQ conversations). */
export function qqScopeSessions(file: string | undefined): ReadonlySet<string> {
  return snapshot(file).sessions;
}

/**
 * The one conversation the QQ gateway is bound to right now. Only this session receives the memory block;
 * the earlier conversations in `sessions` are archive sources, never injection targets.
 */
export function qqScopeCurrent(file: string | undefined): string {
  return snapshot(file).current;
}

/** Whether this session is one of the QQ-bound conversations (the current one and its predecessors). */
export function inQqScope(sessionId: string, file: string | undefined): boolean {
  return qqScopeSessions(file).has(String(sessionId));
}

/** Whether this session is the conversation QQ currently speaks through. */
export function isQqCurrent(sessionId: string, file: string | undefined): boolean {
  const current = qqScopeCurrent(file);
  return current !== '' && current === String(sessionId);
}
