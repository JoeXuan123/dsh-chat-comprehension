import type { IncomingMessage, ServerResponse } from 'node:http';

export interface JsonResult { status: number; body: unknown; headers?: Record<string, string> }

/** The request body as text, or undefined past `limit` bytes (drains up to 4x limit before destroying). */
export async function readBody(req: IncomingMessage, limit: number): Promise<string | undefined> {
  const chunks: Buffer[] = []; let size = 0;
  const maxDrain = Math.max(limit * 4, limit + 65536);
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size <= limit) chunks.push(buffer);
    else if (size > maxDrain) {
      try { req.destroy(); } catch { /* ignore */ }
      return undefined;
    }
  }
  return size > limit ? undefined : Buffer.concat(chunks).toString('utf8');
}
/** DSH 0.3.0+ passes `peer` with `principal.kind`; DSH 0.2.x leaves `peer` undefined (local-only). */
export function isOwnerPeer(peer?: unknown): boolean {
  if (!peer || typeof peer !== 'object') return true;
  const principal = (peer as { principal?: { kind?: unknown } }).principal;
  const kind = principal && typeof principal.kind === 'string' ? principal.kind : '';
  return kind === '' || kind === 'owner';
}
/** The parsed JSON object of a body, or undefined when it is not one. */
export function jsonObject(raw: string | undefined): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined;
  try { const value = JSON.parse(raw); return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined; } catch { return undefined; }
}
/** JSON, never cached, no CORS headers. */
export function sendJson(res: ServerResponse, result: JsonResult): void {
  res.writeHead(result.status, { ...result.headers, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(result.body));
}
const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]'];
/**
 * Whether DSH is reached by a name its owner knows: this machine, or one listed in `allowedHosts` (a LAN
 * address or domain behind a reverse proxy). A page of another site that has its name resolve to this machine
 * (DNS rebinding) is same-origin to the browser but still sends its own name here, so it is refused.
 */
export function knownHost(host: string | undefined, allowed: readonly string[] = []): boolean {
  const name = host?.replace(/:\d+$/, '').toLowerCase();
  return name !== undefined && [...LOOPBACK, ...allowed.map(entry => entry.toLowerCase())].includes(name);
}
