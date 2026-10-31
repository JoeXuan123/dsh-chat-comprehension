import { existsSync, realpathSync } from 'node:fs';
import { inQqScope } from "./qqScope.js";
export const validArchiveScope = (value) => value === 'home' || value === 'workspace';
/** Workspace membership comes from the host, never a preset or a display name. */
export function createArchiveSelection(ctx, scope, isHome, roomDir, qq = {}) {
    return id => {
        // The QQ binding owns the memory: only the conversations it bound read and write this world.
        if (qq.scope === 'qq')
            return inQqScope(id, qq.sessionsFile);
        if (scope === 'home')
            return isHome(id);
        const registry = ctx.get('workspaceRegistry');
        if (!registry)
            throw new Error('工作区归档需要宿主工作区服务');
        const workspaces = registry.list();
        const room = workspaces.find(workspace => workspace.sessionIds.some(isHome))
            ?? workspaces.find(workspace => workspace.path === (existsSync(roomDir) ? realpathSync(roomDir) : roomDir));
        return room?.sessionIds.includes(id) ?? false;
    };
}
