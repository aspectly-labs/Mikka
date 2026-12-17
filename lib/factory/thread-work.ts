import 'server-only'
import { lockClaimedThreadWork, lockCompletedThreadExecution, readExactThreadRetry, readOwnedThreadWorkResult, readQueuedThreadExecution } from '../tenant-data/factory-thread-runs'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { deploymentSwitch } from '../deployment-switches'
import { requireProjectResourceLease } from '../project-resources/store'
import { FactoryError, routeSchema, type FactoryStatus } from './contract'
import { factoryEventId } from './event-id'
import { executionRouteForRun, recordExecutionRoute } from './execution-route'
import { addFactoryAttempt, insertFactoryRoute } from './initial-route'
import { armDueTimerAfterCommit } from '../due-timer'

const route = routeSchema.omit({ issueId: true }).extend({
  outcome: z.enum(['answer', 'pull_request', 'detect']),
  origin: z.enum(['manual', 'schedule', 'eve']),
})
export type ThreadFactoryRoute = z.infer<typeof route>
export type ThreadFactoryTask = Omit<import('./store').FactoryTask, 'issueId' | 'workspaceId' | 'route'> & {
  issueId: null; workspaceId: string; threadId: string; route: ThreadFactoryRoute & { flowVersion: 2 };
}
export type FactoryCheckWork = import('./store').FactoryTask | ThreadFactoryTask

export function threadWorkRoute(sourceEventId: string, origin: ThreadFactoryRoute['origin'], outcome: ThreadFactoryRoute['outcome']) {
  return route.parse({ sourceEventId, eventId: factoryEventId('thread-route',sourceEventId),
    outcome, origin, rationale: 'Accepted Thread work; execute the requested outcome without an unnecessary plan.' })
}

export type ThreadWork = {
  userId: string; workspaceId: string; threadId: string; botId: string | null;
  sourceEventId: string; fingerprint: string; outcome: ThreadFactoryRoute['outcome']; origin: ThreadFactoryRoute['origin'];
}

/** Existing owner-dispatch transaction holds the workspace lease and the source
 * receipt (manual request or current Schedule occurrence). The queue callback
 * is only the already admitted native executor, not a second dispatcher. */
export async function admitFactoryThreadWork(tx: PoolClient, work: ThreadWork, queue: () => Promise<string>) {
  if (!deploymentSwitch('factoryRouting') || !deploymentSwitch('factoryLifecycle')) throw new FactoryError('factoryLifecycleUnavailable')
  requireProjectResourceLease(work.userId, work.workspaceId)
  const { userId, workspaceId, threadId, botId, sourceEventId, fingerprint, outcome, origin } = work
  const resolved = threadWorkRoute(sourceEventId,origin,outcome)
  const { rowCount } = await tx.query(`SELECT 1 FROM threads WHERE id=$1 AND owner_id=$2 AND workspace_id=$3
    AND bot_id IS NOT DISTINCT FROM $4::uuid AND issue_id IS NULL AND kind='work' AND archived_at IS NULL FOR UPDATE`,
    [threadId, userId, workspaceId, botId])
  if (!rowCount) throw new FactoryError('factoryNotFound')
  const { rows: [prior] } = await tx.query(`SELECT e.request->>'fingerprint' AS fingerprint,e.result->>'runId' AS "runId"
    FROM factory_tasks t JOIN factory_events e ON e."taskId"=t.id AND e."eventId"=$4
    WHERE t.thread_id=$1 AND t."userId"=$2 AND t."sourceEventId"=$3`,
    [threadId, userId, sourceEventId, resolved.eventId])
  if (prior) {
    if (prior.fingerprint !== fingerprint) throw new FactoryError('factoryReplayMismatch')
    return prior.runId as string
  }
  const task = await insertFactoryRoute(tx, { userId, workspaceId, threadId, botId }, resolved)
  const runId = await queue()
  const { rows: [run] } = await readQueuedThreadExecution(tx, runId, userId, workspaceId, threadId, botId)
  if (!run || (outcome === 'pull_request' && !run.repository?.startsWith('v2/github.com/'))) throw new FactoryError('factoryRunMismatch')
  await recordExecutionRoute(tx, { taskId: task.id, attemptId: task.attemptId }, executionRouteForRun(run))
  await tx.query(`UPDATE factory_attempts SET "runId"=$2,status='running' WHERE id=$1`, [task.attemptId, runId])
  await tx.query(`UPDATE factory_tasks SET status='running',revision=2,"updatedAt"=now() WHERE id=$1`, [task.id])
  await tx.query('INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4)',
    [task.id, resolved.eventId, JSON.stringify({ ...resolved, fingerprint }), JSON.stringify({ runId, threadId })])
  return runId
}

/** Existing run recovery is the only retry creator. Adopt its exact same
 * Thread and checkout receipt; never dispatch another execution from here. */
async function adoptThreadExecutionRetry(tx: PoolClient, userId: string, previousRunId: string | null, retryRunId: string | null) {
  const { rows: [binding] } = await readExactThreadRetry(tx, userId, previousRunId, retryRunId)
  if (!binding) return false
  await tx.query('UPDATE factory_attempts SET "runId"=$2 WHERE id=$1', [binding.attemptId, binding.retryId])
  await tx.query('UPDATE factory_tasks SET revision=revision+1,"updatedAt"=now() WHERE id=$1', [binding.taskId])
  await tx.query('INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4)', [
    binding.taskId, factoryEventId('adopt-retry', binding.retryId), JSON.stringify({ kind: 'adopt_retry', previousRunId: binding.priorId }),
    JSON.stringify({ runId:binding.retryId }),
  ])
  return true
}

