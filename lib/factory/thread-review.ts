import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { FactoryError, type FactoryEvidence } from './contract'
import { withFactoryBackgroundWorkspace } from './background-workspace'
import { configureFactoryCheck, validatedFactoryCheck } from './checks'
import { freezeQueuedFactoryWorker } from './dispatch'
import { hasFactoryVisualEvidence, factoryEvidenceBlockReason, FACTORY_VISUAL_EVIDENCE_REQUIRED } from './evidence'
import { factoryCheckIndependent } from './check-independence'
import { factoryReviewVerdict } from './validation'
import { factoryCheckDispatchUnavailable } from './check-dispatch'
import { criterionVerificationStatus, runReport } from '@mikka/protocol/run'
import { threadChanged } from '../live/panels'
import { factoryEventId } from './event-id'
import { executionRouteForRun, recordExecutionRoute } from './execution-route'
import { addFactoryAttempt } from './initial-route'
import { writeTransaction } from '../operations/write-transaction'
import type { ThreadFactoryTask } from './thread-work'

type Producer = {
  deviceId: string; agentId: string; deviceKind: 'local' | 'cloud'; environment: string | null; repoKey: string;
}

/** The ordinary Factory recovery loop calls this for a pending review, just
 * as it starts other Factory stages. The admitted producer selects the
 * repository/place; a fresh native session checks the verified PR SHA. */
