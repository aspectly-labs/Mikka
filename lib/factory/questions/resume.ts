import { remoteKey } from '@mikka/protocol/repository'
import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { Pool, PoolClient } from 'pg'
import type { z } from 'zod'
import { agentRuns, issues, runMessages } from '../../db/schema'
import { notifyQueuedLocalRun } from '../../device-gateway-notify'
import { tiptapToText } from '../../tiptap-text'
import { appendFactoryCheckContinuationContext, factoryReportQuestionAssignment } from '../checks'
import { FactoryError, factoryBinding } from '../contract'
import type { createFactoryDispatch } from '../dispatch'
import { factoryEventId } from '../event-id'
import type { createFactoryStore, FactoryTask } from '../store'
import {
  assertWaiting, contextQuestionAnswerSchema, humanQuestionAnswerSchema, orchestratorMayAnswer, parseQuestion,
  questionDelivery, questionExpired, questionFingerprint, questionRecoverySchema, questionReference, taskStopped,
  type ContextQuestionAnswer, type FactoryQuestion, type QuestionContinuation,
} from './contract'
import { failedQuestionSource, questionRuns, sameQuestionWorker } from './execution-continuation'
import { admitCloudQuestionContinuation } from './queue-continuation'

type Human = { source: 'human'; userId: string; sessionId: string }
type Actor = Human | { source: 'human_event' | 'orchestrator'; userId: string }
type Answer = z.infer<typeof humanQuestionAnswerSchema> | ContextQuestionAnswer
type Recovery = z.infer<typeof questionRecoverySchema>
type Run = Awaited<ReturnType<typeof questionRuns>>[number]
type Dispatch = ReturnType<typeof createFactoryDispatch>
type Store = ReturnType<typeof createFactoryStore>
type Locked<T> = (tx: PoolClient, task: FactoryTask, q: FactoryQuestion) => Promise<T>

export interface QuestionHost {
  lockAnswer?: (userId: string, questionId: string, tx: PoolClient) => Promise<void>
  lockOrigin?: (userId: string, issueId: string, runId: string, tx: PoolClient) => Promise<void>
  continueQuestion?: (userId: string, runId: string, tx: PoolClient) => Promise<void>
  afterContinuation?: (userId: string, result: QuestionContinuation) => Promise<void>
  beforeRecovery?: (userId: string, scope: { runId: string; workspaceId: string }) => Promise<void>
}

function fail(code: string): never {
  throw new FactoryError(code)
}

async function human(tx: PoolClient, userId: string, sessionId: string) {
  const { rowCount } = await tx.query(
    'SELECT id FROM "session" WHERE id=$1 AND "userId"=$2 AND "expiresAt">clock_timestamp() FOR SHARE',
    [sessionId, userId])
  if (!rowCount) fail('factoryHumanRequired')
}

