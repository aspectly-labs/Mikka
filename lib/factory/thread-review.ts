import 'server-only'
import { z } from 'zod'
import { appendThreadReviewerPrompt, lockCompletedThreadReview, lockPendingThreadReview, readPendingThreadReviewRoute, readThreadReviewer, readThreadReviewProducer } from '../tenant-data/factory-thread-runs'
import type { Pool, PoolClient } from 'pg'
import { FactoryError, type FactoryEvidence } from './contract'
import { ActionFailureError } from '../action-error'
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
import { REVIEW_MODEL_CATALOGUE_UNCONFIRMED, StandaloneModelNotOffered, StandaloneReviewModelUnconfirmed } from '../threads/standalone-input'
import { reviewModel } from '../code-review/settings-contract'

// Private pending-attempt metadata, not a credential or run authorization.
const reviewRouteReceipt = z.strictObject({
  requested: reviewModel,
  harness: z.enum(['codex', 'claude_code']),
  model: z.string().min(1).max(200),
  source: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('api_key'), keyId: z.uuid() }),
    z.strictObject({ kind: z.literal('subscription'), connectionId: z.uuid() }),
    z.strictObject({ kind: z.literal('credits') }),
  ]),
  connectionRevision: z.string().regex(/^\d{1,19}$/).optional(),
}).refine(route => (route.source.kind === 'subscription') === Boolean(route.connectionRevision))

/** The ordinary Factory recovery loop calls this for a pending review, just
 * as it starts other Factory stages. The admitted producer selects the
 * repository/place; a fresh native session checks the verified PR SHA. */
