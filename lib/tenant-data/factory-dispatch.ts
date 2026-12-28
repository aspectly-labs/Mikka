import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { PoolClient } from 'pg'
import { agents, agentRuns, devices, factoryAttempts, factoryTasks, threads } from '../db/schema'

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

/** The original turn can predate the current Factory request epoch. */
export async function readDispatchRun(tx: PoolClient,
  task: { userId: string; workspaceId: string; issueId: string; botId: string | null }, runId: string, eventId: string) {
  const query = dialect.sqlToQuery(sql`SELECT w.id AS "threadId",
      r.status='queued' AND r."leaseExpiresAt" IS NULL AND r."stopRequestedAt" IS NULL
      AND m.state='starting' AND m.epoch=1 AND m."workerLeaseId" IS NULL AS pending
    FROM ${agentRuns} r JOIN ${threads} w ON w.id=r.thread_id AND w.owner_id=r."userId" AND w.workspace_id=r."workspaceId" AND w.kind='work'
    LEFT JOIN thread_machines m ON m."runId"=r.id AND m."ownerId"=r."userId" AND m."workspaceId"=r."workspaceId"
    JOIN coordinator_events s ON s.id=${eventId} AND s."userId"=r."userId" AND s."botId"=${task.botId} AND s.kind='user_message'
      AND (s."issueId" IS NULL OR s."issueId"=r."issueId")
    WHERE r.id=${runId} AND r."userId"=${task.userId} AND r."issueId"=${task.issueId} AND r."workspaceId"=${task.workspaceId}
      AND r."deletedAt" IS NULL FOR SHARE OF r`)
  return (await tx.query<{threadId: string; pending: boolean}>(query.sql, query.params)).rows[0]
}