async function authenticate(tx: PoolClient, task: FactoryTask, q: FactoryQuestion, actor: Actor, input: Answer) {
  const { userId } = task
  if (actor.source === 'human') return human(tx, userId, actor.sessionId)
  if ('text' in input) {
    if (!input.sourceEventId) fail('factoryHumanRequired')
    const { rows: [event] } = await tx.query(`SELECT payload,"createdAt" FROM coordinator_events
      WHERE id=$1 AND "userId"=$2 AND kind='user_message' AND ("issueId" IS NULL OR "issueId"=$3)
        AND "botId" IS NOT DISTINCT FROM $4::uuid FOR SHARE`, [input.sourceEventId, userId, q.issueId, task.botId])
    if (!event?.payload?.humanSessionId || event.payload.text !== input.text || event.createdAt < q.createdAt)
      fail('factoryHumanRequired')
    await human(tx, userId, event.payload.humanSessionId)
    if (event.payload.questionId && event.payload.questionId !== q.id) fail('factoryQuestionStale')
    if (!event.payload.questionId && !q.answerId) {
      const { rows } = await tx.query(`SELECT q.id FROM factory_questions q JOIN factory_tasks t ON t.id=q."taskId"
        WHERE q."userId"=$1 AND t."botId" IS NOT DISTINCT FROM $2::uuid AND q.status='waiting_user'
          AND (q."expiresAt" IS NULL OR q."expiresAt">clock_timestamp()) LIMIT 2`, [userId, task.botId])
      if (rows.length !== 1 || rows[0].id !== q.id) fail('factoryQuestionAmbiguous')
    }
    return input.sourceEventId
  }
  if (!orchestratorMayAnswer(q.kind)) fail('factoryQuestionHumanRequired')
  // Facts have at most two authoritative sources. Read each once, preserving
  // the submitted order and refusing a different event even on exact replay.
  let issueText: string | undefined
  let requestText: string | undefined
  for (const fact of input.facts) {
    if (fact.kind === 'issue' && issueText === undefined) {
      if (!task.workspaceId) fail('factoryNotFound')
      const [issue] = await drizzle(tx).select({ title: issues.title, content: issues.content }).from(issues)
        .where(and(eq(issues.id, q.issueId), eq(issues.userId, userId), eq(issues.workspaceId, task.workspaceId)))
      issueText = issue ? `${issue.title}\n${tiptapToText(issue.content)}` : ''
    }
    if (fact.kind === 'request') {
      if (fact.sourceEventId !== task.sourceEventId) fail('factoryQuestionFactMismatch')
      if (requestText === undefined) {
        const { rows: [event] } = await tx.query(`SELECT payload FROM coordinator_events
          WHERE id=$1 AND "userId"=$2 AND kind='user_message' AND ("issueId" IS NULL OR "issueId"=$3)`,
        [task.sourceEventId, userId, q.issueId])
        requestText = String(event?.payload?.text ?? '')
      }
    }
    if (!(fact.kind === 'issue' ? issueText : requestText)?.includes(fact.quote)) fail('factoryQuestionFactMismatch')
  }
}

/** A purpose flag has no command authority. Only the frozen repository check
 * may learn a command. Report-only checks must pass their complete assignment. */
async function admitCommand(tx: PoolClient, task: FactoryTask, q: FactoryQuestion, repoId: string, source: Actor['source'], text: string) {
  if (q.request?.handoff?.purpose !== 'verification_command') return
  if (source === 'orchestrator') fail('factoryHumanRequired')
  const { rows: [attempt] } = await tx.query(`SELECT a.output,c.kind FROM factory_attempts a
    JOIN factory_candidates c ON c.id=a."candidateId" AND c."taskId"=a."taskId"
    WHERE a.id=$1 AND a."taskId"=$2 AND a."runId"=$3`, [q.attemptId, task.id, q.originRunId])
  if (['deliverable', 'report'].includes(attempt?.kind)) {
    await factoryReportQuestionAssignment(tx, task.userId, q.originRunId)
    return
  }
  if (task.stage !== 'verify') fail('factoryHumanRequired')
  const command = text.trim()
  if (!command || command.length > 2000 || /[\r\n]/.test(command) || command.includes('\0')) fail('factoryInvalid')
  const check = attempt?.output?.check
  if (attempt?.kind !== 'repository' || check?.inferCommand !== true || check.reportOnly !== false || check.command)
    fail('factoryQuestionRunMismatch')
  const { rows: [repo] } = await tx.query(
    'SELECT "remoteUrl" FROM device_repos WHERE id=$1 AND "userId"=$2 FOR UPDATE', [repoId, task.userId])
  if (!repo) fail('factoryQuestionRunMismatch')
  await tx.query('UPDATE device_repos SET "verifyCommand"=$3 WHERE id=$1 AND "userId"=$2', [repoId, task.userId, command])
  if (repo.remoteUrl) await tx.query(`INSERT INTO repository_settings ("userId","remoteKey","verifyCommand") VALUES ($1,$2,$3)
    ON CONFLICT ("userId","remoteKey") DO UPDATE SET "verifyCommand"=excluded."verifyCommand","updatedAt"=now()`,
  [task.userId, remoteKey(repo.remoteUrl), command])
}