export async function dispatchThreadReview(pool: Pool, userId: string, id: string, producerRunId: string) {
  return withFactoryBackgroundWorkspace(pool, userId, { kind:'thread-review',id,producerRunId }, async workspaceId => {
    let confirmInitialCredits: ((client: PoolClient) => Promise<boolean>) | undefined
    const queued = await writeTransaction(pool, async tx => {
      const { rows: [task] } = await lockPendingThreadReview(tx,userId,id,producerRunId,workspaceId)
      if (!task) return null
      const { rows: [attempt] } = await readPendingThreadReviewRoute(tx,task.id,task.attemptId)
      if (!attempt) return null
      const saved = reviewRouteReceipt.nullable().safeParse(attempt.reviewRoute)
      if (!saved.success) throw new StandaloneReviewModelUnconfirmed()
      let remembered = saved.data
      await tx.query('SAVEPOINT thread_review_admission')
      try {
        const { rows: [producer] } = await readThreadReviewProducer(tx, producerRunId, userId, task.threadId, task.workspaceId, task.botId)
        if (!producer) throw new FactoryError('factoryCheckBindingMismatch')
        const { codeReviewConfiguration } = await import('../code-review/settings-storage')
        const { withDatabaseClient } = await import('../db')
        const config = await withDatabaseClient(tx, () => codeReviewConfiguration(task.workspaceId))
        if (remembered && remembered.requested !== config.model) remembered = null
        const machine = producer.deviceKind === 'cloud' ? { kind:'cloud' as const }
          : { kind:'device' as const, deviceId:producer.deviceId, agentId:producer.agentId }
        const native = producer.deviceKind === 'cloud' ? (await import('../threads/queue-cloud')).queueStandaloneCloud
          : (await import('../threads/queue-device')).queueStandaloneDevice
        const { runId } = await native(tx, { userId, workspaceId:task.workspaceId, botId:task.botId, threadId:task.threadId, machine,
          environmentId:producer.environment, repositoryKey:producer.repoKey, review:true,
          message: 'Review the verified Factory candidate.',
          ...(config.model ? { model:{ id:config.model } } : {}),
          reviewRoute: {
            pinned: remembered ?? undefined,
            remember: ({ harness, model, source, connectionRevision }) => {
              if (remembered) return
              remembered = { requested: config.model, harness, model, source,
                ...(connectionRevision ? { connectionRevision } : {}) }
              if (source.kind === 'credits') confirmInitialCredits = async client => {
                const current = await withDatabaseClient(client, () => codeReviewConfiguration(task.workspaceId))
                if (current.model !== config.model) return false
                const { confirmReviewCreditsRoute } = await import('../model-dispatch')
                return confirmReviewCreditsRoute(client, { ownerId: userId, workspaceId: task.workspaceId }, { harness, model },
                  { inferHarness: producer.deviceKind === 'cloud', refreshCatalogue: false })
              }
            },
          },
        })
        const check = await configureFactoryCheck(tx,task,runId,undefined,config)
        const { rows: [run] } = await readThreadReviewer(tx,runId,userId,task.threadId,task.workspaceId)
        if (!run) throw new FactoryError('factoryRunMismatch')
        const selectedCredits = remembered?.source.kind === 'credits' ? remembered : null
        if ((run.creditsModel ?? null) !== (selectedCredits?.model ?? null) || (selectedCredits && selectedCredits.harness !== run.harness)) {
          if (confirmInitialCredits) { remembered = null; confirmInitialCredits = undefined }
          throw new FactoryError('factoryRunMismatch')
        }
        if (check?.reviewConfig) {
          const { factoryReviewPreferences } = await import('../code-review/configuration')
          const preferences = factoryReviewPreferences(check.reviewConfig,run.prompt)
          if (preferences) await appendThreadReviewerPrompt(tx,runId,userId,task.threadId,task.workspaceId,preferences)
        }
        await freezeQueuedFactoryWorker(tx,task,runId)
        await recordExecutionRoute(tx,{taskId:task.id,attemptId:task.attemptId},executionRouteForRun({ deviceKind:producer.deviceKind,harness:run.harness }))
        await tx.query(`UPDATE factory_attempts SET status='running',"runId"=$2,"candidateId"=$3,output=output-'threadReviewRoute' WHERE id=$1`,
          [task.attemptId,runId,task.candidateId])
        await tx.query(`UPDATE factory_tasks SET status='running',reason=CASE WHEN reason=$2 THEN $3 ELSE reason END,
          revision=revision+1,"updatedAt"=now() WHERE id=$1`,[task.id,REVIEW_MODEL_CATALOGUE_UNCONFIRMED,'Independent review is running.'])
        await tx.query('INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4)', [
          task.id, factoryEventId('dispatch-v2',task.attemptId), JSON.stringify({ stage:'review', candidateId:task.candidateId }), JSON.stringify({runId})])
        await threadChanged(tx,producerRunId)
        await tx.query('RELEASE SAVEPOINT thread_review_admission')
        return { runId,workspaceId:task.workspaceId,deviceId:producer.deviceKind === 'local' ? producer.deviceId : null }
      } catch (error) {
        const reason = error instanceof StandaloneModelNotOffered
          ? 'The workspace Code review model is not offered on this Agent. Choose an available model in Settings > Review config.'
          : factoryCheckDispatchUnavailable(error) || (error instanceof FactoryError && error.code === 'factoryCheckBindingMismatch') ||
            (error instanceof ActionFailureError && ['agentNoDevice', 'agentHarnessMissing'].includes(error.code))
            ? `Independent check prerequisite unavailable: ${error.code}` : null
        if (!reason && remembered === saved.data) throw error
        await tx.query('ROLLBACK TO SAVEPOINT thread_review_admission')
        await tx.query('RELEASE SAVEPOINT thread_review_admission')
        if (!reason) {
          // Keep route custody even though any run admission was rolled back.
          // The Watchdog still owns retry timing and the visible reason.
          await tx.query(`UPDATE factory_attempts SET output=(output-'threadReviewRoute') ||
            CASE WHEN $3::jsonb IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('threadReviewRoute',$3::jsonb) END
            WHERE id=$1 AND "taskId"=$2`,[task.attemptId,task.id,remembered ? JSON.stringify(remembered) : null])
          return { retryError: error }
        }
        confirmInitialCredits = undefined // This attempt keeps neither a run nor a payer.
        await tx.query(`UPDATE factory_attempts SET status='blocked',reason=$2,"finishedAt"=now(),output=output-'threadReviewRoute' WHERE id=$1`,[task.attemptId,reason])
        await tx.query(`UPDATE factory_tasks SET status='blocked',reason=$2,revision=revision+1,"updatedAt"=now() WHERE id=$1`,[task.id,reason])
        await tx.query('INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4)',[
          task.id,factoryEventId('check-dispatch-unavailable',task.attemptId),JSON.stringify({stage:'review',candidateId:task.candidateId}),
          JSON.stringify({status:'blocked',reason}),
        ])
        await threadChanged(tx,producerRunId)
        return { blocked:true as const }
      }
    }, {
      // Neither a queued worker nor a deferred first credits receipt may
      // survive a changed observation. The owner runs this before COMMIT.
      authorizeCommit: async client => {
        if (confirmInitialCredits && !await confirmInitialCredits(client)) throw new StandaloneReviewModelUnconfirmed()
      },
    })
    if (queued && 'retryError' in queued) throw queued.retryError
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
  const { rows: [work] } = await lockCompletedThreadReview(tx, userId,runId)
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
