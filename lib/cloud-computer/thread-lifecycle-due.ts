import type { Pool } from 'pg'
import { jsonbSafeDoubleSql } from '../primitives/jsonb-predicates'

const THREAD_MACHINE_CLOSED_SQL = `(m."issueId" IS NOT NULL AND
  (i.id IS NULL OR i.status IN ('done','canceled','duplicate') OR i.content->'attrs'->'mikka'->>'deletedAt' IS NOT NULL))`

export const THREAD_MACHINE_DUE_AT_SQL = `CASE
  WHEN m.state='ended' AND m."sandboxId" IS NULL AND m."workerLeaseId" IS NULL AND m."workerLeaseUntil" IS NULL THEN NULL
  WHEN COALESCE(${jsonbSafeDoubleSql('m.lifecycle', 'reconcileUntil')},0)>extract(epoch FROM clock_timestamp())*1000
    THEN to_timestamp((${jsonbSafeDoubleSql('m.lifecycle', 'reconcileUntil')})/1000)
  WHEN m.lifecycle->>'observedStatus' IS DISTINCT FROM r.status
    OR m.lifecycle->>'observedStop' IS DISTINCT FROM (r."stopRequestedAt" IS NOT NULL)::text
    OR m.lifecycle->>'observedClosed' IS DISTINCT FROM (${THREAD_MACHINE_CLOSED_SQL})::text
    THEN now()
  WHEN m.state='restore'
    THEN LEAST(COALESCE(m."lifecycleAt",now()), COALESCE(m."restoreStartedAt",now())+interval '2 minutes')
  ELSE m."lifecycleAt" END`

export async function reconcileDueThreadMachines(pool: Pool) {
  const { rows } = await pool.query<{ runId: string; ownerId: string; workspaceId: string }>(`SELECT "runId","ownerId","workspaceId" FROM (
    SELECT m."runId",m."ownerId",m."workspaceId",${THREAD_MACHINE_DUE_AT_SQL} AS at
    FROM thread_machines m JOIN agent_runs r ON r.id=m."runId" AND r."userId"=m."ownerId"
    LEFT JOIN issues i ON i.id=m."issueId") due WHERE at<=now() ORDER BY at LIMIT 50`)
  const { reconcileThreadMachine } = await import('./thread-lifecycle')
  let reconciled = 0
  for (const row of rows) {
    try {
      await reconcileThreadMachine(pool, { userId: row.ownerId, workspaceId: row.workspaceId }, row.runId)
      reconciled++
    } catch {
      console.warn('Thread machine recovery failed', { code: 'thread_machine_reconcile_failed' })
    }
  }
  return { reconciled, pending: rows.length - reconciled }
}
