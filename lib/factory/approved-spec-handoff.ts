import 'server-only'
import type { PoolClient } from 'pg'
import { factoryProgressAtSql, factoryStageProgressDeadline } from './stage-progress-window'
import { hasApprovedFirstTaskCheckout } from '../cloud-computer/task-compute-provider'
import { pristineNativeThreadPlaceholderSql } from '../computer/queued-thread-placeholder'

type Actor = { userId: string; workspaceId: string }
type Identity = { taskId: string; attemptId: string; sourceEventId: string; revision: number }
type ApprovedSpecHandoff = Identity & { previousRunId: string; progressAt: Date; attemptStatus: string; checkedAt: Date }

/** The approved spec Run, not merely another old Run of this issue. The
 * target is already locked; keep the predecessor Run -> machine lock order. */
export async function approvedSpecParkHandoff(client: Pick<PoolClient, 'query'>, actor: Actor, runId: string, issueId: string, attemptId?: string, readOnly = false) {
  const { rows: [approval] } = await client.query<ApprovedSpecHandoff>(`SELECT predecessor.id AS "previousRunId",${factoryProgressAtSql} AS "progressAt",
    t.id AS "taskId",a.id AS "attemptId",t."sourceEventId",t.revision,a.status AS "attemptStatus",clock_timestamp() AS "checkedAt"
    FROM factory_tasks t
    JOIN factory_attempts a ON a.id=t."attemptId" AND a."taskId"=t.id
    JOIN agent_runs r ON r.id=a."runId" AND r."userId"=t."userId"
    JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId" AND b."workspaceId"=r."workspaceId"
    JOIN factory_spec_approvals approval ON approval."taskId"=t.id AND approval."userId"=t."userId"
      AND approval."sourceEventId"=t."sourceEventId" AND approval."sourceEventId"::text=a.output->>'requestEpoch'
      AND approval.result#>>'{binding,taskId}'=t.id::text AND approval.result#>>'{binding,attemptId}'=a.id::text
    JOIN factory_attempts spec ON spec.id=approval."attemptId" AND spec."taskId"=t.id AND spec.stage='spec' AND spec.status='passed'
    JOIN agent_runs predecessor ON predecessor.id=spec."runId" AND predecessor."userId"=t."userId"
    LEFT JOIN factory_candidates c ON c.id=t."candidateId" AND c."taskId"=t.id
    LEFT JOIN run_checkpoints cp ON cp."runId"=r.id AND cp."userId"=t."userId"
    WHERE r.id=$1 AND t."userId"=$2 AND t."workspaceId"=$3 AND t."issueId"=$4
      AND (t.status='running' OR ($5::uuid IS NOT NULL AND t.status='blocked')) AND a.stage='execute' AND ($5::uuid IS NULL OR a.id=$5)
      AND r."workspaceId"=$3 AND r."issueId"=$4 AND r.status='queued'
      AND r."stopRequestedAt" IS NULL AND r."deletedAt" IS NULL AND r."startedAt" IS NULL
      AND r."sessionId" IS NULL AND r."deviceTokenId" IS NULL AND r."worktreePath" IS NULL AND r."leaseExpiresAt" IS NULL
      AND predecessor."workspaceId"=$3 AND predecessor."issueId"=$4 AND predecessor.kind='plan' AND predecessor.status='succeeded'
      AND predecessor."stopReason"='submitted' AND predecessor."sessionId" IS NOT NULL
      AND (predecessor."leaseExpiresAt" IS NULL OR predecessor."leaseExpiresAt"<=now())
      ${readOnly ? '' : 'FOR UPDATE OF predecessor'}`, [runId, actor.userId, actor.workspaceId, issueId, attemptId ?? null])
  return approval
}

const currentWindow = (approval: ApprovedSpecHandoff | undefined, cap = Number.POSITIVE_INFINITY) => {
  if (!approval || approval.attemptStatus !== 'running') return null
  const { taskId, attemptId, sourceEventId, revision } = approval
  const deadlineMs = Math.min(cap, factoryStageProgressDeadline('execute', approval.progressAt))
  return approval.checkedAt.getTime() < deadlineMs ? { taskId, attemptId, sourceEventId, revision, deadlineMs } : null
}

/** Lock Task before any Run/machine or native allocation lock. Only an original,
 * physically unallocated native Factory target needs the startup deadline.
 * Already-owned allocations and other Run families keep their existing path. */
export async function lockUnallocatedFactorySpecHandoff(client: PoolClient, actor: Actor, runId: string):
  Promise<{ state: 'outside' | 'closed' } | { state: 'current'; deadline: Date }> {
  const { rows: [run] } = await client.query<Parameters<typeof hasApprovedFirstTaskCheckout>[1]>(`SELECT r.*
    FROM agent_runs r JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId" AND b."workspaceId"=r."workspaceId"
    LEFT JOIN thread_machines m ON m."runId"=r.id
    WHERE r.id=$1 AND r."userId"=$2 AND r."workspaceId"=$3 AND r.status='queued' AND r."stopRequestedAt" IS NULL
      AND r."deletedAt" IS NULL AND r."startedAt" IS NULL AND r."sessionId" IS NULL AND r."deviceTokenId" IS NULL AND r."worktreePath" IS NULL
      AND r."finishedAt" IS NULL AND r."leaseExpiresAt" IS NULL
      AND (m."runId" IS NULL OR (m."ownerId"=b."ownerId" AND m."workspaceId"=b."workspaceId" AND m."botId"=b."botId"
        AND (${pristineNativeThreadPlaceholderSql})))`,
  [runId, actor.userId, actor.workspaceId])
  if (!run?.issueId || !await hasApprovedFirstTaskCheckout(client, run)) return { state: 'outside' }
  const { issueId } = run
  const readWindow = () => approvedSpecParkHandoff(client, actor, runId, issueId, undefined, true)
  const expected = currentWindow(await readWindow())
  if (!expected) return { state: 'closed' }
  const task = await client.query(`SELECT 1 FROM factory_tasks t WHERE t.id=$1 AND t."userId"=$2
    AND t."workspaceId"=$3 AND t."issueId"=$4 AND t."attemptId"=$5 AND t."sourceEventId"=$6 AND t.revision=$7
    AND t.status='running' AND t.stage='execute' FOR UPDATE OF t`,
  [expected.taskId, actor.userId, actor.workspaceId, issueId, expected.attemptId, expected.sourceEventId, expected.revision])
  const current = task.rowCount ? currentWindow(await readWindow(), expected.deadlineMs) : null
  return current && current.taskId === expected.taskId && current.attemptId === expected.attemptId &&
    current.sourceEventId === expected.sourceEventId && current.revision === expected.revision
    ? { state: 'current', deadline: new Date(current.deadlineMs) } : { state: 'closed' }
}
