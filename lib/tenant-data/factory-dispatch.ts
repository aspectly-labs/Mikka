import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { PoolClient } from 'pg'
import type { WorkerDefinitionSnapshot } from '../agent-kit/worker'
import type { TaskDispatchCommand } from '../factory/profile-request'
import { agents, agentRuns, deviceRepos, devices, factoryAttempts, factoryEvents, factoryTasks, threads } from '../db/schema'

import { pgStatement } from './pg-statement'

type QueuedTask = { userId: string; issueId: string; workspaceId?: string | null }

function queuedWorker(task: QueuedTask, id: string) {
  return sql`r.id=${id} AND r."userId"=${task.userId} AND r."issueId"=${task.issueId}
    AND r.status='queued' AND r."stopRequestedAt" IS NULL
    ${task.workspaceId ? sql`AND r."workspaceId"=${task.workspaceId}` : sql``}`
}

export function lockAdmittedWorker(task: QueuedTask, runId: string) {
  return pgStatement(sql`SELECT r.id,r."userId",r."issueId",r."botId",r."workspaceId",r."agentId",r."deviceId",r."deviceRepoId",
      r.status,r."stopRequestedAt",r."continuesRunId",r."agentDefinition"
    FROM ${agentRuns} r WHERE r.id=${runId} AND r."userId"=${task.userId} AND r."issueId"=${task.issueId}
      ${task.workspaceId ? sql`AND r."workspaceId"=${task.workspaceId}` : sql``} FOR UPDATE`)
}

export function lockAuthorizedRetry(task: QueuedTask, runId: string) {
  return pgStatement(sql`SELECT r.*,repo."remoteUrl",repo."repoPath" FROM ${agentRuns} r
    LEFT JOIN ${deviceRepos} repo ON repo.id=r."deviceRepoId" AND repo."userId"=r."userId"
    WHERE r."retryOf"=${runId} AND r."userId"=${task.userId} AND r."issueId"=${task.issueId}
    ${task.workspaceId ? sql`AND r."workspaceId"=${task.workspaceId}` : sql``}
    ORDER BY r."createdAt" LIMIT 1 FOR UPDATE OF r`)
}

export function lockWorkerForDispatch(task: QueuedTask, id: string) {
  return pgStatement(sql`SELECT r.prompt,r."agentDefinition",a.harness,a.instructions
    FROM ${agentRuns} r JOIN ${agents} a ON a.id=r."agentId" AND a."userId"=r."userId"
    WHERE ${queuedWorker(task, id)} FOR UPDATE OF r FOR SHARE OF a`)
}

export function saveFrozenWorker(task: QueuedTask, id: string, definition: WorkerDefinitionSnapshot) {
  return pgStatement(sql`UPDATE ${agentRuns} r SET "agentDefinition"=${JSON.stringify(definition)}::jsonb
    WHERE ${queuedWorker(task, id)}`)
}

export function bindWorkerReview(task: QueuedTask, id: string, review: NonNullable<WorkerDefinitionSnapshot['workspaceReview']>) {
  return pgStatement(sql`UPDATE ${agentRuns} r
    SET "agentDefinition"=jsonb_set(r."agentDefinition",'{workspaceReview}',${JSON.stringify(review)}::jsonb)
    WHERE ${queuedWorker(task, id)} AND r."agentDefinition" IS NOT NULL`)
}

export function bindWorkerInput(taskId: string, userId: string, runId: string, hash: string) {
  return pgStatement(sql`UPDATE ${agentRuns} r
    SET "agentDefinition"=jsonb_set(r."agentDefinition",'{inputDigest}',to_jsonb(${hash}::text))
    FROM ${factoryTasks} t
    WHERE t.id=${taskId} AND t."userId"=${userId}
      AND r.id=${runId} AND r."userId"=t."userId" AND r.status='queued'
      AND r."issueId" IS NOT DISTINCT FROM t."issueId"
      AND (t."workspaceId" IS NULL OR r."workspaceId"=t."workspaceId")
      AND r."agentDefinition" IS NOT NULL AND r."stopRequestedAt" IS NULL`)
}

export function configureReviewRun(userId: string, issueId: string, runId: string, sha: string) {
  return pgStatement(sql`UPDATE ${agentRuns} SET kind='acceptance',"baseBranch"=${sha}
    WHERE id=${runId} AND "userId"=${userId} AND "issueId"=${issueId}
      AND status='queued' AND "stopRequestedAt" IS NULL`)
}

const dialect = new PgDialect()
const selection = sql`COALESCE(r."agentDefinition"->>'harness', ag.harness) AS harness,
  d.id, d.enabled, d."sessionOpenedAt", d."sessionClosedAt", d.harnesses`
