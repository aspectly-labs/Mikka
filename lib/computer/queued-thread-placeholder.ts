import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { agentRuns } from '../db/schema'
import { hostedSnapshot } from '../cloud-computer/sponsored-task'
import { jsonbSafeBigIntSql, jsonbSafeDoubleSql, jsonbSafeUuidSql } from '../primitives/jsonb-predicates'

const recoveryClaimKeys = `ARRAY['reconcileId','reconcileUntil']`
const recoveryVersionSql = `COALESCE(${jsonbSafeBigIntSql('m.lifecycle', 'reconcileVersion')},0)`
const recoveryObservationSql = `(m.lifecycle-${recoveryClaimKeys}-ARRAY['owner','reconcileVersion'])`
export const reconcileUntilSql = `COALESCE(${jsonbSafeDoubleSql('m.lifecycle', 'reconcileUntil')},0)`
// Clear an expired callback and fence even a pre-claim read of the original
// placeholder whose lifecycleAt was already NULL.
export const retireNativePlaceholderLifecycleSql = `(m.lifecycle-${recoveryClaimKeys})||jsonb_build_object('reconcileVersion',${recoveryVersionSql}+1)`

/** A no-sandbox observer's claim, successful finish or failed writeback is
 * passive bookkeeping; it never supplies native custody of the reservation. */
const pristinePlaceholder = `m.state='starting' AND m.epoch=1 AND m."endedAt" IS NULL
  AND m."sandboxId" IS NULL AND m."deviceId" IS NULL AND m."repoId" IS NULL AND m."targetId" IS NULL
  AND m."runningSince" IS NULL AND m."workerLeaseId" IS NULL AND m."workerLeaseUntil" IS NULL AND m."templateKind" IS NULL
  AND m."snapshotState"='none' AND m."filesystemSnapshotId" IS NULL AND m."snapshotOperationId" IS NULL AND m."snapshotTakenAt" IS NULL
  AND m."restoreStartedAt" IS NULL AND m."environmentSnapshotId" IS NULL
  AND (CASE WHEN jsonb_typeof(m.lifecycle)='object' THEN
    (NOT (m.lifecycle ?| ${recoveryClaimKeys}) OR (m.lifecycle->>'owner'='run-recovery' AND ${recoveryVersionSql}>0
      AND (${jsonbSafeUuidSql('m.lifecycle', 'reconcileId')}) IS NOT NULL AND ${reconcileUntilSql}>0))
    AND (${recoveryObservationSql}='{}'::jsonb OR (m.lifecycle->>'owner'='run-recovery' AND m.lifecycle->>'phase'='needs_reconciliation'
      AND m.lifecycle->>'reason' IN ('provider_missing','operation_failed')
      AND ${recoveryObservationSql}-ARRAY['observedStatus','observedStop','observedClosed','phase','reason','failures']='{}'::jsonb))
    ELSE false END)
  AND NOT EXISTS (SELECT 1 FROM e2b_compute_leases l WHERE l."operationId"=m."operationId")
  AND NOT EXISTS (SELECT 1 FROM e2b_resource_accounts a WHERE a.kind='operation' AND a.id=m."operationId"::text)
  AND NOT EXISTS (SELECT 1 FROM thread_machine_sessions s WHERE s."runId"=m."runId")
  AND NOT EXISTS (SELECT 1 FROM byos_native_runs n WHERE n."runId"=m."runId")`

export const pristineNativeThreadPlaceholderSql = `m."snapshotId"='pending' AND m."issueId" IS NULL AND ${pristinePlaceholder}`

export type PendingTaskStartup = 'factoryPending' | 'quotaPending'

/** The provider's reservation transaction owns the per-run and task-machine
 * locks. A Factory retry must already be adopted by the current task. Only
 * a non-Factory quota child may instead bind directly to its ended parent. */
export async function lockPendingTaskStartup(tx: PoolClient, actor: { userId: string; workspaceId: string }, runId: string, startup: PendingTaskStartup) {
  const source = startup === 'factoryPending'
    ? sql`JOIN factory_attempts a ON a."runId"=r.id AND a.status='running'
       JOIN factory_tasks t ON t.id=a."taskId" AND t."attemptId"=a.id AND t.status='running'`
    : sql`JOIN ${agentRuns} t ON t.id=r."retryOf" AND t.status='failed' AND t."stopReason"='quota_exhausted'
       AND t."deletedAt" IS NULL AND t."stopRequestedAt" IS NULL AND t."botId" IS NOT DISTINCT FROM r."botId"
       AND NOT EXISTS (SELECT 1 FROM factory_attempts a WHERE a."runId" IN (t.id,r.id))
       JOIN computer_run_bindings parent ON parent."runId"=t.id AND parent."ownerId"=t."userId"
         AND parent."workspaceId"=t."workspaceId" AND parent."botId"=b."botId"`
  const pending = await drizzle(tx).execute(sql`SELECT t.id FROM ${agentRuns} r
    JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId" AND b."workspaceId"=r."workspaceId"
    ${source}
    JOIN issues i ON i.id=t."issueId" AND i."workspaceId"=t."workspaceId" AND i.status NOT IN ('done','canceled','duplicate')
    JOIN bots bot ON bot.id=b."botId" AND bot."ownerId"=r."userId" AND bot."workspaceId"=r."workspaceId" AND bot."archivedAt" IS NULL
    JOIN thread_machines m ON m."runId"=r.id AND m."ownerId"=r."userId" AND m."workspaceId"=r."workspaceId" AND m."botId"=b."botId"
    WHERE r.id=${runId} AND r."userId"=${actor.userId} AND r."workspaceId"=${actor.workspaceId} AND r.status='queued'
      AND r."userId"=t."userId" AND r."workspaceId"=t."workspaceId" AND r."issueId"=t."issueId"
      AND r."startedAt" IS NULL AND r."sessionId" IS NULL AND r."deviceTokenId" IS NULL AND r."leaseExpiresAt" IS NULL
      AND r."stopRequestedAt" IS NULL AND r."deletedAt" IS NULL AND ${sql.raw(pristinePlaceholder)}
      AND ((m."snapshotId"='pending' AND m."issueId" IS NULL) OR (m."snapshotId"=${hostedSnapshot} AND m."issueId"=r."issueId"))
    FOR UPDATE OF t,r,m`)
  if (!pending.rowCount) throw new (await import('../cloud-computer/thread-machines')).FactoryHandoffClosed()
}

export async function writeQueuedThreadPlaceholder(client: Pick<PoolClient, 'query'>,
  actor: { userId: string; workspaceId: string }, runId: string, runtimeBotId: string, sponsoredIssueId: string | null) {
  await client.query(`INSERT INTO thread_machines ("runId","workspaceId","ownerId","botId","snapshotId","operationId",state,"issueId")
    VALUES ($1,$2,$3,$4,$5,$6,'starting',$7) ON CONFLICT DO NOTHING`,
  [runId, actor.workspaceId, actor.userId, runtimeBotId, sponsoredIssueId ? hostedSnapshot : 'pending', randomUUID(), sponsoredIssueId])
}
