import { unclaimedPlanAttempt, continuationChain, queuedQuestionSource, questionRetry } from '../../tenant-data/factory-continuations'
import type { PoolClient } from 'pg'
import { and, eq, inArray } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { agentRuns as runs } from '../../db/schema'
import type { FactoryTask } from '../store'
import { FactoryError } from '../contract'
import { factoryRunBotMatches } from '../run-scope'
import { factoryEventId } from '../event-id'
import { type FactoryQuestion as Question, contextQuestionAnswerSchema, humanQuestionAnswerSchema, orchestratorMayAnswer, questionFingerprint, questionRecoverySchema } from './contract'

type Query = Pick<PoolClient, 'query'>
type Scope = Pick<FactoryTask, 'id' | 'userId' | 'issueId' | 'sourceEventId' | 'botId'>
function verifiedAnswer(q: Question, scope: Scope, ownerEventMatches: boolean) {
  const source = q.answerSource
  const parsed = source === 'orchestrator'
    ? contextQuestionAnswerSchema.safeParse(q.answer?.input)
    : humanQuestionAnswerSchema.safeParse(q.answer?.input)
  if (!parsed.success || !['human', 'human_event', 'orchestrator'].includes(source ?? '') ||
    q.userId !== scope.userId || q.issueId !== scope.issueId || q.taskId !== scope.id ||
    q.answer?.source !== source || q.answer?.userId !== scope.userId ||
    !q.answerFingerprint || q.answerFingerprint !== questionFingerprint(q.answer) ||
    (source === 'orchestrator' && !orchestratorMayAnswer(q.kind))) return null
  const answer = parsed.data, reference = answer.reference
  if (answer.answerId !== q.answerId || reference.questionId !== q.id || reference.questionRevision > q.revision ||
    reference.originRunId !== q.originRunId || reference.originSessionId !== q.originSessionId ||
    reference.binding.taskId !== scope.id || reference.binding.issueId !== scope.issueId ||
    reference.binding.attemptId !== q.attemptId || reference.binding.candidateId !== q.candidateId ||
    questionFingerprint(reference.binding) !== questionFingerprint(q.waitingBinding) ||
    (source === 'human_event' && (!ownerEventMatches || !('sourceEventId' in answer) || answer.sourceEventId !== q.answerSourceEventId))) return null
  return answer
}

export type QuestionExecutionContinuation = {
  kind: 'question_resume' | 'question_recover'
  originAttemptId: string
  continuationAttemptId: string
  questionOriginAttemptId: string
  sourceRunId: string
  continuationRunId: string
  questionOriginRunId: string
  originSessionId: string
  questionId: string
  answerId: string
  recoveryEventId: string
}

/** Only immutable host receipts establish execution continuity. This proves
 * attribution, not successful native resume or command execution: a queued
 * child has no actual SID yet. Evidence consumers must additionally validate
 * actual sessions, observation times and the fixed candidate independently.
 * Normal cloud resumes leave continuesRunId empty; only their validated
 * question_resume receipt may bind the direct question origin instead. */
export async function questionExecutionContinuation(tx: Query, scope: Scope, continuationAttemptId: string): Promise<QuestionExecutionContinuation | null> {
  const result = await readQuestionContinuation(tx, scope, continuationAttemptId, 'execute')
  if (!result) return null
  const { historyRunId: _history, sourceUnclaimed: _unclaimed, ...execution } = result
  return execution
}

/** A plan can retain its native role without acquiring execution evidence.
 * The stage/kind and read-only pairing is fixed here, never chosen by JSON. */
export async function questionPlanContinuation(tx: Query, scope: Scope, continuationAttemptId: string) {
  return readQuestionContinuation(tx, scope, continuationAttemptId, 'spec')
}

/** A failed claim never created a new native history. This is limited to a
 * host-receipted read-only plan, with no lease, session or execution evidence.
 * The caller still owns the current question/task/placement transaction. */
export async function unclaimedPlanQuestionContinuation(tx: Query, scope: Scope, runId: string) {
  const { rows } = await tx.query(...unclaimedPlanAttempt(scope, runId))
  if (rows.length !== 1) return null
  const edge = await questionPlanContinuation(tx, scope, rows[0].id)
  return edge?.continuationRunId === runId ? edge : null
}

type QuestionNativeContinuation = QuestionExecutionContinuation & {
  historyRunId: string
  sourceUnclaimed: boolean
}

