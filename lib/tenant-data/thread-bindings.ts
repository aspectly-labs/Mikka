import { and, eq, inArray, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { PoolClient } from 'pg'
import { UNFINISHED_RUN_STATUSES } from '../agent-run-statuses'
import { agentRuns, factoryAttempts, threads } from '../db/schema'

/** A retired task can leave a run with a null issue. Only a thread with
 * its own standalone admission receipt can authorize task-free execution. */
export async function standaloneRunBound(q: Query, userId: string, workspaceId: string, id: string, lock = false) {
  const statement = dialect.sqlToQuery(standaloneRunBinding(userId, workspaceId, id, lock))
  return (await q.query(statement.sql, statement.params)).rows[0]?.id as string | undefined
}

export function standaloneRunBinding(userId: string, workspaceId: string, id: string, lock = false) {
  return sql`
    SELECT t.id FROM ${threads} t JOIN ${agentRuns} r ON r.thread_id=t.id
    WHERE r.id=${id} AND r."userId"=${userId} AND r."workspaceId"=${workspaceId}
      AND t.workspace_id=r."workspaceId" AND t.owner_id=r."userId" AND t.kind='work'
      AND t.bot_id IS NULL AND t.issue_id IS NULL AND t.archived_at IS NULL
      AND r."issueId" IS NULL AND r."botId" IS NULL AND r."deletedAt" IS NULL
      AND r.kind='implement' AND r."threadRelation" IS NULL AND r."deviceRepoId" IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM factory_attempts f WHERE f."runId"=r.id)
      AND r."agentDefinition"#>>'{executionIdentity,workspaceId}'=t.workspace_id::text
      AND r."agentDefinition"#>>'{projectExecution,workspaceId}'=t.workspace_id::text
      AND r."agentDefinition"#>>'{projectExecution,environment,id}' IS NOT DISTINCT FROM t.environment_id::text
      AND EXISTS (SELECT 1 FROM ${agentRuns} root WHERE root.thread_id=t.id
        AND root."userId"=r."userId" AND root."workspaceId"=t.workspace_id
        AND root."issueId" IS NULL AND root."botId" IS NULL AND root."deletedAt" IS NULL
        AND root."dispatchKey" LIKE 'standalone:%' AND root."dispatchFingerprint" IS NOT NULL)
    ${lock ? sql`FOR SHARE OF t` : sql``}`
}

const dialect = new PgDialect()

// A queued standalone retry and its machine binding commit together. Only
// the machine lifecycle can acknowledge Stop and preserve the original VM.
function machineOwnedRetry(run: typeof agentRuns | ReturnType<typeof sql.identifier>) {
  return sql`(${run}."issueId" IS NULL AND ${run}.thread_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM computer_run_bindings b JOIN thread_machines m
      ON m."runId"=b."runId" AND m."ownerId"=b."ownerId" AND m."workspaceId"=b."workspaceId" AND m."botId"=b."botId"
    WHERE b."runId"=${run}.id AND b."ownerId"=${run}."userId" AND b."workspaceId"=${run}."workspaceId"
      AND m."issueId" IS NULL AND m.state<>'ended'))`
}
export const machineOwnedRetryPredicate = machineOwnedRetry(agentRuns)
export const machineOwnedRetrySql = dialect.sqlToQuery(machineOwnedRetry(sql.identifier('r'))).sql

type Owner = { ownerId: string; workspaceId: string }
type Query = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }

// Execution receipts and historical links are read on the caller's connection,
// including uncommitted bindings in a dispatch or billing transaction.
function ownedRuns(owner: Owner) {
  return and(eq(agentRuns.userId, owner.ownerId), eq(agentRuns.workspaceId, owner.workspaceId))
}

export async function executionBinding(q: Query, owner: Owner, runId: string) {
  const statement = dialect.sqlToQuery(sql`SELECT thread_id FROM ${agentRuns}
    WHERE id=${runId} AND ${ownedRuns(owner)}`)
  return (await q.query(statement.sql, statement.params)).rows[0]
}

export async function billableExecution(q: Query, owner: Owner, runId: string) {
  const statement = dialect.sqlToQuery(sql`SELECT thread_id, "agentDefinition"#>>'{projectExecution,projectId}' AS "projectId"
    FROM ${agentRuns} WHERE id=${runId} AND ${ownedRuns(owner)} AND "stopRequestedAt" IS NULL`)
  return (await q.query(statement.sql, statement.params)).rows[0]
}

export async function threadAnchor(q: Query, owner: Owner, reference: string) {
  const statement = dialect.sqlToQuery(sql`SELECT id FROM ${agentRuns}
    WHERE ${ownedRuns(owner)} AND (id=${reference} OR thread_id=${reference})
    ORDER BY (id=${reference}) DESC, id LIMIT 1`)
  return (await q.query(statement.sql, statement.params)).rows[0]?.id
}

/** All attempts must still belong to this owner and tenant. A partial backfill
 * can leave nulls, but a second binding or a split history is ambiguous. */
export async function uniqueThreadBinding(q: Query, owner: Owner, ids: string[], reference: string) {
  const statement = dialect.sqlToQuery(sql`WITH binding AS (
      SELECT min(thread_id::text)::uuid AS id FROM ${agentRuns}
      WHERE id=ANY(${sql.param(ids)}::uuid[]) AND ${ownedRuns(owner)}
      HAVING count(*)=${ids.length} AND count(DISTINCT thread_id)<=1
    )
    SELECT binding.id FROM binding WHERE NOT EXISTS (
      SELECT 1 FROM ${agentRuns} WHERE ${ownedRuns(owner)}
        AND (thread_id=binding.id OR thread_id=${reference} OR ${agentRuns.id}=${reference})
        AND ${agentRuns.id}<>ALL(${sql.param(ids)}::uuid[])
    )`)
  return (await q.query(statement.sql, statement.params)).rows[0]
}

/** The authorized Factory task is already locked on this client. Premark and
 * return its exact owned Runs together, retaining those locks for the caller. */
export function fenceSupersededFactoryRuns(tx: Pick<PoolClient, 'query'>,
  task: { id: string; userId: string; issueId: string }) {
  const statement = dialect.sqlToQuery(sql`UPDATE ${agentRuns}
    SET "stopRequestedAt"=COALESCE(${agentRuns.stopRequestedAt},now()),"updatedAt"=now()
    WHERE ${agentRuns.id} IN (SELECT ${factoryAttempts.runId} FROM ${factoryAttempts} WHERE ${eq(factoryAttempts.taskId, task.id)})
      AND ${and(eq(agentRuns.userId, task.userId), eq(agentRuns.issueId, task.issueId), inArray(agentRuns.status, UNFINISHED_RUN_STATUSES))}
    RETURNING ${agentRuns.id},${agentRuns.status},${agentRuns.workspaceId}`)
  return tx.query<Pick<typeof agentRuns.$inferSelect, 'id' | 'status' | 'workspaceId'>>(statement.sql, statement.params)
}
