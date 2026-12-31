import 'server-only'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import { ActionFailureError } from '../action-error'
import { agentRuns } from '../db/schema'
import { rethrowIdentityFailure, revalidateExecutionIdentity } from '../execution-identity'
import { AgentProfileError, assertProfileSelection, type AgentProfileDispatchResult } from '../factory/agent-profile'
import type { Delegation } from '../factory/foreman-decision'
import { registerFactoryProfile } from '../factory/transaction'
import { candidateProducer } from '../tenant-data/foreman-work'
import { pgStatement } from '../tenant-data/pg-statement'
import { resolveContinuationRunModel } from '../thread-continue-runs'
import { readTaskThreadRun } from '../thread-dispatch'
import { threadModelKey, type ThreadModelChoice } from '../thread-model-choice'
import type { StandaloneAdmission } from './standalone-input'

type Continuation = Pick<StandaloneAdmission, 'userId' | 'workspaceId' | 'botId' | 'machine' | 'threadId' | 'repositoryKey' | 'environmentId'> & {
  foremanAttemptId: string
  previousRunId?: string
  workerModel?: ThreadModelChoice
}

/** A repair resumes the producer even if the last visible turn was a review.
 * A different account needs the pending owner choice for this candidate. */
export async function repositoryWorkerChoice(client: PoolClient, input: Continuation, issueId: string, decision: Delegation) {
  const { userId, workspaceId, botId, threadId, machine, foremanAttemptId, workerModel } = input
  const prior = decision.continuation
  if (!prior || decision.stage !== 'execute') {
    if (workerModel) throw new ActionFailureError('threadCannotContinue')
    return
  }
  const direct = prior.currentStage === 'execute' && prior.currentAttemptId === prior.attemptId
  const previousRunId = prior.stage === 'review' ? prior.producerRunId : prior.runId
  if (!previousRunId || prior.stage === 'spec' || prior.issueId !== issueId)
    throw new ActionFailureError('threadCannotContinue')

  // existingIssue holds the task and run locks. Accept the exact pending
  // owner choice, including absence, only after Eve committed to execution.
  const { rows: [receipt] } = await client.query<{ requestId: string }>(...pgStatement(sql`
    SELECT f.request_id AS "requestId"
    FROM factory_thread_turns f JOIN factory_attempts h ON h.id=f.attempt_id AND h.status='passed'
      AND h.output->>'foremanOutcome'='execution' AND h.output->'delegation'=${JSON.stringify(decision)}::jsonb
    JOIN factory_tasks t ON t.id=${prior.taskId} AND t."userId"=f.owner_id AND t."workspaceId"=f.workspace_id
      AND t."botId"=f.bot_id AND t."issueId"=${issueId} AND t.stage=${prior.currentStage} AND t.status=${prior.status}
      AND (NOT t.route ? 'outcome' OR t.route->>'outcome'=${decision.outcome})
      AND t."attemptId"=${prior.currentAttemptId} AND t.revision=${prior.revision}
      AND t."candidateId" IS NOT DISTINCT FROM ${prior.candidateId}::uuid
    JOIN factory_attempts a ON a."taskId"=t.id AND a.id=${prior.attemptId}
      AND a."runId"=${prior.runId} AND a.stage=${prior.stage}
    JOIN factory_attempts executor ON executor."taskId"=t.id AND executor.stage='execute'
      AND executor."runId"=${previousRunId}
      AND executor.output->>'requestEpoch'=t."sourceEventId"::text
      AND ${direct ? sql`executor.id=a.id` : sql`executor."runId" IN (${candidateProducer(threadId,prior.runId)})`}
    WHERE f.attempt_id=${foremanAttemptId} AND f.thread_id=${threadId} AND f.owner_id=${userId}
      AND f.workspace_id=${workspaceId} AND f.bot_id=${botId} AND f.outcome IS NULL
      AND f.settings->'workerModel' IS NOT DISTINCT FROM ${workerModel ? JSON.stringify(workerModel) : null}::jsonb`))
  if (!receipt) throw new ActionFailureError('threadCannotContinue')

  const [run] = await drizzle(client).select().from(agentRuns).where(and(
    eq(agentRuns.id, previousRunId), eq(agentRuns.userId, userId), eq(agentRuns.workspaceId, workspaceId),
    eq(agentRuns.botId, botId), eq(agentRuns.issueId, issueId), eq(agentRuns.threadId, threadId), isNull(agentRuns.deletedAt)))
  const previous = await readTaskThreadRun(client, userId, previousRunId)
  if (!run?.finishedAt || !previous || previous.threadId !== threadId || previous.agentId !== run.agentId)
    throw new ActionFailureError('threadCannotContinue')
  if (!input.repositoryKey) {
    const execution = run.agentDefinition?.projectExecution
    if (execution?.repositoryKey !== null || execution.workspaceId !== workspaceId || execution.environment?.id !== input.environmentId ||
        run.agentDefinition?.repositoryAdmission || previous.remoteUrl !== null || !run.deviceRepoId)
      throw new ActionFailureError('threadCannotContinue')
    if (!workerModel && (await revalidateExecutionIdentity(client, run).catch(rethrowIdentityFailure))?.workspaceId !== workspaceId)
      throw new ActionFailureError('executionAccountUnavailable')
  }
  if (!previous.runModel) throw new ActionFailureError('threadModelUnavailable')
  const selection = await resolveContinuationRunModel(userId, run, previous, workerModel, true)
  if (machine.kind === 'device' ? previous.cloud || run.deviceId !== machine.deviceId || (machine.agentId && machine.agentId !== run.agentId)
    : previous.cloud?.botId !== botId || previous.cloud.workspaceId !== workspaceId)
    throw new ActionFailureError('executionPlaceInvalid')
  const { model, modelDispatch, agentProfile, subscriptionBindingId } = selection
  const entry = modelDispatch?.entry
  if (!agentProfile || !entry || entry.model !== model || entry.harness !== previous.harness ||
      (workerModel && (entry.source.kind === 'credits' || threadModelKey(workerModel) !== threadModelKey({ model, source: entry.source }) || modelDispatch.mode !== 'picked')))
    throw new ActionFailureError('threadModelUnavailable')
  const scope = { ownerId: userId, workspaceId }
  try {
    await assertProfileSelection(client, scope, agentProfile)
  } catch (error) {
    if (!(error instanceof AgentProfileError)) throw error
    const unavailable = !workerModel && error.code === 'agentProfileModelUnavailable'
    throw new ActionFailureError(unavailable ? 'executionAccountUnavailable' : 'threadModelUnavailable', undefined, undefined, { cause: error })
  }
  registerFactoryProfile(client, scope, agentProfile)
  const target = machine.kind === 'device'
    ? { kind: 'device' as const, model, entry, deviceId: machine.deviceId, agentId: run.agentId, subscriptionBindingId }
    : (() => {
      if (entry.harness === 'cursor') throw new ActionFailureError('threadModelUnavailable')
      return { kind: 'cloud' as const, model, entry, harness: entry.harness, apiKey: entry.source.kind === 'api_key' }
    })()
  const dispatch: AgentProfileDispatchResult = { target, selectionMode: modelDispatch.mode, agentProfile }
  return { previousRunId, dispatch, modelDispatch, agentId: run.agentId, deviceRepoId: run.deviceRepoId, readOnly: previous.readOnly, subscriptionBindingId,
    threadSubmission: workerModel && {
      mode: 'continuation', requestedRunId: previousRunId, requestId: receipt.requestId,
      modelKey: threadModelKey(workerModel), modelEffort: workerModel.effort, modelActor: 'human',
    } }
}
