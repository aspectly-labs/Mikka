import type { PoolClient } from 'pg'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns, bots } from '../db/schema'
import { publishLiveTargets } from './publish'
import { LIVE_ID, type LiveInvalidation } from '@mikka/protocol/live'
import { coordinatorSessionScope } from './coordinator-session'
import type { LiveScope } from './scope'

const dialect = new PgDialect()
type Database = Pick<PoolClient, 'query'>
type Target = { scope: LiveScope; events: LiveInvalidation[] }

/** A bot chat is private to its owner within the bot's persisted tenant.
 * Recheck membership when delivering; an owner-wide home channel must never
 * receive a different workspace's bot IDs. Neither key carries a message. */
export async function botChatTargets(database: Database, workspaceDatabase: Database, ownerId: string, botId: string | null, list = true): Promise<Target[]> {
  if (!botId || !LIVE_ID.test(botId)) return []
  const scope = await coordinatorSessionScope(database, workspaceDatabase, ownerId, botId)
  if (!scope) return []
  const events: LiveInvalidation[] = list ? [{ kind: 'bot_chat_list', id: scope.workspaceId }] : []
  events.push({ kind: 'bot_chat', id: botId })
  return events.length ? [{ scope, events }] : []
}

/** A run's state shows on its cards in its own bot's chat, for the run's owner only. */
export async function runBotChatTargets(database: Database, workspaceDatabase: Database, runId: string): Promise<Target[]> {
  const stmt = dialect.sqlToQuery(sql`SELECT r."userId",r."botId" FROM ${agentRuns} r JOIN ${bots} b ON b.id=r."botId"
     WHERE r.id=${runId} AND r."workspaceId"=b."workspaceId" AND r."userId"=b."ownerId"`)
  const { rows: [run] } = await database.query<{ userId: string; botId: string | null }>(stmt.sql, stmt.params)
  return run?.botId ? botChatTargets(database, workspaceDatabase, run.userId, run.botId, false) : []
}

/** A committed message, inbox event or turn state in one chat: its bot list row and the open chat re-read. */
export const botChatChanged = (executor: object, ownerId: string, botId: string | null) => publishLiveTargets(executor, `chat:${ownerId}:${botId ?? ''}`, (database, workspace) => botChatTargets(database, workspace, ownerId, botId))
/** A run's state changed: the chat that cites it re-reads; its list rows are runListChanged's. */
export const runBotChatChanged = (executor: object, runId: string) => publishLiveTargets(executor, `chat:run:${runId}`, (database, workspace) => runBotChatTargets(database, workspace, runId))
