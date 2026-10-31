import { existsSync, realpathSync } from 'node:fs';
import type { Context } from '@deepseek-ai/cordis';
import { inQqScope } from './qqScope.ts';

export type MemoryArchiveScope = 'home' | 'workspace';
export const validArchiveScope = (value: unknown): value is MemoryArchiveScope => value === 'home' || value === 'workspace';

/** Workspace membership comes from the host, never a preset or a display name. */
export function createArchiveSelection(
  ctx: Context,
  scope: MemoryArchiveScope,
  isHome: (id: string) => boolean,
  roomDir: string,
  qq: { readonly scope?: string; readonly sessionsFile?: string } = {},
): (id: string) => boolean {
  return id => {
    // The QQ binding owns the memory: only the conversations it bound read and write this world.
    if (qq.scope === 'qq') return inQqScope(id, qq.sessionsFile);
    if (scope === 'home') return isHome(id);
    const registry = ctx.get('workspaceRegistry') as { list(): { path: string; sessionIds: readonly string[] }[] } | undefined;
    if (!registry) throw new Error('工作区归档需要宿主工作区服务');
    const workspaces = registry.list();
    const room = workspaces.find(workspace => workspace.sessionIds.some(isHome))
      ?? workspaces.find(workspace => workspace.path === (existsSync(roomDir) ? realpathSync(roomDir) : roomDir));
    return room?.sessionIds.includes(id) ?? false;
  };
}
