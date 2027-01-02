import type { PoolClient } from 'pg'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { bots } from '../db/schema'
import { publishLiveTargets } from './publish'
import type { LiveScope } from './scope'

const dialect = new PgDialect()
type Database = Pick<PoolClient, 'query'>

/** The authenticated actor owns this persisted Bot; the browser's active
 * workspace and the member who triggered a reply cannot choose its channel. */
export async function coordinatorSessionScope(database: Database, workspaceDatabase: Database, ownerId: string, botId: string): Promise<LiveScope | null> {
  const stmt = dialect.sqlToQuery(sql`SELECT "workspaceId" FROM ${bots} WHERE id=${botId} AND "ownerId"=${ownerId}`)
  const { rows: [bot] } = await database.query<{ workspaceId: string }>(stmt.sql, stmt.params)
  if (!bot) return null
  const member = await workspaceDatabase.query(
    `SELECT 1 FROM mikka_workspace_members m JOIN mikka_workspaces w ON w.id=m."workspaceId"
     WHERE w.id=$1 AND m."userId"=$2 AND m.status='active'
       AND (w.kind='team' OR (w.kind='personal' AND w."userId"=$2))`, [bot.workspaceId, ownerId],
  )
  return member.rowCount ? { ownerId, workspaceId: bot.workspaceId } : null
}

/** Register on the actual outer transaction, including Drizzle savepoints.
 * No scope read or network request extends the business transaction. */
export async function coordinatorSessionChanged(executor: object, ownerId: string, botId: string | null) {
  if (!botId) return
  return publishLiveTargets(executor, `coordinator_session:${ownerId}:${botId}`, async (database, workspace) => {
    const scope = await coordinatorSessionScope(database, workspace, ownerId, botId)
    return scope ? [{ scope, events: [{ kind: 'coordinator_session', id: botId }] }] : []
  })
}