export async function dispatchThreadReview(pool: Pool, userId: string, id: string, producerRunId: string) {
  return withFactoryBackgroundWorkspace(pool, userId, { kind: 'run', id: producerRunId }, async () => {
    const queued = await writeTransaction(pool, async tx => {
      const { rows: [task] } = await tx.query<ThreadFactoryTask>(`SELECT t.*,t.thread_id AS "threadId"
        FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId" AND a."taskId"=t.id AND a."runId" IS NULL
        JOIN factory_candidates c ON c.id=t."candidateId" AND c."taskId"=t.id AND c."runId"=$3
        WHERE t.id=$1 AND t."userId"=$2 AND t.thread_id IS NOT NULL AND t.stage='review' AND t.status='pending'
        AND a.stage='review' AND a.status='pending' FOR UPDATE OF t`, [id, userId, producerRunId])
      if (!task) return null
      await tx.query('SAVEPOINT thread_review_admission')
      try {
        const { rows: [producer] } = await tx.query<Producer>(`SELECT r."deviceId",r."agentId",d.kind AS "deviceKind",
            th.environment_id AS environment,repo."repoPath" AS "repoKey"
          FROM agent_runs r JOIN threads th ON th.id=r.thread_id AND th.owner_id=r."userId" AND th.workspace_id=r."workspaceId"
          JOIN devices d ON d.id=r."deviceId" AND d."ownerId"=r."userId"
          JOIN device_repos repo ON repo.id=r."deviceRepoId" AND repo."userId"=r."userId" AND repo."deviceId"=d.id
          WHERE r.id=$1 AND r."userId"=$2 AND th.id=$3 AND th.workspace_id=$4
            AND th.bot_id IS NOT DISTINCT FROM $5::uuid AND th.issue_id IS NULL AND th.archived_at IS NULL
            AND r."issueId" IS NULL AND r."deletedAt" IS NULL AND r.status='succeeded' AND repo."remoteUrl" IS NOT NULL`,
          [producerRunId, userId, task.threadId, task.workspaceId, task.botId])
        if (!producer) throw new FactoryError('factoryCheckBindingMismatch')
        const { codeReviewConfiguration } = await import('../code-review/settings-storage')
        const { withDatabaseClient } = await import('../db')
        const config = await withDatabaseClient(tx, () => codeReviewConfiguration(task.workspaceId))
        const machine = producer.deviceKind === 'cloud' ? { kind:'cloud' as const }
          : { kind:'device' as const, deviceId:producer.deviceId, agentId:producer.agentId }
        const native = producer.deviceKind === 'cloud' ? (await import('../threads/queue-cloud')).queueStandaloneCloud
          : (await import('../threads/queue-device')).queueStandaloneDevice
        const { runId } = await native(tx, { userId, workspaceId:task.workspaceId, botId:task.botId, threadId:task.threadId, machine,
          environmentId:producer.environment, repositoryKey:producer.repoKey, review:true,
          message: 'Review the verified Factory candidate.',
          ...(config.model ? { model:{ id:config.model } } : {}) })
        const check = await configureFactoryCheck(tx,task,runId,undefined,config)
        if (check?.reviewConfig) {
          const { factoryReviewPreferences } = await import('../code-review/configuration')
          const { rows:[row] } = await tx.query<{prompt:string}>('SELECT prompt FROM agent_runs WHERE id=$1',[runId])
          const preferences = factoryReviewPreferences(check.reviewConfig,row.prompt)
          if (preferences) await tx.query('UPDATE agent_runs SET prompt=prompt || $2 WHERE id=$1', [runId, preferences])
        }
        await freezeQueuedFactoryWorker(tx,task,runId)
        const { rows: [run] } = await tx.query(`SELECT "agentDefinition"->>'harness' AS harness
          FROM agent_runs WHERE id=$1 AND "userId"=$2 AND thread_id=$3 AND "workspaceId"=$4 AND "issueId" IS NULL
            AND kind='acceptance' AND "agentDefinition"->>'readOnly'='true'`, [runId,userId,task.threadId,task.workspaceId])
        if (!run) throw new FactoryError('factoryRunMismatch')
        await recordExecutionRoute(tx,{taskId:task.id,attemptId:task.attemptId},executionRouteForRun({ deviceKind:producer.deviceKind,harness:run.harness }))
        await tx.query(`UPDATE factory_attempts SET status='running',"runId"=$2,"candidateId"=$3 WHERE id=$1`,
          [task.attemptId,runId,task.candidateId])
        await tx.query(`UPDATE factory_tasks SET status='running',revision=revision+1,"updatedAt"=now() WHERE id=$1`,[task.id])
        await tx.query('INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4)', [
          task.id, factoryEventId('dispatch-v2',task.attemptId), JSON.stringify({ stage:'review', candidateId:task.candidateId }), JSON.stringify({runId})])
        await threadChanged(tx,producerRunId)
        await tx.query('RELEASE SAVEPOINT thread_review_admission')
        return { runId,workspaceId:task.workspaceId,deviceId:producer.deviceKind === 'local' ? producer.deviceId : null }
      } catch (error) {
        if (!factoryCheckDispatchUnavailable(error) && !(error instanceof FactoryError && error.code === 'factoryCheckBindingMismatch')) throw error
        await tx.query('ROLLBACK TO SAVEPOINT thread_review_admission')
        await tx.query('RELEASE SAVEPOINT thread_review_admission')
        const reason = `Independent check prerequisite unavailable: ${error.code}`
        await tx.query(`UPDATE factory_attempts SET status='blocked',reason=$2,"finishedAt"=now() WHERE id=$1`,[task.attemptId,reason])
        await tx.query(`UPDATE factory_tasks SET status='blocked',reason=$2,revision=revision+1,"updatedAt"=now() WHERE id=$1`,[task.id,reason])
        await tx.query('INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4)',[
          task.id,factoryEventId('check-dispatch-unavailable',task.attemptId),JSON.stringify({stage:'review',candidateId:task.candidateId}),
          JSON.stringify({status:'blocked',reason}),
        ])
        await threadChanged(tx,producerRunId)
        return { blocked:true as const }
      }
    })
    if (queued && 'blocked' in queued) return 'blocked'
    if (!queued) return null
    const { wakeThreadRun } = await import('../threads/standalone')
    await wakeThreadRun(userId,queued.workspaceId,queued.runId,queued.deviceId)
    return 'started'
  })
}