const agent = sql`LEFT JOIN ${agents} ag ON ag.id=r."agentId" AND ag."userId"=r."userId"`
const device = sql`JOIN ${devices} d ON d.id=r."deviceId" AND d."ownerId"=r."userId"`

export function queuedDispatch(tx: PoolClient, userId: string, runId: string, attemptId: string | null) {
  const query = dialect.sqlToQuery(sql`SELECT r."issueId", r."botId", t.id AS "taskId", ${selection}
    FROM ${agentRuns} r ${agent} ${device}
    LEFT JOIN ${factoryAttempts} a ON a.id=${attemptId}
    LEFT JOIN ${factoryTasks} t ON t.id=a."taskId" AND t."userId"=r."userId"
    WHERE r.id=${runId} AND r."userId"=${userId} AND r.status='queued'`)
  return tx.query(query.sql, query.params)
}

export function lockResumableDispatches(tx: PoolClient, userId: string, deviceId: string, wasUnavailable: boolean) {
  const query = dialect.sqlToQuery(sql`SELECT r.id AS "runId", r."issueId", r."botId", t.id AS "taskId", ${selection}
    FROM ${agentRuns} r ${agent} ${device}
    JOIN ${factoryAttempts} a ON a."runId"=r.id
    JOIN ${factoryTasks} t ON t.id=a."taskId" AND t."attemptId"=a.id AND t."userId"=r."userId"
    WHERE r."userId"=${userId} AND r."deviceId"=${deviceId} AND r.status='queued' AND t.status NOT IN ('cancelled','revoked')
      AND (${wasUnavailable}::boolean OR EXISTS (SELECT 1 FROM coordinator_events e
        WHERE e."runId"=r.id AND e."userId"=r."userId" AND e.kind='run_dispatch_failed'))
    ORDER BY r."createdAt", r.id FOR UPDATE OF r SKIP LOCKED`)
  return tx.query(query.sql, query.params)
}

export async function readHostReceipt(tx: Pick<PoolClient, 'query'>, userId: string, issueId: string, botId: string | null,
  eventId: string, command?: TaskDispatchCommand) {
  const query = dialect.sqlToQuery(sql`SELECT e.result,e.request,t.id AS "taskId",
      e.request->'command'=${JSON.stringify(command) ?? null}::jsonb AS "sameCommand"
    FROM ${factoryEvents} e JOIN ${factoryTasks} t ON t.id=e."taskId"
    WHERE t."userId"=${userId} AND t."issueId"=${issueId} AND t."botId" IS NOT DISTINCT FROM ${botId}::uuid
      AND e."eventId"=${eventId}`)
  return (await tx.query(query.sql, query.params)).rows[0]
}

/** A receipt alone cannot authorize access to a removed run. */
export async function hostDispatchRunExists(tx: PoolClient, userId: string, issueId: string, taskId: string, runId: string) {
  const query = dialect.sqlToQuery(sql`SELECT 1 FROM ${agentRuns} r
    JOIN ${factoryAttempts} a ON a."runId"=r.id AND a."taskId"=${taskId}
    WHERE r.id=${runId} AND r."userId"=${userId} AND r."issueId"=${issueId}
      AND r."deletedAt" IS NULL FOR SHARE OF r`)
  return Boolean((await tx.query(query.sql, query.params)).rowCount)
}

/** The original turn can predate the current Factory request epoch. */
export async function readDispatchRun(tx: PoolClient,
  task: { userId: string; workspaceId: string; issueId: string; botId: string | null }, runId: string, eventId: string) {
  const query = dialect.sqlToQuery(sql`SELECT w.id AS "threadId",
      r.status='queued' AND r."leaseExpiresAt" IS NULL AND r."stopRequestedAt" IS NULL
      AND m."runId" IS NOT NULL AND m.state='starting' AND m.epoch=1 AND m."workerLeaseId" IS NULL AS pending
    FROM ${agentRuns} r JOIN ${threads} w ON w.id=r.thread_id AND w.owner_id=r."userId" AND w.workspace_id=r."workspaceId" AND w.kind='work'
    LEFT JOIN thread_machines m ON m."runId"=r.id AND m."ownerId"=r."userId" AND m."workspaceId"=r."workspaceId"
    JOIN coordinator_events s ON s.id=${eventId} AND s."userId"=r."userId" AND s."botId"=${task.botId} AND s.kind='user_message'
      AND (s."issueId" IS NULL OR s."issueId"=r."issueId")
    WHERE r.id=${runId} AND r."userId"=${task.userId} AND r."issueId"=${task.issueId} AND r."workspaceId"=${task.workspaceId}
      AND r."deletedAt" IS NULL FOR SHARE OF r`)
  return (await tx.query<{threadId: string; pending: boolean}>(query.sql, query.params)).rows[0]
}
