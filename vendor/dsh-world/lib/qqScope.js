import { readFileSync, statSync } from 'node:fs';
let cache = { file: '', mtime: -1, sessions: new Set(), current: '' };
function snapshot(file) {
    if (!file)
        return { file: '', mtime: -1, sessions: new Set(), current: '' };
    try {
        const info = statSync(file);
        if (cache.file === file && cache.mtime === info.mtimeMs)
            return cache;
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        const sessions = new Set(Array.isArray(raw?.sessions) ? raw.sessions.filter((id) => typeof id === 'string' && id !== '') : []);
        const current = typeof raw?.current === 'string' ? raw.current : '';
        cache = { file, mtime: info.mtimeMs, sessions, current };
        return cache;
    }
    catch {
        return { file, mtime: -1, sessions: new Set(), current: '' };
    }
}
/** Every conversation whose messages belong to this world's memory (current + the earlier QQ conversations). */
export function qqScopeSessions(file) {
    return snapshot(file).sessions;
}
/**
 * The one conversation the QQ gateway is bound to right now. Only this session receives the memory block;
 * the earlier conversations in `sessions` are archive sources, never injection targets.
 */
export function qqScopeCurrent(file) {
    return snapshot(file).current;
}
/** Whether this session is one of the QQ-bound conversations (the current one and its predecessors). */
export function inQqScope(sessionId, file) {
    return qqScopeSessions(file).has(String(sessionId));
}
/** Whether this session is the conversation QQ currently speaks through. */
export function isQqCurrent(sessionId, file) {
    const current = qqScopeCurrent(file);
    return current !== '' && current === String(sessionId);
}