type Services = { store: Store; dispatch: Dispatch; host: QuestionHost }
type Resume = { previous: Run & { deviceRepoId: string }; note: string } & (
  | { kind: 'answer'; request: { source: Actor['source']; userId: string; input: Answer }; fingerprint: string; answerText: string }
  | { kind: 'recover'; request: { kind: 'question_recover'; userId: string; input: Recovery }; eventId: string; link: NonNullable<Run['questionContinuation']> }
)

const hasRepository = (run: Run | undefined): run is Resume['previous'] => Boolean(run?.deviceRepoId)

/** The answer and recovery share one retry, dispatch and link transaction.
 * Only the first answer can write the original receipt and message. */
async function resume(tx: PoolClient, services: Services, task: FactoryTask, q: FactoryQuestion, op: Resume): Promise<QuestionContinuation> {
  const { store, dispatch, host } = services
  const { previous, note } = op
  const { userId } = task
  const { agentId, deviceRepoId } = previous
  if (questionExpired(q)) fail('factoryQuestionExpired')
  const recovery = op.kind === 'recover'
  const historyRunId = recovery ? previous.id : undefined
  const eventId = recovery ? factoryEventId('question-recover-attempt', op.request.input.requestId) : factoryEventId('question-next-attempt', q.id)
  const reason = recovery ? 'The owner requested recovery of the failed original-session continuation.'
    : `Answer received for question ${q.id}; continue original session`
  const binding = factoryBinding(task)
  const next = task.stage === 'execute'
    ? await store.retryQuestion(userId, binding, eventId, reason, q.id, tx)
    : await store.apply(userId, binding, eventId, { action: 'retry', reason }, tx)
  const queued = await dispatch(userId, { binding: factoryBinding(next.task), agentId, deviceRepoId, note },
    tx, q.originRunId, historyRunId)
  const { runId } = queued
  const [run] = await questionRuns(tx, task, [runId])
  if (!run || run.status !== 'queued' || run.stopRequestedAt || !sameQuestionWorker(previous, run))
    fail('factoryQuestionContinuationUnavailable')
  const origin = { questionId: q.id, originRunId: q.originRunId, originSessionId: q.originSessionId }
  const link: Omit<NonNullable<Run['questionContinuation']>, 'followUp'> = recovery ? op.link : { ...origin, requireSessionResume: true }
  if (!recovery) {
    const { rows: [machine] } = await tx.query(
      'SELECT "sandboxId" FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2', [runId, userId])
    if (machine?.sandboxId) link.requiredSandboxId = machine.sandboxId
  }
  const followUp = await appendFactoryCheckContinuationContext(tx, queued.task, runId, note)
  await drizzle(tx).update(agentRuns).set({
    continuesRunId: historyRunId,
    questionContinuation: { ...link, followUp },
  }).where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId), eq(agentRuns.issueId, task.issueId)))

  const result = { questionId: q.id, continuationRunId: runId, task: queued.task, replayed: false }
  if (recovery) {
    await tx.query(`UPDATE factory_questions SET status='resuming',"continuationRunId"=$2,revision=revision+1,"updatedAt"=now()
      WHERE id=$1`, [q.id, runId])
    await host.continueQuestion?.(userId, runId, tx)
    const recovered = { ...result, ...origin, historyRunId }
    await tx.query('INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4)', [
      task.id, op.eventId, op.request, recovered,
    ])
    return recovered
  }
  await tx.query(`UPDATE factory_questions SET status='resuming',"continuationRunId"=$2,result=$3,"updatedAt"=now()
    WHERE id=$1`, [q.id, runId, result])
  const { answerId } = op.request.input
  await tx.query('INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4)', [
    task.id, factoryEventId('question-resume', answerId), { kind: 'question_resume', ...op.request },
    { ...origin, answerId, answerFingerprint: op.fingerprint, originAttemptId: q.attemptId, continuationRunId: runId, task: queued.task },
  ])
  await host.continueQuestion?.(userId, runId, tx)
  const history = await drizzle(tx).insert(runMessages).values({
    id: answerId, runId: q.originRunId, userId, text: op.answerText, deliveredAt: sql`now()`,
  }).onConflictDoNothing({ target: runMessages.id }).returning({ id: runMessages.id })
  if (!history.length) fail('factoryQuestionIdentityConflict')
  return result
}

