import { RouteResponse } from '@/lib/server-runtime/server'
import type { ApiSession } from '@/lib/api-auth'
import { pool } from '@/lib/db'
import { workspacePool } from '@/lib/workspace-db'
import { factoryLiveScopes } from '@/lib/live/factory'
import { factoryHumanStore } from './server'
import { handleFactoryTaskView } from './http'
import type { FactoryTaskReader } from './task-view'
import { factoryHumanWorkspaceResponse } from './workspace-http'

export function serveFactoryTaskView(read: FactoryTaskReader, taskId: string, session: ApiSession) {
  return factoryHumanWorkspaceResponse(session.user, async () => {
    const result = await handleFactoryTaskView(read, pool, factoryHumanStore, { userId: session.user.id, taskId })
    let liveWorkspaceId: string | null = null
    if (result.status === 200) {
      try { liveWorkspaceId = (await factoryLiveScopes(pool, workspacePool, taskId, session.user.id))?.task.workspaceId ?? null }
      catch { console.warn('[live] Factory task scope unavailable') }
    }
    return RouteResponse.json(result.status === 200 ? { ...result.body, liveWorkspaceId } : result.body,
      { status: result.status, headers: { 'Cache-Control': 'private, no-store' } })
  })
}
