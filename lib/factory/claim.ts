import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { factoryRunBotMatches } from './run-scope'
import { factoryExecutionKind } from './execution-kind'
import type { PoolClient } from 'pg';
import { FactoryError } from './contract';
import type { createFactoryStore, FactoryTask } from './store';
import type { FactoryWorkspaceBoundary } from './background-workspace'
import { agentRuns, factoryAttempts, factoryTasks } from '../db/schema'
import { deviceIsOnline } from '../device-presence'
import { questionExpired, type FactoryQuestion } from './questions/contract'
import { failedQuestionSource, questionLinkMatches, questionPlanContinuation, questionRuns } from './questions/execution-continuation'

const dialect = new PgDialect()

/** Run lineage lookup is read-only; task lock precedes issue/access and run locks. */
export async function factoryClaimTask(tx: PoolClient, runId: string) {
  const query = dialect.sqlToQuery(sql`WITH RECURSIVE lineage AS (
    SELECT id,"retryOf",0 AS depth,ARRAY[id] AS seen FROM ${agentRuns} WHERE id=${runId}
    UNION ALL SELECT r.id,r."retryOf",l.depth+1,l.seen||r.id FROM ${agentRuns} r
      JOIN lineage l ON r.id=l."retryOf" WHERE l.depth<32 AND NOT r.id=ANY(l.seen)
    ) SELECT DISTINCT t.id,t."userId",t."botId" FROM lineage l
      JOIN ${factoryAttempts} a ON a."runId"=l.id JOIN ${factoryTasks} t ON t.id=a."taskId"
      WHERE t."issueId" IS NOT NULL`);
  const {rows}=await tx.query(query.sql,query.params);
  if(rows.length>1) throw new FactoryError('factoryRunMismatch');
  return rows[0] as {id:string;userId:string;botId:string|null}|undefined;
}

type Run = typeof agentRuns.$inferSelect
type Placement = Parameters<typeof deviceIsOnline>[0] & {
  remoteUrl?: string | null
  repoPath?: string | null
  deviceKind: string
  agentDeviceId: string | null
  harness: string
  harnesses: { harness: string; installed: boolean }[]
}

/** The caller already holds the task, run, device and repository locks. */
async function questionAssignment(tx: PoolClient, task: FactoryTask, run: Run, device: Placement) {
  const unavailable = () => new FactoryError('factoryQuestionContinuationUnavailable')
  const { rows: [q] } = await tx.query<FactoryQuestion>(`SELECT * FROM factory_questions
    WHERE "continuationRunId"=$1 AND "userId"=$2 AND "taskId"=$3 AND "issueId"=$4 FOR UPDATE`,
  [run.id, task.userId, task.id, task.issueId])
  if (!q) throw unavailable()
  if (q.status !== 'resuming' || task.candidateId !== q.candidateId || questionExpired(q))
    throw new FactoryError('factoryQuestionStale')
  const link = run.questionContinuation
  if (run.deletedAt || !questionLinkMatches(q, link) || !deviceIsOnline(device) ||
      !device.harnesses?.some(h => h.harness === device.harness && h.installed)) throw unavailable()
  const [origin] = await questionRuns(tx, task, [q.originRunId], 'share')
  if (!origin || origin.sessionId !== q.originSessionId || origin.deviceId !== run.deviceId ||
      origin.agentId !== run.agentId || origin.deviceRepoId !== run.deviceRepoId) throw unavailable()

  // Cloud relocation retains the worker configuration on its parent computer.
  // Match the locked run before acquiring machine locks, as maintenance does.
  const cloud = device.deviceKind === 'cloud'
  if (device.agentDeviceId !== run.deviceId) {
    if (!cloud) throw unavailable()
    const placement = await tx.query(`SELECT 1 FROM computer_run_bindings b JOIN thread_machines m
      ON m."runId"=b."runId" AND m."ownerId"=b."ownerId" AND m."workspaceId"=b."workspaceId" AND m."botId"=b."botId"
      WHERE b."runId"=$1 AND b."ownerId"=$2 AND m."issueId"=$3 AND m."deviceId"=$4 AND m."repoId"=$5
        AND b."workspaceId"=$6 AND m.state IN ('starting','running') FOR SHARE OF b,m`,
    [run.id, task.userId, task.issueId, run.deviceId, run.deviceRepoId, task.workspaceId])
    if (!placement.rowCount) throw unavailable()
  }
  const { rows: [receipt] } = await tx.query(`SELECT request,result FROM factory_events
    WHERE "taskId"=$1 AND request->>'kind'='question_recover' AND result->>'continuationRunId'=$2`, [task.id, run.id])
  let historyRunId = q.originRunId
  if (run.id !== q.result?.continuationRunId || receipt || (run.continuesRunId && run.continuesRunId !== q.originRunId)) {
    if (!receipt || !run.continuesRunId || receipt.request.userId !== task.userId || receipt.result.questionId !== q.id ||
        receipt.result.historyRunId !== run.continuesRunId || receipt.request.input.expectedFailedRunId !== run.continuesRunId ||
        receipt.result.originRunId !== q.originRunId || receipt.result.originSessionId !== q.originSessionId ||
        receipt.result.task.attemptId !== task.attemptId || receipt.result.task.candidateId !== task.candidateId) throw unavailable()
    const [source] = await questionRuns(tx, task, [run.continuesRunId], 'share')
    const { unclaimed } = await failedQuestionSource(tx, task, q, source, run, cloud)
    historyRunId = source.id
    if (unclaimed) {
      const edge = await questionPlanContinuation(tx, task, task.attemptId)
      if (!edge || edge.sourceRunId !== source.id || edge.questionId !== q.id ||
          edge.continuationRunId !== run.id || edge.historyRunId !== unclaimed.historyRunId) throw unavailable()
      historyRunId = edge.historyRunId
    }
  }
  return {
    continuesRunId: historyRunId,
    resumeSessionId: q.originSessionId,
    followUp: link.followUp,
    followUpContext: link.followUpContext,
    requireSessionResume: true,
    questionId: q.id,
  }
}