/** Only a host receipt proving the original answer never reached a native
 * session permits redelivery. Recovery never records a new answer. */
function recoveryPrompt(q: FactoryQuestion, undelivered: boolean) {
  if (!undelivered)
    return 'Recover the failed continuation of the original task. Preserve all existing constraints. Freshly inspect the retained artifact and actual current repository state before continuing; record these current observations for independent review and verification. Keep completed side effects, and do not repeat the original answer or completed external writes or publication. The answer is already in the original session history. This message only requests explicit recovery of that task and grants no new permission.'
  const source = q.answerSource
  if (source !== 'human' && source !== 'human_event' && source !== 'orchestrator') fail('factoryQuestionContinuationUnavailable')
  const input = source === 'orchestrator'
    ? parseQuestion(contextQuestionAnswerSchema, q.answer?.input)
    : parseQuestion(humanQuestionAnswerSchema, q.answer?.input)
  return `${questionDelivery(q, source, input).prompt}\n\nRecover the original task after its continuation failed before starting. The accepted answer above has not yet reached the original session. Preserve all existing constraints, inspect the actual current repository state, and do not repeat completed external writes or publication.`
}

async function admitRecovery(tx: PoolClient, task: FactoryTask, q: FactoryQuestion, actor: Human, input: Recovery, host: QuestionHost) {
  const { userId } = task
  await human(tx, userId, actor.sessionId)
  if (taskStopped(task)) fail('factoryStopped')
  const eventId = factoryEventId('question-recover', input.requestId)
  const request = { kind: 'question_recover' as const, userId, input }
  const { rows: [receipt] } = await tx.query<{ same: boolean; result: QuestionContinuation }>(
    'SELECT request=$3::jsonb AS same,result FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2', [task.id, eventId, request])
  if (receipt) {
    if (!receipt.same) fail('factoryReplayMismatch')
    return { kind: 'replay' as const, result: { ...receipt.result, replayed: true } }
  }
  if (questionExpired(q)) fail('factoryQuestionExpired')
  if (q.status !== 'blocked' || task.status !== 'blocked' || !q.answerId || !q.answerFingerprint || !q.result ||
      q.continuationRunId !== input.expectedFailedRunId || task.candidateId !== q.candidateId ||
      questionFingerprint(input.reference) !== questionFingerprint(questionReference(q, factoryBinding(task))))
    fail('factoryQuestionStale')
  await host.lockOrigin?.(userId, q.issueId, q.originRunId, tx)
  const runs = await questionRuns(tx, task, [q.originRunId, input.expectedFailedRunId])
  const origin = runs.find(r => r.id === q.originRunId)
  const failed = runs.find(r => r.id === input.expectedFailedRunId)
  const { rows: [attempt] } = await tx.query(
    'SELECT "runId" FROM factory_attempts WHERE id=$1 AND "taskId"=$2', [task.attemptId, task.id])
  if (!origin || !hasRepository(failed) || attempt?.runId !== failed.id ||
      origin.stopRequestedAt || origin.sessionId !== q.originSessionId) fail('factoryQuestionContinuationUnavailable')
  const { unclaimed, link } = await failedQuestionSource(tx, task, q, failed, origin, true)
  const admitted = await admitCloudQuestionContinuation(tx, userId,
    { issueId: q.issueId, agentId: failed.agentId, deviceRepoId: failed.deviceRepoId }, task.botId,
    { attemptId: task.attemptId, sourceEventId: task.sourceEventId, questionOriginRunId: q.originRunId, questionHistoryRunId: failed.id }, 'blocked')
  if (!admitted) fail('factoryQuestionContinuationUnavailable')
  return {
    kind: 'recover' as const, previous: failed, link, request, eventId,
    note: recoveryPrompt(q, unclaimed?.historyRunId === q.originRunId),
    scope: { runId: failed.id, workspaceId: admitted.binding.workspaceId },
  }
}

