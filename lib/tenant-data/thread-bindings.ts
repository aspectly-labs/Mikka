import { and, eq, sql } from 'drizzle-orm'
import { alias, PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns, deviceRepos, devices, threads } from '../db/schema'
import { interactiveHistory } from '../threads/history-sql'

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
      AND t.bot_id IS NOT DISTINCT FROM r."botId" AND t.issue_id IS NULL AND t.archived_at IS NULL
      AND r."issueId" IS NULL AND r."deletedAt" IS NULL
      AND (t.bot_id IS NULL OR EXISTS (
        SELECT 1 FROM factory_tasks w JOIN factory_attempts f ON f."taskId"=w.id
          JOIN agent_runs root ON root.id=f."runId" AND root.thread_id=t.id AND root."userId"=r."userId"
            AND root."workspaceId"=r."workspaceId" AND root."botId"=t.bot_id
        WHERE w.thread_id=t.id AND w."workspaceId"=r."workspaceId" AND w."userId"=r."userId" AND w."botId"=t.bot_id
          AND w.route->>'origin'='schedule' AND (root.id=r.id OR root.id=r."retryOf")))
      AND (r.kind='implement' OR (r.kind='acceptance' AND r."agentDefinition"->>'readOnly'='true' AND EXISTS (
        SELECT 1 FROM factory_tasks w JOIN factory_attempts f ON f."taskId"=w.id
        WHERE w.thread_id=t.id AND w."workspaceId"=t.workspace_id AND w."userId"=t.owner_id AND f."runId"=r.id AND f.stage='review')))
      AND r."threadRelation" IS NULL AND r."deviceRepoId" IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM factory_attempts f JOIN factory_tasks w ON w.id=f."taskId"
        WHERE f."runId"=r.id AND w.thread_id IS DISTINCT FROM t.id)
      AND r."agentDefinition"#>>'{executionIdentity,workspaceId}'=t.workspace_id::text
      AND r."agentDefinition"#>>'{projectExecution,workspaceId}'=t.workspace_id::text
      AND r."agentDefinition"#>>'{projectExecution,environment,id}' IS NOT DISTINCT FROM t.environment_id::text
      AND EXISTS (SELECT 1 FROM ${agentRuns} root WHERE root.thread_id=t.id
        AND root."userId"=r."userId" AND root."workspaceId"=t.workspace_id
        AND root."issueId" IS NULL AND root."botId" IS NOT DISTINCT FROM t.bot_id AND root."deletedAt" IS NULL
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
function ownedRuns(owner: Owner, run: typeof agentRuns | typeof historyRun = agentRuns) {
  return and(eq(run.userId,owner.ownerId),eq(run.workspaceId,owner.workspaceId))
}

const historyRun = alias(agentRuns,'r')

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
  const statement = dialect.sqlToQuery(sql`SELECT r.id FROM ${agentRuns} r
    WHERE ${ownedRuns(owner,historyRun)} AND ${sql.raw(interactiveHistory('r'))} AND (r.id=${reference} OR r.thread_id=${reference})
    ORDER BY (r.id=${reference}) DESC, r.id LIMIT 1`)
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
      SELECT 1 FROM ${agentRuns} r WHERE ${ownedRuns(owner,historyRun)} AND ${sql.raw(interactiveHistory('r'))}
        AND (r.thread_id=binding.id OR r.thread_id=${reference} OR r.id=${reference})
        AND r.id<>ALL(${sql.param(ids)}::uuid[])
    )`)
  return (await q.query(statement.sql, statement.params)).rows[0]
}


/** Only the owner of this exact live run on its authorized device may refresh
 * repository checkout. Project the frozen capability, not the worker config. */
export async function deviceGitHubRun(q: Query, actor: { userId:string; scopeDeviceId?: string | null }, deviceId: string, runId: string) {
  type Grant = Pick<typeof agentRuns.$inferSelect,'issueId'|'kind'> & {
    remoteKey: string | null
    agentDefinition: { readOnly?: boolean; policyCeiling?: { readOnly?: boolean } }
  }
  const statement = dialect.sqlToQuery(sql`SELECT repo."repoPath" AS "remoteKey",r."issueId",r.kind,
      jsonb_build_object('readOnly',r."agentDefinition"->'readOnly',
        'policyCeiling',jsonb_build_object('readOnly',r."agentDefinition"#>'{policyCeiling,readOnly}')) AS "agentDefinition"
    FROM ${agentRuns} r JOIN ${devices} d ON d.id=r."deviceId" AND d."ownerId"=r."userId" AND d.enabled AND d."removedAt" IS NULL
    LEFT JOIN ${deviceRepos} repo ON repo.id=r."deviceRepoId" AND repo."userId"=r."userId" AND repo."deviceId"=d.id
    WHERE r.id=${runId} AND r."deviceId"=${deviceId} AND r."userId"=${actor.userId}
      AND (d.kind='local' OR (d.kind='cloud' AND ${actor.scopeDeviceId ?? null}::uuid=d.id))
      AND r.status IN ('preparing','running','paused','waiting_input') AND r."stopRequestedAt" IS NULL AND r."leaseExpiresAt">now()`)
  return (await q.query(statement.sql,statement.params)).rows[0] as Grant | undefined
}