/** Local and cloud lease owners run this guard in the same transaction as their claim. */
export function createFactoryClaim(store: ReturnType<typeof createFactoryStore>,
  validateCheck?: (tx: PoolClient, task: FactoryTask, runId: string) => Promise<Record<string, unknown>>,
  workspace?: FactoryWorkspaceBoundary) {
  return async (tx: PoolClient, userId: string, deviceId: string, runId: string, routedTask?: { id: string }): Promise<Record<string, unknown>> => {
    const taskId = routedTask?.id ?? (await factoryClaimTask(tx, runId))?.id
    if (!taskId) return {}
    const task = await store.lockTask(tx, userId, taskId)
    const { rows: [attempt] } = await tx.query('SELECT status,"runId","candidateId" FROM factory_attempts WHERE id=$1 AND "taskId"=$2 FOR SHARE', [task.attemptId, task.id])
    if (task.status !== 'running' || attempt?.status !== 'running' || attempt.runId !== runId || attempt.candidateId !== task.candidateId)
      throw new FactoryError('factoryClaimStale')
    const { rows: [run] } = await tx.query<Run>('SELECT * FROM agent_runs WHERE id=$1 FOR UPDATE', [runId])
    if (!run || run.userId !== userId || run.issueId !== task.issueId || run.workspaceId !== task.workspaceId ||
        !(await factoryRunBotMatches(tx, task, run)) || run.deviceId !== deviceId || run.status !== 'queued' || run.stopRequestedAt)
      throw new FactoryError('factoryRunMismatch')
    const repo = task.stage === 'execute' ? ',repo."remoteUrl",repo."repoPath"' : ''
    const presence = run.questionContinuation
      ? ',a.harness,a."deviceId" AS "agentDeviceId",d."sessionOpenedAt",d."sessionClosedAt",d.harnesses,d.kind AS "deviceKind"' : ''
    const { rows: [device] } = await tx.query<Placement>(`SELECT a.id${repo}${presence} FROM agents a
      JOIN device_repos repo ON repo.id=$2 AND repo."deviceId"=$3 AND repo."userId"=$4
      JOIN devices d ON d.id=$3 AND d."ownerId"=$4 AND d.enabled=true
      WHERE a.id=$1 AND a."userId"=$4 FOR SHARE OF a,repo,d`, [run.agentId, run.deviceRepoId, deviceId, userId])
    if (!device) throw new FactoryError('factoryRunMismatch')
    let continuation = {}
    if (run.questionContinuation) {
      // The run and its placement can block. Refresh the live principal and
      // issue/source access under the held lease before using the question.
      const recheck = () => store.readTask(tx, userId, task.id)
      if (workspace) await workspace(userId, task.id, recheck, tx)
      else await recheck()
      continuation = await questionAssignment(tx, task, run, device)
    }
    const checking = run.questionContinuation ? run.kind === 'acceptance' : task.stage === 'review'
    let assignment = {}
    if (checking) {
      if (!validateCheck) throw new FactoryError('factoryDispatchAdapterRequired')
      assignment = await validateCheck(tx, task, runId)
    }
    return {
      ...assignment,
      ...continuation,
      ...(task.stage === 'execute' ? { factoryExecuteKind: factoryExecutionKind(device, run.agentDefinition?.readOnly) } : {}),
      preserveQuestionWorktree: true,
    }
  }
}
