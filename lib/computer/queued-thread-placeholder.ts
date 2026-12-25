import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { sql } from 'drizzle-orm'
import { jsonbSafeBigIntSql, jsonbSafeDoubleSql, jsonbSafeUuidSql } from '../primitives/jsonb-predicates'

const recoveryClaimKeys = `ARRAY['reconcileId','reconcileUntil']`
const recoveryVersionSql = `COALESCE(${jsonbSafeBigIntSql('m.lifecycle', 'reconcileVersion')},0)`
const recoveryObservationSql = `(m.lifecycle-${recoveryClaimKeys}-ARRAY['owner','reconcileVersion'])`
const reconcileUntilSql = `COALESCE(${jsonbSafeDoubleSql('m.lifecycle', 'reconcileUntil')},0)`
// Clear an expired callback and fence even a pre-claim read of the original
// placeholder whose lifecycleAt was already NULL.
export const retireNativePlaceholderLifecycleSql = `(m.lifecycle-${recoveryClaimKeys})||jsonb_build_object('reconcileVersion',${recoveryVersionSql}+1)`

/** A no-sandbox observer's claim, successful finish or failed writeback is
 * passive bookkeeping; it never supplies native custody of the reservation. */
export const pristineNativeThreadPlaceholderSql = `m.state='starting' AND m."snapshotId"='pending' AND m.epoch=1 AND m."endedAt" IS NULL
  AND m."issueId" IS NULL AND m."sandboxId" IS NULL AND m."deviceId" IS NULL AND m."repoId" IS NULL AND m."targetId" IS NULL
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

export function pristineNativeThreadReservationSql(actor: { userId: string; workspaceId: string }, runId: string, lock = false) {
  return sql`SELECT m."operationId" FROM thread_machines m JOIN computer_run_bindings b
      ON b."runId"=m."runId" AND b."ownerId"=m."ownerId" AND b."workspaceId"=m."workspaceId" AND b."botId"=m."botId"
    WHERE m."runId"=${runId} AND m."ownerId"=${actor.userId} AND m."workspaceId"=${actor.workspaceId}
      AND (${sql.raw(pristineNativeThreadPlaceholderSql)}) ${lock ? sql`FOR UPDATE OF m` : sql``}`
}

export async function writeQueuedThreadPlaceholder(client: Pick<PoolClient, 'query'>,
  actor: { userId: string; workspaceId: string }, runId: string, runtimeBotId: string, sponsoredIssueId: string | null) {
  await client.query(`INSERT INTO thread_machines ("runId","workspaceId","ownerId","botId","snapshotId","operationId",state,"issueId")
    VALUES ($1,$2,$3,$4,$5,$6,'starting',$7) ON CONFLICT DO NOTHING`,
  [runId, actor.workspaceId, actor.userId, runtimeBotId, sponsoredIssueId ? 'cloudflare-task-v1' : 'pending', randomUUID(), sponsoredIssueId])
}
