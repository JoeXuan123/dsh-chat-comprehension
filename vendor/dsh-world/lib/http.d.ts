import type { IncomingMessage, ServerResponse } from 'node:http';
export interface JsonResult {
    status: number;
    body: unknown;
    headers?: Record<string, string>;
}
/** The request body as text, or undefined past `limit` bytes (drains up to 4x limit before destroying). */
export declare function readBody(req: IncomingMessage, limit: number): Promise<string | undefined>;
/** DSH 0.3.0+ passes `peer` with `principal.kind`; DSH 0.2.x leaves `peer` undefined (local-only). */
export declare function isOwnerPeer(peer?: unknown): boolean;
/** The parsed JSON object of a body, or undefined when it is not one. */
export declare function jsonObject(raw: string | undefined): Record<string, unknown> | undefined;
/** JSON, never cached, no CORS headers. */
export declare function sendJson(res: ServerResponse, result: JsonResult): void;
/**
 * Whether DSH is reached by a name its owner knows: this machine, or one listed in `allowedHosts` (a LAN
 * address or domain behind a reverse proxy). A page of another site that has its name resolve to this machine
 * (DNS rebinding) is same-origin to the browser but still sends its own name here, so it is refused.
 */
export declare function knownHost(host: string | undefined, allowed?: readonly string[]): boolean;