async function readQuestionContinuation(tx: Query, scope: Scope, continuationAttemptId: string,
  stage: 'execute' | 'spec', seen = new Set<string>()): Promise<QuestionNativeContinuation | null> {
  if (seen.has(continuationAttemptId) || seen.size >= 32) return null
  seen.add(continuationAttemptId)
  const { rows } = await tx.query(...continuationChain(scope, continuationAttemptId, stage))
  if (rows.length !== 1) return null
  const row = rows[0], q = row.question as Question
  for (const run of [{ id: row.childRunId, botId: row.childBotId }, { id: row.sourceRunId, botId: row.sourceBotId }, { id: q.originRunId, botId: row.originBotId }])
    if (!(await factoryRunBotMatches(tx, scope, run))) return null
  const answer = verifiedAnswer(q, scope, row.ownerEventMatches)
  const saved = row.result?.task
  if (!answer || !questionLinkMatches(q, row.childContinuation) || row.request?.userId !== scope.userId ||
    row.result?.questionId !== q.id || row.result.continuationRunId !== row.childRunId ||
    row.result.originRunId !== q.originRunId || row.result.originSessionId !== q.originSessionId ||
    saved?.id !== scope.id || saved.userId !== scope.userId || saved.issueId !== scope.issueId || saved.botId !== scope.botId ||
    saved.sourceEventId !== scope.sourceEventId || saved.attemptId !== row.childAttemptId || saved.stage !== stage ||
    saved.status !== 'running' || saved.candidateId !== null || !Number.isInteger(saved.revision)) return null
  const kind = row.request.kind as QuestionExecutionContinuation['kind']
  if (kind === 'question_resume') {
    if (row.eventId !== factoryEventId('question-resume', answer.answerId) || row.request.source !== q.answerSource ||
      questionFingerprint(row.request.input) !== questionFingerprint(answer) ||
      row.result.answerId !== answer.answerId || row.result.answerFingerprint !== q.answerFingerprint ||
      row.result.originAttemptId !== q.attemptId || saved.revision <= answer.reference.binding.revision) return null
  } else {
    const parsed = questionRecoverySchema.safeParse(row.request.input)
    if (!parsed.success || !questionLinkMatches(q, row.sourceContinuation)) return null
    const recovery = parsed.data, reference = recovery.reference
    if (row.eventId !== factoryEventId('question-recover', recovery.requestId) ||
      recovery.expectedFailedRunId !== row.sourceRunId || row.result.historyRunId !== row.sourceRunId ||
      reference.questionId !== q.id || reference.originRunId !== q.originRunId || reference.originSessionId !== q.originSessionId ||
      reference.questionRevision > q.revision || reference.binding.taskId !== scope.id || reference.binding.issueId !== scope.issueId ||
      reference.binding.attemptId !== row.sourceAttemptId || reference.binding.candidateId !== null || saved.revision <= reference.binding.revision) return null
  }
  let historyRunId = row.sourceRunId as string
  if (row.sourceUnclaimed) {
    // A never-claimed plan has no native history of its own. Its earlier host
    // receipt must prove the same answer/origin before following that history.
    if (stage !== 'spec' || kind !== 'question_recover') return null
    const source = await readQuestionContinuation(tx, scope, row.sourceAttemptId, stage, seen)
    if (!source || source.continuationRunId !== row.sourceRunId || source.questionId !== q.id ||
      source.questionOriginRunId !== q.originRunId || source.originSessionId !== q.originSessionId || source.answerId !== answer.answerId) return null
    historyRunId = source.historyRunId
  }
  return { kind, originAttemptId: row.sourceAttemptId, continuationAttemptId: row.childAttemptId,
    questionOriginAttemptId: row.questionOriginAttemptId, sourceRunId: row.sourceRunId, continuationRunId: row.childRunId,
    questionOriginRunId: q.originRunId, originSessionId: q.originSessionId, questionId: q.id,
    answerId: answer.answerId, recoveryEventId: row.eventId, historyRunId, sourceUnclaimed: Boolean(row.sourceUnclaimed) }
}

/** Before the child exists, the verified answer and the host retry event
 * identify the one original execution being queued. No input flag grants a
 * frozen Profile exception, and the native definition must stay unchanged. */
export async function questionExecutionQueueSource(tx: Query, input: {
  userId: string; issueId: string; botId: string | null; sourceRunId: string
}): Promise<string | null> {
  const { rows } = await tx.query(...queuedQuestionSource(input))
  if (rows.length !== 1) return null
  const row = rows[0], q = row.question as Question, task = row.task as FactoryTask, saved = row.result?.task
  if (!verifiedAnswer(q,task,row.ownerEventMatches) || row.eventId !== factoryEventId('question-next-attempt',q.id) ||
      row.request.binding?.taskId !== task.id || saved?.id !== task.id || saved.userId !== task.userId ||
      saved.issueId !== task.issueId || saved.botId !== task.botId || saved.sourceEventId !== task.sourceEventId ||
      saved.attemptId !== task.attemptId || saved.revision !== task.revision || saved.stage !== 'execute' || saved.status !== 'pending' ||
      !(await factoryRunBotMatches(tx,task,{id:row.runId,botId:row.runBotId}))) return null
  return row.runId as string
}

