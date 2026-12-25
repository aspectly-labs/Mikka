import { sql, type SQL } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { Pool, PoolClient } from 'pg'
import { agentRuns } from '../db/schema'
import { parseMachineSku, type MachineProvider, type MachineSku } from './machine-pricing'

export const cloudflareTaskMachineSource = 'cloudflare-task-v1'

type FrozenTaskPlacement = {
  taskCompute?: MachineSku
  taskMachine?: unknown
}

/** Admission freezes an explicit selection. Historical rows only have the
 * Cloudflare grant, and continue to use the provider that issued it. */
export function admittedTaskCompute(definition: FrozenTaskPlacement | null | undefined): {
  provider: MachineProvider
  sku: MachineSku | null
} | null {
  const placement = definition?.taskCompute
  const grantProvider = definition?.taskMachine ? 'cloudflare' : 'e2b'
  if (placement === undefined) return { provider: grantProvider, sku: null }
  const sku = parseMachineSku(placement?.provider, placement?.size)
  return sku?.provider === grantProvider ? { provider: sku.provider, sku } : null
}

/** Recovery follows the allocated resource even after admission settings change. */
export function allocatedTaskProvider(machine: { snapshotId?: string | null }): MachineProvider {
  return machine.snapshotId === cloudflareTaskMachineSource ? 'cloudflare' : 'e2b'
}

type FactoryCheckoutRun = Pick<typeof agentRuns.$inferSelect,
  'id' | 'userId' | 'workspaceId' | 'issueId' | 'kind' | 'threadRelation' |
  'continuesRunId' | 'retryOf' | 'questionContinuation'> & { thread_id: typeof agentRuns.$inferSelect['threadId'] }

/** The approved execute attempt starts its own checkout. A Task ID or a new
 * Thread alone does not make older, unscoped recovery stop inheriting files. */
export async function hasApprovedFirstTaskCheckout(query: Pick<PoolClient, 'query'>, run: FactoryCheckoutRun) {
  if (run.kind !== 'implement' || !run.thread_id || !run.workspaceId || !run.issueId ||
      run.continuesRunId || run.retryOf || run.questionContinuation ||
      run.threadRelation === 'fork' || run.threadRelation === 'side') return false
  const { rows: [row] } = await query.query<{ approved: boolean }>(`SELECT EXISTS (
    SELECT 1 FROM factory_attempts execution
    JOIN factory_tasks task ON task.id=execution."taskId"
    JOIN factory_spec_approvals approval ON approval."taskId"=task.id AND approval."userId"=task."userId"
    WHERE execution."runId"=$1 AND execution.stage='execute' AND task."userId"=$2
      AND task."workspaceId"=$3 AND task."issueId"=$4
      AND approval."sourceEventId"::text=execution.output->>'requestEpoch'
      AND approval.result#>>'{binding,taskId}'=task.id::text
      AND approval.result#>>'{binding,attemptId}'=execution.id::text
  ) AS approved`, [run.id, run.userId, run.workspaceId, run.issueId])
  return row?.approved === true
}

type PreviousTaskSource = {
  runId: string
  state: string
  snapshotId: string
  capture: string | null
  size: string | null
  hardwareVerified: boolean
}

/** Queries bind r to the source Run. An explicit continuation with no
 * durable Thread may still inherit its exact historical predecessor. */
export function taskMachineContinuationSource(continuesRunId: SQL, threadId: SQL) {
  return sql`(${continuesRunId}::uuid IS NULL OR CASE WHEN ${threadId}::uuid IS NULL
    THEN r.id=${continuesRunId}::uuid ELSE r.thread_id=${threadId}::uuid END)`
}

/** A Fork may only inherit its selected parent. A transferred VM can no
 * longer finish the old Run's unarchived writing, even if its marker remains. */
export function taskWorkspaceArchiveSource(continuesRunId: SQL, threadId: SQL, forkParentRunId: SQL) {
  return sql`(CASE WHEN ${forkParentRunId}::uuid IS NOT NULL THEN r.id=${forkParentRunId}::uuid
    AND NOT (m.state='ended' AND m."sandboxId" IS NULL
      AND m.lifecycle->>'phase' IS NOT DISTINCT FROM 'transferred'
      AND m.lifecycle->>'portableWorkspaceCapture' IS NOT DISTINCT FROM 'writing')
    ELSE ${taskMachineContinuationSource(continuesRunId, threadId)} END)`
}

/** Read the last incarnation that may contain task files. A never-started
 * admission has no workspace authority and must not obscure an older VM. */
export async function previousTaskComputeSource(query: Pool | PoolClient, scope: {
  ownerId: string
  workspaceId: string
  issueId: string
  runId: string
  repositoryKey: string
}): Promise<PreviousTaskSource | null> {
  const { rows: [source] } = await drizzle(query).execute<PreviousTaskSource>(sql`
    SELECT m."runId",m.state,m."snapshotId",m.lifecycle->>'portableWorkspaceCapture' AS capture,
      COALESCE(m.lifecycle->>'sponsoredSize', l.size, r."agentDefinition"#>>'{taskCompute,size}') AS size,
      (l."operationId" IS NOT NULL OR COALESCE(r."agentDefinition"#>'{taskCompute,requireVerifiedHardware}'='true'::jsonb,false)) AS "hardwareVerified"
    FROM thread_machines m
    JOIN ${agentRuns} r ON r.id=m."runId" AND r."userId"=m."ownerId"
    JOIN ${agentRuns} target ON target.id=${scope.runId} AND target."userId"=m."ownerId"
    JOIN device_repos repo ON repo.id=m."repoId" AND repo."userId"=m."ownerId"
    LEFT JOIN e2b_compute_leases l ON l."sandboxId"=m."sandboxId" AND l."ownerId"=m."ownerId"
    WHERE m."ownerId"=${scope.ownerId} AND m."workspaceId"=${scope.workspaceId} AND m."issueId"=${scope.issueId}
      AND r."workspaceId"=${scope.workspaceId} AND repo."repoPath"=${scope.repositoryKey}
      AND ${taskWorkspaceArchiveSource(sql`target."continuesRunId"`, sql`target.thread_id`,
        sql`CASE WHEN target."threadRelation"='fork' THEN target."parentRunId" END`)}
      AND r."agentDefinition"->'readOnly' IS DISTINCT FROM 'true'::jsonb
      AND (r."createdAt",r.id)<(target."createdAt",target.id)
      AND (m."sandboxId" IS NOT NULL OR m."runningSince" IS NOT NULL OR m.lifecycle ? 'portableWorkspaceCapture')
    ORDER BY r."createdAt" DESC,r.id DESC LIMIT 1`)
  return source ?? null
}
