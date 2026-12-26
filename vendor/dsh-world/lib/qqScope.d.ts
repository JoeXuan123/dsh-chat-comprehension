/** Every conversation whose messages belong to this world's memory (all QQ chats, current + earlier). */
export declare function qqScopeSessions(file: string | undefined): ReadonlySet<string>;
/** The conversations QQ currently speaks through — one per QQ chat. */
export declare function qqScopeCurrents(file: string | undefined): ReadonlySet<string>;
/** Kept for callers that expect one current: the first group's current ('' when none). */
export declare function qqScopeCurrent(file: string | undefined): string;
/** Whether this session is one of the QQ-bound conversations (any chat, current or earlier). */
export declare function inQqScope(sessionId: string, file: string | undefined): boolean;
/** Whether this session is the conversation some QQ chat currently speaks through. */
export declare function isQqCurrent(sessionId: string, file: string | undefined): boolean;
/**
 * The conversations whose memory this session may read: its own QQ chat's group only.
 * A session outside every group reads nothing (empty set).
 */
export declare function qqGroupOf(sessionId: string, file: string | undefined): ReadonlySet<string>;
/** Which QQ chat (peerKey) this session belongs to; '' when none. */
export declare function qqPeerOf(sessionId: string, file: string | undefined): string;