/** Only the answer/recover transaction can reach the transient answered state.
 * Re-read its locked authority before the store creates a continuation attempt;
 * an event ID, reason string or client-provided boolean is never an exemption. */
export async function assertQuestionExecutionRetry(tx: PoolClient, task: FactoryTask, questionId: string) {
  const { rows: [row] } = await tx.query(...questionRetry(task, questionId))
  if (!row || !verifiedAnswer(row.question, task, row.ownerEventMatches)) throw new FactoryError('factoryQuestionContinuationUnavailable')
  const q = row.question as Question, link = row.continuation
  if (!(await factoryRunBotMatches(tx, task, { id: row.runId, botId: row.runBotId })) ||
    !(await factoryRunBotMatches(tx, task, { id: q.originRunId, botId: row.originBotId }))) throw new FactoryError('factoryQuestionContinuationUnavailable')
  if (row.runId !== q.originRunId && !questionLinkMatches(q, link))
    throw new FactoryError('factoryQuestionContinuationUnavailable')
  return row.runId as string
}

type QuestionLink = NonNullable<typeof runs.$inferSelect.questionContinuation>

export function questionLinkMatches(q: Question, link: QuestionLink | null): link is QuestionLink {
  return link?.questionId === q.id && link.originRunId === q.originRunId &&
    link.originSessionId === q.originSessionId && link.requireSessionResume === true
}

/** After the task lock, lock only that task's tenant and issue, always by run ID. */
export function questionRuns(tx: PoolClient, task: FactoryTask, ids: string[], lock: 'update' | 'share' = 'update') {
  if (!task.workspaceId) throw new FactoryError('factoryNotFound')
  return drizzle(tx).select({
    id: runs.id, status: runs.status, stopReason: runs.stopReason, stopRequestedAt: runs.stopRequestedAt,
    sessionId: runs.sessionId, report: runs.report, deviceId: runs.deviceId, deviceRepoId: runs.deviceRepoId,
    agentId: runs.agentId, baseBranch: runs.baseBranch, agentDefinition: runs.agentDefinition,
    questionContinuation: runs.questionContinuation,
  }).from(runs).where(and(inArray(runs.id, ids), eq(runs.userId, task.userId),
    eq(runs.workspaceId, task.workspaceId), eq(runs.issueId, task.issueId))).orderBy(runs.id).for(lock)
}

type QuestionRun = Awaited<ReturnType<typeof questionRuns>>[number]

export function sameQuestionWorker(a: QuestionRun, b: QuestionRun) {
  return a.deviceId === b.deviceId && a.deviceRepoId === b.deviceRepoId &&
    a.agentId === b.agentId && a.baseBranch === b.baseBranch && a.agentDefinition && b.agentDefinition &&
    a.agentDefinition.definitionDigest === b.agentDefinition.definitionDigest
}

/** Recovery and claim must authenticate the same failed predecessor. A failed
 * plan with no native session needs its own immutable, unclaimed receipt. */
export async function failedQuestionSource(tx: PoolClient, task: FactoryTask, q: Question,
  failed: QuestionRun, peer: QuestionRun, cloud: boolean) {
  if (!failed || failed.status !== 'failed' || failed.stopRequestedAt ||
      !questionLinkMatches(q, failed.questionContinuation) || !sameQuestionWorker(failed, peer) ||
      questionFingerprint(failed.agentDefinition?.subscription ?? null) !== questionFingerprint(peer.agentDefinition?.subscription ?? null))
    throw new FactoryError('factoryQuestionContinuationUnavailable')
  const unclaimed = failed.sessionId === null ? await unclaimedPlanQuestionContinuation(tx, task, failed.id) : null
  if (failed.sessionId !== q.originSessionId && !unclaimed) throw new FactoryError('factoryQuestionContinuationUnavailable')
  if (cloud) {
    const { rowCount } = await tx.query(`SELECT 1 FROM computer_run_bindings source
      JOIN computer_run_bindings peer ON peer."runId"=$2 AND peer."ownerId"=source."ownerId"
        AND peer."workspaceId"=source."workspaceId" AND peer."botId"=source."botId"
      WHERE source."runId"=$1 AND source."ownerId"=$3 AND source."workspaceId"=$4`,
    [failed.id, peer.id, task.userId, task.workspaceId])
    if (!rowCount) throw new FactoryError('factoryQuestionContinuationUnavailable')
  }
  return { link: failed.questionContinuation, unclaimed }
}
