import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { PoolClient } from 'pg'
import { bots, factoryTasks, issues, threads } from '@/lib/db/schema'
import { hasCommitEffect } from '../db/commit-effects'
import { afterLiveCommit, publishLiveTargets, sendLiveTargets } from './publish'
import { databaseCommitScope } from '../db/commit-effects'
import { batchStreamInvalidation } from './stream-batch'
import { workspaceScopes } from './lists'
import { liveGatewayConfig } from './scope'
import type { LiveInvalidation } from '@mikka/protocol/live'
import { armDueTimerAfterCommit } from '@/lib/due-timer'
import { runtimeEnv } from '@/lib/env/server'

const dialect = new PgDialect()
type TaskIdentity = { id: string; userId: string; issueId: string | null }

type Database = Pick<PoolClient, 'query'>

/** Factory, its task/thread and its Bot stay inside the same immutable tenant. */
export async function factoryLiveScopes(database: Database, workspaceDatabase: Database, taskId: string, ownerId: string | null) {
  const query = dialect.sqlToQuery(sql`SELECT t."userId",t."issueId",t."botId",th.id AS "threadId",
        CASE WHEN t."issueId" IS NOT NULL THEN i."workspaceId" ELSE th.workspace_id END AS "workspaceId",
        b."workspaceId" AS "botWorkspaceId"
      FROM ${factoryTasks} t
      LEFT JOIN ${issues} i ON i.id=t."issueId" AND i."ownershipState"='bound' AND t."workspaceId"=i."workspaceId"
      LEFT JOIN ${threads} th ON th.id=t."threadId" AND th.owner_id=t."userId" AND t."workspaceId"=th.workspace_id
        AND th.archived_at IS NULL AND th.bot_id IS NOT DISTINCT FROM t."botId"
      LEFT JOIN ${bots} b ON b.id=t."botId" AND b."ownerId"=t."userId"
        AND (t."issueId" IS NOT NULL OR b."archivedAt" IS NULL)
      WHERE t.id=${taskId}
        AND (i.id IS NOT NULL OR (t."issueId" IS NULL AND th.id IS NOT NULL))
        AND (${ownerId}::text IS NULL OR t."userId"=${ownerId})`)
  const { rows: [source] } = await database.query<{ userId: string; issueId: string | null; threadId: string | null; botId: string | null; workspaceId: string | null; botWorkspaceId: string | null }>(
    query.sql,
    query.params,
  )
  if (!source?.workspaceId || (source.botId && source.botWorkspaceId !== source.workspaceId)) return null
  const [scope] = await workspaceScopes(workspaceDatabase, source.workspaceId, [source.userId])
  return scope ? { task: scope, issue: source.issueId ? scope : null, issueId: source.issueId, threadId: source.threadId } : null
}

export async function factoryLiveTargets(database: Database, workspaceDatabase: Database, taskId: string, ownerId: string | null) {
  const scopes = await factoryLiveScopes(database, workspaceDatabase, taskId, ownerId)
  if (!scopes) return []
  const events: LiveInvalidation[] = scopes.issueId
    ? [{ kind: 'factory_task', id: taskId }, { kind: 'factory_issue', id: scopes.issueId }]
    : [{ kind: 'factory_task', id: taskId }]
  // A Foreman can ask a question before there is a run to emit a panel event.
  if (!scopes.issueId && scopes.threadId) events.push({ kind: 'thread', id: scopes.threadId })
  return [{ scope: scopes.task, events }]
}

/** Registration adds no SQL or network dependency to a business transaction. */
export async function factoryChanged(tx: PoolClient, { id, userId, issueId }: TaskIdentity) {
  // The Factory watchdog's due time moves with every task write (#1212).
  armDueTimerAfterCommit(tx, 'run-recovery')
  if (!liveGatewayConfig(runtimeEnv())) return
  const key = `factory_task:${id}`
  if (hasCommitEffect(tx, key)) return
  if (issueId != null) await (await import('./project-map')).projectMapIssueChanged(tx, issueId)
  await directTaskChanged(tx, id, userId)
}

// Native thread attempts are driven by the execution, outside the issue watchdog.
export function directTaskChanged(tx: object, id: string, userId: string) {
  return publishLiveTargets(tx, `factory_task:${id}`, (database, workspace) => factoryLiveTargets(database, workspace, id, userId))
}

/** Incremental Eve Foreman text/reasoning deltas push a coalesced thread invalidation (zero polling). */
export function foremanStreamChanged(tx: object, threadId: string, ownerId: string, workspaceId: string) {
  if (!liveGatewayConfig(runtimeEnv())) return
  const databaseScope = databaseCommitScope(tx)
  return afterLiveCommit(tx, `foreman-stream:${threadId}`, (database, workspace) =>
    batchStreamInvalidation(databaseScope, `foreman:${threadId}`, async () => {
      const [scope] = await workspaceScopes(workspace, workspaceId, [ownerId])
      if (!scope) return
      await sendLiveTargets(database, [{ scope, events: [{ kind: 'thread', id: threadId }] }])
    }))
}

/** For provider outcomes and verified webhooks whose UPDATE is already autocommitted. */
export async function factoryCommitted(taskId: string) {
  if (!liveGatewayConfig(runtimeEnv())) return
  const { scheduleLive } = await import('./notify')
  const { pool } = await import('../db/request-scope')
  scheduleLive(async () => {
    const { workspacePool } = await import('../workspace-db')
    await sendLiveTargets(pool, await factoryLiveTargets(pool, workspacePool, taskId, null))
  })
  await (await import('./project-map')).projectMapTaskChanged(pool, taskId)
}
