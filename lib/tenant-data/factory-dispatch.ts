import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { Pool, PoolClient } from 'pg'
import { agents, agentRuns, devices, factoryAttempts, factoryTasks } from '../db/schema'

const dialect = new PgDialect()
const selection = sql`COALESCE(r."agentDefinition"->>'harness', ag.harness) AS harness,
  d.id, d.name, d.enabled, d."lastSeenAt", d."sessionOpenedAt", d."sessionClosedAt", d.harnesses`
const agent = sql`LEFT JOIN ${agents} ag ON ag.id=r."agentId" AND ag."userId"=r."userId"`
const device = sql`JOIN ${devices} d ON d.id=r."deviceId" AND d."ownerId"=r."userId"`

export function dispatchForTask(pool: Pool, userId: string, taskId: string) {
  const query = dialect.sqlToQuery(sql`SELECT a."runId", r.status AS "runStatus", ${selection}
    FROM ${factoryTasks} t JOIN ${factoryAttempts} a ON a.id=t."attemptId" AND a."taskId"=t.id
    LEFT JOIN ${agentRuns} r ON r.id=a."runId" AND r."userId"=t."userId"
    ${agent} LEFT ${device}
    WHERE t.id=${taskId} AND t."userId"=${userId}`)
  return pool.query(query.sql, query.params)
}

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
