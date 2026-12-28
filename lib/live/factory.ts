import type { PoolClient } from 'pg'
import { hasCommitEffect } from '../db/commit-effects'
import { publishLiveTargets, sendLiveTargets } from './publish'
import { workspaceScopes } from './lists'
import { liveGatewayConfig } from './scope'
import type { LiveInvalidation } from '@mikka/protocol/live'
import { armDueTimerAfterCommit } from '@/lib/due-timer'
import { runtimeEnv } from '@/lib/env/server'

type TaskIdentity = { id: string; userId: string; issueId: string | null }

type Database = Pick<PoolClient, 'query'>

/** Factory, its task/thread and its Bot stay inside the same immutable tenant. */
export async function factoryLiveScopes(database: Database, workspaceDatabase: Database, taskId: string, ownerId: string | null) {
  const { rows: [source] } = await database.query<{ userId: string; issueId: string | null; botId: string | null; workspaceId: string | null; botWorkspaceId: string | null }>(
    `SELECT t."userId",t."issueId",t."botId",
        CASE WHEN t."issueId" IS NOT NULL THEN i."workspaceId" ELSE th.workspace_id END AS "workspaceId",
        b."workspaceId" AS "botWorkspaceId"
      FROM factory_tasks t
      LEFT JOIN issues i ON i.id=t."issueId" AND i."ownershipState"='bound' AND t."workspaceId"=i."workspaceId"
      LEFT JOIN threads th ON th.id=t."threadId" AND th.owner_id=t."userId" AND t."workspaceId"=th.workspace_id
        AND th.archived_at IS NULL AND th.bot_id IS NOT DISTINCT FROM t."botId"
      LEFT JOIN bots b ON b.id=t."botId" AND b."ownerId"=t."userId"
      WHERE t.id=$1
        AND (i.id IS NOT NULL OR (t."issueId" IS NULL AND th.id IS NOT NULL))
        AND ($2::text IS NULL OR t."userId"=$2)`,
    [taskId, ownerId],
  )
  if (!source?.workspaceId || (source.botId && source.botWorkspaceId !== source.workspaceId)) return null
  const [scope] = await workspaceScopes(workspaceDatabase, source.workspaceId, [source.userId])
  return scope ? { task: scope, issue: source.issueId ? scope : null, issueId: source.issueId } : null
}

export async function factoryLiveTargets(database: Database, workspaceDatabase: Database, taskId: string, ownerId: string | null) {
  const scopes = await factoryLiveScopes(database, workspaceDatabase, taskId, ownerId)
  if (!scopes) return []
  const events: LiveInvalidation[] = scopes.issueId
    ? [{ kind: 'factory_task', id: taskId }, { kind: 'factory_issue', id: scopes.issueId }]
    : [{ kind: 'factory_task', id: taskId }]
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
  await publishLiveTargets(tx, key, (database, workspace) => factoryLiveTargets(database, workspace, id, userId))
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