export function questionResumes(pool: Pool, services: Services,
  locked: <T>(userId: string, id: string, action: Locked<T>) => Promise<T>) {
  const { host } = services
  // No device or provider wake before commit. A replay may wake the same run.
  async function wake(userId: string, result: QuestionContinuation) {
    try {
      await host.afterContinuation?.(userId, result)
    } catch {
      console.error(JSON.stringify({ msg: 'factory_question_wake_deferred', runId: result.continuationRunId }))
    }
    return result
  }

  return {
    async answer(actor: Actor, raw: unknown) {
      const { source, userId } = actor
      const input = source === 'orchestrator' ? parseQuestion(contextQuestionAnswerSchema, raw) : parseQuestion(humanQuestionAnswerSchema, raw)
      const result = await locked(userId, input.reference.questionId, async (tx, task, q) => {
        if (taskStopped(task)) fail('factoryStopped')
        if (questionExpired(q)) fail('factoryQuestionExpired')
        if (task.candidateId !== q.candidateId) fail('factoryQuestionStale')
        const sourceEventId = await authenticate(tx, task, q, actor, input)
        const { prompt, answerText, text } = questionDelivery(q, source, input)
        const request = { source, userId, input }
        const fingerprint = questionFingerprint(request)
        if (q.answerId) {
          if (q.answerId !== input.answerId || q.answerFingerprint !== fingerprint || !q.result) fail('factoryQuestionAnswerConflict')
          return { ...q.result, replayed: true }
        }
        assertWaiting(task, q, input.reference)
        await host.lockOrigin?.(userId, q.issueId, q.originRunId, tx)
        const [origin] = await questionRuns(tx, task, [q.originRunId])
        if (!hasRepository(origin) || origin.status !== 'stopped' || origin.sessionId !== q.originSessionId || origin.stopRequestedAt ||
            !origin.agentId || !origin.deviceId) fail('factoryQuestionRunMismatch')
        if (!['spec', 'execute', 'review', 'verify', 'monitor'].includes(task.stage)) fail('factoryQuestionContinuationUnavailable')
        await admitCommand(tx, task, q, origin.deviceRepoId, source, text)
        await tx.query(`UPDATE factory_questions SET status='answered',"answerId"=$2,"answerSource"=$3,"answerSourceEventId"=$4,
          answer=$5,"answerFingerprint"=$6,"answeredAt"=now(),revision=revision+1,"updatedAt"=now() WHERE id=$1`,
        [q.id, input.answerId, source, sourceEventId, request, fingerprint])
        return resume(tx, services, task, q, { kind: 'answer', previous: origin, note: prompt, request, fingerprint, answerText })
      })
      await notifyQueuedLocalRun(pool, userId, result.continuationRunId)
      return wake(userId, result)
    },

    async recover(actor: Human, raw: unknown) {
      if (actor.source !== 'human') fail('factoryHumanRequired')
      const input = parseQuestion(questionRecoverySchema, raw)
      const { userId } = actor
      const { questionId } = input.reference
      // Validate, release all locks for provider I/O, then repeat the full
      // admission inside the dispatch transaction. Replays never touch the VM.
      if (host.beforeRecovery) {
        const prepared = await locked(userId, questionId, (tx, task, q) => admitRecovery(tx, task, q, actor, input, host))
        if (prepared.kind === 'replay') return wake(userId, prepared.result)
        await host.beforeRecovery(userId, prepared.scope)
      }
      const result = await locked(userId, questionId, async (tx, task, q) => {
        const checked = await admitRecovery(tx, task, q, actor, input, host)
        if (checked.kind === 'replay') return checked.result
        await tx.query("UPDATE factory_questions SET status='answered' WHERE id=$1", [q.id])
        return resume(tx, services, task, q, checked)
      })
      return wake(userId, result)
    },
  }
}
