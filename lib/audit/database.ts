import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { pool } from '@/lib/db'
import { workspacePool } from '@/lib/workspace-db'
import { WorkspaceError } from '@/lib/workspace-access'

export const auditDatabases = () => ({ main: pool, workspace: workspacePool })

/** Hold the workspace lock through the caller's app commit and any export receipt. */
export async function withAuditDatabases<T>(database: { main: Pool; workspace: Pool }, work: (ws: PoolClient, app: PoolClient) => Promise<T>) {
  const ws = await database.workspace.connect()
  let app: PoolClient | undefined
  let rollback: PromiseSettledResult<unknown>[] = []
  try {
    app = await database.main.connect()
    await ws.query('BEGIN')
    const result = await work(ws, app)
    await ws.query('COMMIT')
    return result
  } catch (error) {
    if (app) rollback = await Promise.allSettled([app.query('ROLLBACK'), ws.query('ROLLBACK')])
    throw error
  } finally {
    app?.release(rollback[0]?.status === 'rejected')
    ws.release(rollback[1]?.status === 'rejected')
  }
}

export async function requireAuditAdmin(tx: PoolClient, actorId: string, workspaceId: string) {
  const row = (await tx.query<{ name: string }>(`SELECT m.name FROM mikka_workspaces w JOIN mikka_workspace_members m ON m."workspaceId"=w.id
    WHERE w.id=$1 AND m."userId"=$2 AND m.status='active' AND m.role='admin' FOR SHARE OF w,m`, [workspaceId, actorId])).rows[0]
  if (!row) throw new WorkspaceError('workspaceAccessDenied')
  return row
}