/** Existing exact-head/read-only and independence rules decide a review. The
 * Factory may hand it to a person; this path cannot merge or deploy it. */
export async function settleThreadReview(tx: PoolClient, userId: string, runId: string) {
  const { rows: [work] } = await tx.query<ThreadFactoryTask & { checkRun: typeof import('../db/schema').agentRuns.$inferSelect; candidateSha:string; candidateEnvironment:string }>(
    `SELECT t.*,t.thread_id AS "threadId",to_jsonb(r) AS "checkRun",c.sha AS "candidateSha",c.environment AS "candidateEnvironment"
      FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId" AND a."taskId"=t.id AND a.status='running' AND a.stage='review'
      JOIN factory_candidates c ON c.id=t."candidateId" AND c."taskId"=t.id
      JOIN agent_runs r ON r.id=a."runId" AND r."userId"=t."userId" AND r."workspaceId"=t."workspaceId" AND r.thread_id=t.thread_id
      WHERE t."userId"=$1 AND r.id=$2 AND t.stage='review' AND t.status='running' AND r."issueId" IS NULL
        AND r.status IN ('succeeded','failed','stopped','cancelled') FOR UPDATE OF t,a`, [userId,runId])
  if (!work) return false
  const check=work.checkRun
  const parsed=runReport.safeParse(check.report)
  const report=parsed.success ? parsed.data : null
  const evidence: FactoryEvidence[] = report && check.sessionId && check.finishedAt ? [
    { artifact:`run-report:${runId}`, kind:'report', runId, sessionId:check.sessionId, candidateId:work.candidateId,
      sha:work.candidateSha, environment:work.candidateEnvironment, recordedAt:new Date(check.finishedAt).toISOString() },
  ] : []
  let verified = false
  try {
    verified = Boolean(report && evidence.length && await factoryCheckIndependent(tx,work,runId) &&
      await validatedFactoryCheck(tx,work,runId,evidence))
  } catch (error) { if (!(error instanceof FactoryError)) throw error }
  const verdict = report ? factoryReviewVerdict(report) : null
  const hasVisual = verified && await hasFactoryVisualEvidence(tx, work)
  const accepted = verified && verdict !== 'changes_requested' && hasVisual
  const status = check.status === 'cancelled' ? 'cancelled' : accepted ? 'passed' : 'blocked'
  const reason = status === 'cancelled' ? 'Independent review cancelled.'
    : verified && !hasVisual ? factoryEvidenceBlockReason(FACTORY_VISUAL_EVIDENCE_REQUIRED)
    : !accepted ? 'Independent review needs attention; the PR was not accepted.'
    : verdict === 'needs_judgment' ? 'Single review completed; the person must judge its ambiguous findings'
    : report?.criteria?.some(c => criterionVerificationStatus(c) === 'unverified')
      ? 'Single review completed with unverified observations and their reasons'
      : 'Single review passed on the fixed candidate; the person makes the merge decision.'
  await tx.query(`UPDATE factory_attempts SET status=$2,reason=$3,"sessionId"=$4,evidence=$5,"finishedAt"=now()
     WHERE id=$1`, [work.attemptId,status,reason,check.sessionId,JSON.stringify(evidence)])
  if (accepted) {
    const attemptId = await addFactoryAttempt(tx,work,'approval',reason)
    await tx.query(`UPDATE factory_tasks SET stage='approval',status='pending',"attemptId"=$2,reason=$3,
      revision=revision+1,"updatedAt"=now() WHERE id=$1`, [work.id,attemptId,reason])
  } else await tx.query(`UPDATE factory_tasks SET status=$2,reason=$3,revision=revision+1,"updatedAt"=now() WHERE id=$1`, [work.id,status,reason])
  await tx.query('INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4)', [
    work.id, factoryEventId('check-completion',runId), JSON.stringify({ stage:'review',runId }), JSON.stringify({status,verdict}),
  ])
  await threadChanged(tx,runId)
  return true
}
