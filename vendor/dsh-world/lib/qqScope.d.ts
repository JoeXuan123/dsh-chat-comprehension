/** Every conversation whose messages belong to this world's memory (current + the earlier QQ conversations). */
export declare function qqScopeSessions(file: string | undefined): ReadonlySet<string>;
/**
 * The one conversation the QQ gateway is bound to right now. Only this session receives the memory block;
 * the earlier conversations in `sessions` are archive sources, never injection targets.
 */
export declare function qqScopeCurrent(file: string | undefined): string;
/** Whether this session is one of the QQ-bound conversations (the current one and its predecessors). */
export declare function inQqScope(sessionId: string, file: string | undefined): boolean;
/** Whether this session is the conversation QQ currently speaks through. */
export declare function isQqCurrent(sessionId: string, file: string | undefined): boolean;
