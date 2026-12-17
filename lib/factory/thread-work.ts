import 'server-only'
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
  const { rows: [run] } = await tx.query(`SELECT d.kind AS "deviceKind",r."agentDefinition"->>'harness' AS harness,
      r."agentDefinition"#>>'{projectExecution,repositoryKey}' AS repository
    FROM agent_runs r JOIN devices d ON d.id=r."deviceId" AND d."ownerId"=r."userId"
    WHERE r.id=$1 AND r."userId"=$2 AND r."workspaceId"=$3 AND r.thread_id=$4 AND r."issueId" IS NULL
      AND r."botId" IS NOT DISTINCT FROM $5::uuid AND r.kind='implement' AND r.status='queued' FOR UPDATE OF r`,
    [runId, userId, workspaceId, threadId, botId])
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
  const { rows: [binding] } = await tx.query(`SELECT t.id AS "taskId",a.id AS "attemptId",prior.id AS "priorId",retry.id AS "retryId"
    FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId" AND t."attemptId"=a.id
    JOIN agent_runs prior ON prior.id=a."runId" AND prior.thread_id=t.thread_id AND prior."userId"=t."userId"
      AND prior."workspaceId"=t."workspaceId" AND prior."botId" IS NOT DISTINCT FROM t."botId"
    JOIN agent_runs retry ON retry."retryOf"=prior.id AND retry.thread_id=prior.thread_id AND retry."userId"=prior."userId"
      AND retry."workspaceId"=prior."workspaceId" AND retry."botId" IS NOT DISTINCT FROM prior."botId"
      AND retry."deviceId"=prior."deviceId" AND retry."deviceRepoId"=prior."deviceRepoId" AND retry.kind=prior.kind
      AND retry."agentDefinition"->'projectExecution'=prior."agentDefinition"->'projectExecution'
    WHERE prior."userId"=$1 AND ($2::uuid IS NULL OR prior.id=$2) AND ($3::uuid IS NULL OR retry.id=$3)
      AND t.stage='execute' AND t.status='running' AND a.status='running'
      AND prior."issueId" IS NULL AND prior."deletedAt" IS NULL AND prior."stopRequestedAt" IS NULL
      AND retry."issueId" IS NULL AND retry."deletedAt" IS NULL AND retry."stopRequestedAt" IS NULL
      AND retry.status='queued' AND
        ((prior."stopReason"='device_lost' AND prior.status='failed') OR
         (prior."stopReason"='quota_exhausted' AND prior.status IN ('paused','failed')))
    ORDER BY retry."createdAt",retry.id LIMIT 1 FOR UPDATE OF t,a`, [userId, previousRunId, retryRunId])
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
  const { rows:[binding] } = await tx.query<{stage:string}>(`SELECT t.stage FROM factory_tasks t
    JOIN factory_attempts a ON a.id=t."attemptId" AND a."taskId"=t.id AND a.status='running'
    JOIN agent_runs r ON r.id=a."runId" AND r."userId"=t."userId" AND r.thread_id=t.thread_id
      AND r."workspaceId"=t."workspaceId" AND r."botId" IS NOT DISTINCT FROM t."botId"
    WHERE t.id=$1 AND t."userId"=$2 AND t.status='running' AND t.stage IN ('execute','review')
      AND r.id=$3 AND r."deviceId"=$4 AND r."issueId" IS NULL AND r."deletedAt" IS NULL
      AND r."stopRequestedAt" IS NULL AND r.status='queued' FOR UPDATE OF t`,
    [scope.taskId, scope.userId, scope.runId, scope.deviceId])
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

type ThreadRunOutcome = {
  taskId: string; attemptId: string; outcome: ThreadFactoryRoute['outcome']; status: string; stopReason: string;
  sessionId: string | null; hasResponse: boolean; hasChanges: boolean; publicationStatus: string | null; pullUrl: string | null;
  threadId: string; sourceEventId: string; commit: string | null; remote: string | null; deviceId: string | null;
}

/** The existing completion handler and PR worker share this reducer; read the
 * current attempt, durable Run and existing PR receipt, never a worker claim.
 * PR delivery is not review approval, merging, or deployment. */
export async function settleFactoryThreadWork(tx: PoolClient, userId: string, runId: string) {
  if (await adoptThreadExecutionRetry(tx, userId, runId, null)) return true
  const { rows: [run] } = await tx.query<ThreadRunOutcome>(`SELECT t.id AS "taskId",a.id AS "attemptId",
      t.route->>'outcome' AS outcome,t.thread_id AS "threadId",t."sourceEventId",r.status,r."stopReason",r."sessionId",r."deviceId",
      (COALESCE(NULLIF(btrim(r."lastReply"),''),NULLIF(btrim(r.report->>'summary'),'')) IS NOT NULL OR EXISTS (
        SELECT 1 FROM run_chunks ch WHERE ch."runId"=r.id AND ch.chunk->>'type' IN ('text-delta','text')
          AND COALESCE(NULLIF(btrim(ch.chunk->>'delta'),''),NULLIF(btrim(ch.chunk->>'text'),'')) IS NOT NULL)) AS "hasResponse",
      CASE WHEN jsonb_typeof(r.report->'filesChanged')='array' THEN jsonb_array_length(r.report->'filesChanged')>0 ELSE false END AS "hasChanges",
      p.status AS "publicationStatus",p."pullRequest"->>'url' AS "pullUrl",p."pullRequest"->>'headSha' AS commit,p."remoteUrl" AS remote
    FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId" AND t."attemptId"=a.id
    JOIN agent_runs r ON r.id=a."runId" AND r."userId"=t."userId" AND r."workspaceId"=t."workspaceId"
      AND r.thread_id=t.thread_id AND r."botId" IS NOT DISTINCT FROM t."botId" AND r."issueId" IS NULL
    LEFT JOIN run_publications p ON p."runId"=r.id AND p."userId"=r."userId" AND p.thread_id=t.thread_id
    WHERE r.id=$1 AND t."userId"=$2 AND t.status='running' AND t.stage='execute' AND a.status='running'
      AND r.status IN ('succeeded','failed','stopped','cancelled') FOR UPDATE OF t,a`, [runId, userId])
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
  else [status, reason] = ['passed', 'The requested answer is available in the Thread.']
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
  const { rows: [work] } = await tx.query<ThreadFactoryWorkView>(`SELECT t.stage,t.status,t.reason,
    CASE WHEN p.status='published' THEN p."pullRequest"->>'url' END AS "pullRequestUrl"
    FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId"
    JOIN agent_runs r ON r.id=a."runId" AND r.thread_id=t.thread_id AND r."userId"=t."userId" AND r."workspaceId"=t."workspaceId"
    JOIN threads th ON th.id=t.thread_id AND th.owner_id=t."userId" AND th.workspace_id=t."workspaceId" AND th.archived_at IS NULL
    LEFT JOIN factory_candidates c ON c.id=t."candidateId" AND c."taskId"=t.id
    LEFT JOIN run_publications p ON p."runId"=COALESCE(c."runId",r.id) AND p.thread_id=th.id AND p."userId"=r."userId"
    WHERE r.id=$1 AND r."userId"=$2 AND r."workspaceId"=$3 AND r."deletedAt" IS NULL LIMIT 1`,
    [owner.runId, owner.userId, owner.workspaceId])
  return work ?? null
}