/** Usual Factory claim authenticates the current attempt. Thread-specific
 * authorization (tenant, binding, checkout, credential) remains at its
 * existing device/cloud admission boundary. This never grants a write. */
export async function guardFactoryThreadClaim(tx: PoolClient, scope: { userId: string; deviceId: string; runId: string; taskId: string }) {
  await adoptThreadExecutionRetry(tx, scope.userId, null, scope.runId)
  const { rows:[binding] } = await lockClaimedThreadWork(tx, scope.taskId, scope.userId, scope.runId, scope.deviceId)
  if (!binding) throw new FactoryError('factoryClaimStale')
  return binding.stage === 'review' ? (await import('./checks')).factoryCheckAssignment(tx,scope.userId,scope.runId) : {}
}

export async function factoryThreadPullAllowed(tx: Pick<PoolClient, 'query'>, userId: string, threadId: string, runId: string) {
  const { rowCount } = await tx.query(`SELECT 1 FROM factory_tasks t JOIN factory_attempts a
    ON a.id=t."attemptId" AND a."taskId"=t.id AND a.status='running'
    WHERE t.thread_id=$1 AND t."userId"=$2 AND a."runId"=$3 AND t.stage='execute' AND t.status='running'
      AND t.route->>'outcome' IN ('detect','pull_request')`, [threadId, userId, runId])
  return rowCount === 1
}

/** The existing completion handler and PR worker share this reducer; read the
 * current attempt, durable Run and existing PR receipt, never a worker claim.
 * PR delivery is not review approval, merging, or deployment. */
export async function settleFactoryThreadWork(tx: PoolClient, userId: string, runId: string) {
  if (await adoptThreadExecutionRetry(tx, userId, runId, null)) return true
  const { rows: [run] } = await lockCompletedThreadExecution(tx, runId, userId)
  if (!run) return (await import('./thread-review')).settleThreadReview(tx,userId,runId)
  if (run.publicationStatus === 'pending' || run.publicationStatus === 'processing') return false
  let status: FactoryStatus
  let reason: string
  if (run.status === 'cancelled') [status, reason] = ['cancelled', 'The run was stopped.']
  else if (run.status === 'stopped' && run.stopReason === 'asked_human') [status, reason] = ['waiting', 'The execution needs an answer from the person.']
  else if (run.status !== 'succeeded') [status, reason] = [run.status === 'failed' ? 'failed' : 'blocked', 'The execution did not deliver a result.']
  else if (run.publicationStatus === 'published' && run.pullUrl && run.commit && /^[a-f0-9]{40}$/.test(run.commit) && run.remote && run.deviceId && run.sessionId)
    [status, reason] = ['passed', 'Verified the existing pull request. Independent review is still required.']
  else if (run.outcome === 'pull_request' || run.publicationStatus || run.hasChanges || !run.hasResponse)
    [status, reason] = ['blocked', 'No requested deliverable was verified.']
  else if (run.outcome === 'answer') [status, reason] = ['passed', 'The requested answer is available in the Thread.']
  else [status, reason] = ['waiting', 'A response is available. Confirm the expected deliverable before marking the work complete.']
  const hasCandidate = status === 'passed' && run.publicationStatus === 'published'
  const output = { runId, ...(hasCandidate ? { pullRequestRunId: runId } : {}) }
  await tx.query(`UPDATE factory_attempts SET status=$2,reason=$3,"sessionId"=$4,output=output || $5,"finishedAt"=now() WHERE id=$1`,
    [run.attemptId, status, reason, run.sessionId, JSON.stringify(output)])
  if (hasCandidate) {
    const candidateId = factoryEventId('run-candidate', runId)
    await tx.query(`INSERT INTO factory_candidates (id,"taskId","runId",sha,kind,repository,environment,scope)
      VALUES ($1,$2,$3,$4,'repository',$5,$6,$7)`,
    [candidateId, run.taskId, runId, run.commit, run.remote, `device:${run.deviceId}`, `thread:${run.threadId}`])
    await tx.query('UPDATE factory_attempts SET "candidateId"=$2 WHERE id=$1', [run.attemptId, candidateId])
    const attemptId = await addFactoryAttempt(tx, { id: run.taskId, candidateId, sourceEventId: run.sourceEventId }, 'review', reason)
    await tx.query(`UPDATE factory_tasks SET stage='review',status='pending',"attemptId"=$2,"candidateId"=$3,reason=$4,
      revision=revision+1,"updatedAt"=now() WHERE id=$1`, [run.taskId, attemptId, candidateId, reason])
    armDueTimerAfterCommit(tx,'run-recovery')
  } else await tx.query(`UPDATE factory_tasks SET status=$2,reason=$3,revision=revision+1,"updatedAt"=now() WHERE id=$1`, [run.taskId, status, reason])
  await tx.query('INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4)', [
    run.taskId, factoryEventId('run-completion', runId), JSON.stringify({ kind: 'run_completion', runId }), JSON.stringify({ status: hasCandidate ? 'pending' : status, stage: hasCandidate ? 'review' : 'execute', ...output }),
  ])
  return true
}

export type ThreadFactoryWorkView = {
  stage: 'execute' | 'review' | 'approval'; status: FactoryStatus; reason: string; pullRequestUrl: string | null;
}

/** Used by the existing Thread detail after its own ACL. Never read another
 * user's Factory attempt, even when looking at a shared Thread. */
export async function readThreadFactoryWork(tx: Pick<PoolClient, 'query'>, owner: { userId: string; workspaceId: string; runId: string }) {
  const { rows: [work] } = await readOwnedThreadWorkResult(tx, owner.runId, owner.userId, owner.workspaceId)
  return work ?? null
}
