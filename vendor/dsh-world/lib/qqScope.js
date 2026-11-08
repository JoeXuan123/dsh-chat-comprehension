import { readFileSync, statSync } from 'node:fs';
/**
 * QQ 作用域的会话清单（dsh-agent-md 写、这里读）。
 *
 * v2（2026-11-08）：按 QQ 聊天分组 —— `{ version: 2, peers: { <peerKey>: { current, sessions } } }`。
 * 私聊和每个群各是一组：每组的 current 只读到**本组** sessions 的记忆，互不串。
 * v1（`{ current, sessions }`）照旧能读，当成一组 `legacy`。
 */
const empty = (file) => ({ file, mtime: -1, groups: new Map(), bySession: new Map(), currents: new Set(), all: new Set() });
let cache = empty('');
const ids = (list) => (Array.isArray(list) ? list.filter((id) => typeof id === 'string' && id !== '') : []);
function snapshot(file) {
    if (!file)
        return empty('');
    try {
        const info = statSync(file);
        if (cache.file === file && cache.mtime === info.mtimeMs)
            return cache;
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        const next = empty(file);
        next.mtime = info.mtimeMs;
        const add = (peer, current, sessions) => {
            const set = new Set(ids(sessions));
            if (typeof current === 'string' && current !== '')
                set.add(current);
            const group = { peer, current: typeof current === 'string' ? current : '', sessions: set };
            next.groups.set(peer, group);
            for (const id of set) {
                next.all.add(id);
                if (!next.bySession.has(id))
                    next.bySession.set(id, group);
            }
            if (group.current !== '') {
                next.currents.add(group.current);
                next.bySession.set(group.current, group);
            }
        };
        if (raw && typeof raw.peers === 'object' && raw.peers !== null) {
            for (const [peer, row] of Object.entries(raw.peers))
                if (row && typeof row === 'object')
                    add(peer, row.current, row.sessions);
        }
        else if (raw && typeof raw === 'object') {
            add('legacy', raw.current, raw.sessions);
        }
        cache = next;
        return cache;
    }
    catch {
        return empty(file);
    }
}
/** Every conversation whose messages belong to this world's memory (all QQ chats, current + earlier). */
export function qqScopeSessions(file) {
    return snapshot(file).all;
}
/** The conversations QQ currently speaks through — one per QQ chat. */
export function qqScopeCurrents(file) {
    return snapshot(file).currents;
}
/** Kept for callers that expect one current: the first group's current ('' when none). */
export function qqScopeCurrent(file) {
    for (const id of snapshot(file).currents)
        return id;
    return '';
}
/** Whether this session is one of the QQ-bound conversations (any chat, current or earlier). */
export function inQqScope(sessionId, file) {
    return qqScopeSessions(file).has(String(sessionId));
}
/** Whether this session is the conversation some QQ chat currently speaks through. */
export function isQqCurrent(sessionId, file) {
    return snapshot(file).currents.has(String(sessionId));
}
/**
 * The conversations whose memory this session may read: its own QQ chat's group only.
 * A session outside every group reads nothing (empty set).
 */
export function qqGroupOf(sessionId, file) {
    const group = snapshot(file).bySession.get(String(sessionId));
    return group ? group.sessions : new Set();
}
/** Which QQ chat (peerKey) this session belongs to; '' when none. */
export function qqPeerOf(sessionId, file) {
    const group = snapshot(file).bySession.get(String(sessionId));
    return group ? group.peer : '';
}
