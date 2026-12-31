import 'server-only'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db, pool } from '@/lib/db'
import { agentRuns, devices } from '@/lib/db/schema'
import { threadModelChoice, type ThreadModelChoice } from '@/lib/thread-model-choice'
import { ActionFailureError } from '@/lib/action-error'
import { ACTION_ERROR_CODES, type ActionErrorCode } from '@/lib/action-result'
import { addRunMessage, type AccountPeerMessageAdmission } from '@/lib/agent-runs'
import { readRunChain } from '@/lib/threads/read'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { splitChatFiles } from '@mikka/protocol/chat-attachments'
import { isClaudeGoalControl, type GitHubThreadEvent } from '@mikka/protocol/slash-commands'
import type { CodexGoalIntent } from '@mikka/protocol/run'
import { normalizeThreadDelivery } from '@/lib/thread-delivery'
import {
  assertThreadSubmissionEligibility,
  prepareContinuationRequest,
  queueNextRun,
  recordContinuationDisplayMessage,
  validateThreadAttachments,
  type ThreadMessageControl,
} from './thread-continue-runs'

export type { ThreadMessageControl }

type Source = Exclude<Parameters<typeof addRunMessage>[2], { source: 'peer' }> & { expectedLatestRunId?: string }
const isActionErrorCode = (code: string): code is ActionErrorCode => (ACTION_ERROR_CODES as readonly string[]).includes(code)
const isOwnerSource = (source: Source) => source === 'user' || (typeof source === 'object' && source.source === 'human')

type PlanSelection = { enabled: boolean; expected?: boolean }

function assertPlanSelection(selection: PlanSelection | undefined) {
  if (selection?.expected !== undefined && selection.expected !== selection.enabled) throw new ActionFailureError('threadPlanChanged')
}

/**
 * An owner can steer an active worker in place (R-10, R-81). Issue-backed
 * workers keep their assigned device and harness when continuing.
 * After an Eve handoff, an idle worker needs a new Foreman turn unless it
 * asked a question.
 */
export async function sendThreadMessage(
  userId: string,
  runId: string,
  text: string,
  source: Source = 'user',
  requestId?: string,
  delivery?: 'queue' | 'steer' | 'afterRun',
  modelChoice?: ThreadModelChoice,
  control?: ThreadMessageControl,
  expectedCodexPlan?: boolean,
  systemEvent?: GitHubThreadEvent,
  codexGoal?: CodexGoalIntent,
): Promise<{ runId: string; continued: boolean }> {
  const parsed = z.object({ runId: z.uuid(), text: z.string().trim().min(1).max(10_000), requestId: z.uuid().optional(), modelChoice: threadModelChoice.optional() }).safeParse({ runId, text, requestId, modelChoice })
  if (!parsed.success) throw new ActionFailureError('messageRequired')
  if (codexGoal && (typeof source !== 'object' || source.source !== 'human' || !requestId ||
    (codexGoal.resume ? codexGoal.id === requestId.toLowerCase() : codexGoal.id !== requestId.toLowerCase()) || codexGoal.objective !== parsed.data.text ||
    delivery || modelChoice || control || systemEvent || splitChatFiles(parsed.data.text).files.length))
    throw new ActionFailureError('validationGeneric')
  // The owner's chain only: a teammate who can see a shared thread cannot run it.
  const chain = await readRunChain(pool, userId, parsed.data.runId)
  if (!chain || !await threadAvailable(userId, chain.rootRunId)) throw new ActionFailureError('runNotFound')
  const orchestrated = !systemEvent && typeof source === 'object' && source.source === 'orchestrator'
  const planSelection = typeof source === 'object' && source.source === 'human'
    ? { enabled: chain.codexPlanEnabled === true, expected: expectedCodexPlan } : undefined
  await validateThreadAttachments(userId, parsed.data.runId, parsed.data.text)
  const expected = typeof source === 'object' && source.source === 'human' ? source.expectedLatestRunId : undefined
  let effectiveDelivery = normalizeThreadDelivery(delivery, control)
  if (systemEvent && (effectiveDelivery !== 'afterRun' || source === 'user' || !requestId)) throw new ActionFailureError('threadDeliveryUnavailable')
  const active = UNFINISHED_RUN_STATUSES.some(status => status === chain.attempts.at(-1)?.status)
  const claudeGoal = isClaudeGoalControl('claude_code', control)
  // An ordinary message cannot implicitly interrupt or steer a Factory
  // worker. Only a reply to its outstanding question goes straight to it.
  const ownerText = isOwnerSource(source) && !systemEvent && !codexGoal && !parsed.data.modelChoice &&
    (!control || control.kind === 'client_composed')
  if (ownerText && !effectiveDelivery) {
    const { factoryReplyTarget } = await import('./tenant-data/standalone-replies')
    const bound = await factoryReplyTarget(pool, userId, chain.threadId, chain.latestRunId)
    if (bound) {
      const { readQueuedReplyReceipt, hasThreadSubmission } = await import('./thread-delivery-queue')
      if (requestId) {
        const saved = await readQueuedReplyReceipt(pool,userId,chain,parsed.data.text,requestId,parsed.data.runId,control)
        if (saved) return saved
      }
      if (active && !bound.question && (!requestId || !await hasThreadSubmission(pool,userId,requestId)))
        effectiveDelivery = 'queue'
    }
  }
  if (!claudeGoal && effectiveDelivery === 'queue' && requestId && !parsed.data.modelChoice && control?.kind !== 'plan') {
    const { queueThreadReply, readQueuedReplyReceipt } = await import('./thread-delivery-queue')
    const receipt = await readQueuedReplyReceipt(pool, userId, chain, parsed.data.text, requestId, parsed.data.runId, control)
    if (receipt) return receipt
    if (expected && expected.toLowerCase() !== chain.latestRunId) throw new ActionFailureError('threadReplaced')
    assertPlanSelection(planSelection)
    if (!planSelection?.enabled && (active || chain.attempts.at(-1)?.status === 'succeeded')) {
      const queued = await queueThreadReply(pool, userId, chain, parsed.data.text, requestId, parsed.data.runId, control)
      if (queued) return queued
    }
  }
  if ((effectiveDelivery || expected) && !requestId) throw new ActionFailureError('validationGeneric')
  if (parsed.data.requestId) {
    // The client anchors its first attempt, even when a lost response has
    // already moved this chain. Resolve that receipt before choosing work.
    const { rows: [scope] } = await pool.query(`SELECT r."issueId",CASE WHEN f.id IS NOT NULL THEN f."botId" ELSE r."botId" END AS "botId"
      FROM agent_runs r LEFT JOIN LATERAL (SELECT t.id,t."botId" FROM factory_attempts a
        JOIN factory_tasks t ON t.id=a."taskId" WHERE a."runId"=r.id AND t."userId"=r."userId" LIMIT 1) f ON true
      WHERE r.id=$1 AND r."userId"=$2`, [parsed.data.runId, userId])
    if (!scope) throw new ActionFailureError('runNotFound')
    const { submitThreadOnce } = await import('@/lib/thread-submission')
    return submitThreadOnce(pool, { userId, requestId: parsed.data.requestId, rootRunId: chain.rootRunId,
      requestedRunId: parsed.data.runId, previousRunId: chain.latestRunId, issueId: scope.issueId, botId: scope.botId, text: parsed.data.text, delivery: effectiveDelivery, modelChoice: parsed.data.modelChoice, expectedCodexPlan, systemEvent, codexGoal,
      modelActor: typeof source === 'object' && source.source === 'human' ? source.source : undefined,
      queueControl: effectiveDelivery === 'queue' ? control : undefined,
      mode: !systemEvent && active ? 'message' : 'continuation', orchestrated },
    sourceEventId => {
      // Only a fresh, prompt-bound reply must still address the same turn.
      // submitThreadOnce resolves an existing receipt before this callback.
      if (expected && expected.toLowerCase() !== chain.latestRunId) throw new ActionFailureError('threadReplaced')
      assertThreadSubmissionEligibility({
        active, hasModelChoice: Boolean(parsed.data.modelChoice), codexGoal: Boolean(codexGoal), claudeGoal,
        effectiveDelivery, hasSystemEvent: Boolean(systemEvent), latestRunId: chain.latestRunId,
        requestedRunId: parsed.data.runId, latestStatus: chain.attempts.at(-1)?.status,
      })
      return continueThread(userId, parsed.data.text, source, chain, sourceEventId, effectiveDelivery, parsed.data.modelChoice, control, undefined, planSelection, systemEvent, codexGoal)
    },
    !codexGoal && !parsed.data.modelChoice && (!control || control.kind === 'client_composed') && typeof source === 'object' && source.source === 'human'
      ? (sourceEventId, previousRunId, receiptOnly) => recoverThreadQuestionAnswer(userId, previousRunId, parsed.data.text, source.sessionId, sourceEventId, scope, receiptOnly)
      : undefined)
  }
  if (parsed.data.modelChoice) throw new ActionFailureError('threadCannotContinue')
  return continueThread(userId, parsed.data.text, source, chain, undefined, effectiveDelivery, parsed.data.modelChoice, control, undefined, planSelection)
}

/** A peer's message to a thread it was allowed to steer (decision 2026-11-19-2200). */
export async function sendPeerThreadMessage(userId: string, runId: string, text: string, delivery?: 'steer',
  peerAdmission?: AccountPeerMessageAdmission): Promise<{ runId: string; continued: boolean }> {
  const parsed = z.object({ runId: z.uuid(), text: z.string().trim().min(1).max(10_000) }).safeParse({ runId, text })
  if (!parsed.success || splitChatFiles(parsed.data.text).files.length) throw new ActionFailureError('messageRequired')
  const chain = await readRunChain(pool, userId, parsed.data.runId)
  if (!chain || !await threadAvailable(userId, chain.rootRunId)) throw new ActionFailureError('runNotFound')
  return continueThread(userId, parsed.data.text, 'peer', chain, undefined, delivery, undefined, undefined, peerAdmission)
}

/** Only the question that already existed when this owner submitted may be
 * retried. Never re-enter ordinary dispatch, target the chain's newer run or
 * forward an old answer as a mailbox message. */
async function recoverThreadQuestionAnswer(userId: string, previousRunId: string, text: string,
  sessionId: string, sourceEventId: string, scope: { issueId: string | null; botId: string | null }, receiptOnly: boolean) {
  const { rows: [identity] } = await pool.query(`SELECT q.id FROM coordinator_events submission
    JOIN factory_questions q ON q."originRunId"=$3 AND q."userId"=submission."userId"
      AND q."issueId"=submission."issueId" AND q."createdAt"<=submission."createdAt"
    JOIN factory_tasks t ON t.id=q."taskId" AND t."userId"=q."userId" AND t."issueId"=q."issueId"
      AND t."botId" IS NOT DISTINCT FROM submission."botId"
    JOIN agent_runs origin ON origin.id=q."originRunId" AND origin."userId"=q."userId" AND origin."issueId"=q."issueId"
    JOIN "session" human ON human.id=$6 AND human."userId"=submission."userId" AND human."expiresAt">clock_timestamp()
    WHERE submission.id=$1 AND submission."userId"=$2 AND submission."issueId"=$4
      AND submission."botId" IS NOT DISTINCT FROM $5::uuid`,
  [sourceEventId, userId, previousRunId, scope.issueId, scope.botId, sessionId])
  if (!identity) return null
  const { factoryRuntimeForBot } = await import('@/lib/factory/runtime')
  const { factoryEventId } = await import('@/lib/factory/event-id')
  const { questionFingerprint, humanQuestionAnswerSchema } = await import('@/lib/factory/questions/contract')
  const questions = factoryRuntimeForBot(scope.botId).questions
  const question = await questions.read(userId, identity.id)
  const answerId = factoryEventId('task-thread-question-answer', questionFingerprint({ questionId: question.id, userId, text }))
  if (question.answerId) {
    const saved = question.answer as { source?: string; userId?: string; input?: unknown } | null
    const parsed = humanQuestionAnswerSchema.safeParse(saved?.input)
    if (question.answerId !== answerId || question.answerSource !== 'human' || saved?.source !== 'human'
      || saved.userId !== userId || !parsed.success || parsed.data.answerId !== answerId || parsed.data.text !== text
      || parsed.data.reference.questionId !== question.id || parsed.data.reference.originRunId !== previousRunId
      || parsed.data.reference.originSessionId !== question.originSessionId
      || questionFingerprint(parsed.data.reference.binding) !== questionFingerprint(question.waitingBinding)
      || question.answerFingerprint !== questionFingerprint({ source: 'human', userId, input: parsed.data })) return null
    const { rows: [accepted] } = await pool.query(`SELECT e.result->'task'->>'sourceEventId' AS "requestEpoch",
        e.result->'task'->>'attemptId' AS "attemptId" FROM factory_events e
      JOIN agent_runs child ON child.id=$3::uuid AND child."userId"=$4 AND child."issueId"=$5
        AND child."questionContinuation"->>'questionId'=$6 AND child."questionContinuation"->>'originRunId'=$7
        AND child."questionContinuation"->>'originSessionId'=$8 AND child."questionContinuation"->>'requireSessionResume'='true'
      WHERE e."taskId"=$1 AND e."eventId"=$2 AND e.request=$9::jsonb
        AND e.result->>'questionId'=$6 AND e.result->>'answerId'=$10
        AND e.result->>'answerFingerprint'=$11 AND e.result->>'originRunId'=$7
        AND e.result->>'originSessionId'=$8 AND e.result->>'originAttemptId'=$12
        AND e.result->>'continuationRunId'=$3::text`,
    [question.taskId, factoryEventId('question-resume', answerId), question.continuationRunId, userId, scope.issueId,
      question.id, previousRunId, question.originSessionId, JSON.stringify({ kind: 'question_resume', source: 'human', userId, input: parsed.data }),
      answerId, question.answerFingerprint, question.attemptId])
    if (!accepted || !z.uuid().safeParse(accepted.requestEpoch).success || !z.uuid().safeParse(accepted.attemptId).success) return null
    const pendingWake = async () => Boolean((await pool.query(`SELECT 1 FROM factory_questions q
      JOIN factory_tasks t ON t.id=q."taskId" AND t."userId"=q."userId" AND t."issueId"=q."issueId"
      JOIN factory_attempts a ON a.id=t."attemptId" AND a."taskId"=t.id
      JOIN agent_runs child ON child.id=q."continuationRunId" AND child.id=a."runId"
        AND child."userId"=q."userId" AND child."issueId"=q."issueId"
      WHERE q.id=$1 AND q."userId"=$2 AND q."continuationRunId"=$3 AND q."answerId"=$4
        AND q.status='resuming' AND (q."expiresAt" IS NULL OR q."expiresAt">clock_timestamp())
        AND t.status='running' AND a.status='running' AND t.stage=q.stage
        AND t."sourceEventId"=$5::uuid AND t."attemptId"=$6::uuid AND t."candidateId" IS NOT DISTINCT FROM q."candidateId"
        AND child.status='queued' AND child."stopRequestedAt" IS NULL`,
    [question.id, userId, question.continuationRunId, answerId, accepted.requestEpoch, accepted.attemptId])).rowCount)
    if (await pendingWake()) {
      try {
        await questions.answer({ source: 'human', userId, sessionId }, parsed.data)
      } catch (error) {
        const { FactoryError } = await import('@/lib/factory/contract')
        if (!(error instanceof FactoryError) || !['factoryStopped', 'factoryQuestionExpired', 'factoryQuestionStale'].includes(error.code)
          || await pendingWake()) throw error
      }
    }
    return { runId: previousRunId, continued: false }
  }
  if (receiptOnly) return null
  await questions.answer({ source: 'human', userId, sessionId }, { reference: question.reference, answerId, text })
  return { runId: previousRunId, continued: false }
}

async function threadAvailable(userId: string, rootRunId: string) {
  const [root] = await db.select({ id: agentRuns.id }).from(agentRuns)
    .where(and(eq(agentRuns.id, rootRunId), eq(agentRuns.userId, userId), isNull(agentRuns.deletedAt),
      sql`${agentRuns.threadRelation} IS DISTINCT FROM 'fork'`))
  return Boolean(root)
}

async function attachMessageControl(userId: string, runId: string, eventId: string, control: ThreadMessageControl) {
  const attached = await db.execute(sql`
    INSERT INTO coordinator_events (id, "userId", "botId", "issueId", kind, "dedupeKey", payload, tier, "deliveredAt")
    SELECT ${eventId}, r."userId", r."botId", r."issueId", 'user_message', ${`thread-control:${eventId}`},
      ${JSON.stringify({ threadSubmission: { control } })}::jsonb, 'background', now()
    FROM ${agentRuns} r WHERE r.id=${runId} AND r."userId"=${userId}
    ON CONFLICT (id) DO UPDATE SET payload = jsonb_set(coalesce(coordinator_events.payload, '{}'::jsonb),
      '{threadSubmission}', coalesce(coordinator_events.payload->'threadSubmission', '{}'::jsonb) || (excluded.payload->'threadSubmission'))
    WHERE coordinator_events."userId"=excluded."userId"`)
  if (!attached.rowCount) throw new ActionFailureError('runNotFound')
}

async function sendActiveThreadMessage(
  userId: string,
  latestRunId: string,
  text: string,
  source: Source,
  automatic: boolean,
  sourceEventId?: string,
  delivery?: 'queue' | 'steer' | 'afterRun',
  control?: ThreadMessageControl,
  peerAdmission?: AccountPeerMessageAdmission,
  planSelection?: PlanSelection,
): Promise<{ runId: string; continued: boolean }> {
  assertPlanSelection(planSelection)
  if (planSelection?.enabled || control?.kind === 'plan' || isClaudeGoalControl('claude_code', control)) throw new ActionFailureError('threadDeliveryUnavailable')
  if (automatic) {
    const [run] = await db.select({ definition: agentRuns.agentDefinition }).from(agentRuns)
      .where(and(eq(agentRuns.id, latestRunId), eq(agentRuns.userId, userId))).limit(1)
    if (run?.definition?.codexGoal) throw new ActionFailureError('threadDeliveryUnavailable')
  }
  const messageSource: Parameters<typeof addRunMessage>[2] = peerAdmission ? { source: 'peer', admission: peerAdmission } : source
  if (delivery === 'steer') {
    if (control?.kind === 'compact') throw new ActionFailureError('threadDeliveryUnavailable')
    // Cursor queues during a prompt; Claude SDK may defer or fold an input. Only Codex exposes a native active-turn steer receipt.
    const [run] = await db.select({ harness: sql<string>`${agentRuns.agentDefinition}->>'harness'` })
      .from(agentRuns).innerJoin(devices, and(eq(devices.id, agentRuns.deviceId), eq(devices.ownerId, agentRuns.userId)))
      .where(and(eq(agentRuns.id, latestRunId), eq(agentRuns.userId, userId), eq(agentRuns.status, 'running'), isNull(agentRuns.stopRequestedAt),
        sql`${devices.harnesses} @> '[{"harness":"codex","installed":true,"activeTurnSteer":true}]'::jsonb`))
    if (run?.harness !== 'codex') throw new ActionFailureError('threadDeliveryUnavailable')
  }
  const messageId = sourceEventId ?? (control ? crypto.randomUUID() : undefined)
  if (control && messageId) await attachMessageControl(userId, latestRunId, messageId, control)
  await addRunMessage(userId, { runId: latestRunId, text }, messageSource, messageId)
  return { runId: latestRunId, continued: false }
}

async function continueThread(
  userId: string,
  text: string,
  source: Source,
  chain: NonNullable<Awaited<ReturnType<typeof readRunChain>>>,
  sourceEventId?: string,
  delivery?: 'queue' | 'steer' | 'afterRun',
  modelChoice?: ThreadModelChoice,
  control?: ThreadMessageControl,
  peerAdmission?: AccountPeerMessageAdmission,
  planSelection?: PlanSelection,
  systemEvent?: GitHubThreadEvent,
  codexGoal?: CodexGoalIntent,
): Promise<{ runId: string; continued: boolean }> {
  const latest = chain.attempts.find(attempt => attempt.runId === chain.latestRunId)!
  if (peerAdmission && source !== 'peer') throw new ActionFailureError('runNotFound')
  if (modelChoice && (!isOwnerSource(source) || delivery || systemEvent || latest.nativeGoal || chain.codexPlanEnabled ||
    (latest.stage && latest.stage !== 'execute') || (control && control.kind !== 'client_composed')))
    throw new ActionFailureError('threadCannotContinue')
  const automatic = Boolean(systemEvent) || (typeof source === 'object' && source.source === 'orchestrator')
  if (automatic && chain.codexPlanEnabled) throw new ActionFailureError('threadPlanChanged')
  const { rows: [question] } = await pool.query('SELECT 1 FROM factory_questions WHERE "originRunId"=$1 AND "userId"=$2 LIMIT 1', [latest.runId, userId])
  if (UNFINISHED_RUN_STATUSES.some(status => status === latest.status)) {
    return sendActiveThreadMessage(userId, latest.runId, text, source, automatic, sourceEventId, delivery, control, peerAdmission, planSelection)
  }
  if (peerAdmission) throw new ActionFailureError('runNotActive')
  const [run] = await db.select().from(agentRuns).where(and(eq(agentRuns.id, latest.runId), eq(agentRuns.userId, userId))).limit(1)
  if (!run) throw new ActionFailureError('runNotFound')
  if (((delivery === 'queue' || delivery === 'afterRun') && (run.stopRequestedAt || run.stopReason === 'cancelled')) ||
    (automatic && run.agentDefinition?.codexGoal && !run.agentDefinition.codexGoalClearedAt))
    throw new ActionFailureError('threadDeliveryUnavailable')
  // Only the original question can consume a reply after its worker has ended.
  if (question) {
    if (codexGoal) throw new ActionFailureError('threadCannotContinue')
    if (delivery === 'afterRun') throw new ActionFailureError('factoryQuestionNeedsAnswerTool')
    if (modelChoice || (control && control.kind !== 'client_composed')) throw new ActionFailureError('threadCannotContinue')
    const messageId = sourceEventId ?? (control ? crypto.randomUUID() : undefined)
    if (control && messageId) await attachMessageControl(userId, latest.runId, messageId, control)
    await addRunMessage(userId, { runId: latest.runId, text }, source, messageId)
    return { runId: latest.runId, continued: false }
  }
  // A late steer must not turn into a fresh worker dispatch after the old
  // session ended. The owner UI resubmits against the exact Foreman turn.
  assertPlanSelection(planSelection)
  // An explicitly selected, still-enabled plan is the same command as /plan.
  if (isOwnerSource(source) && !systemEvent && !codexGoal && planSelection?.expected !== true &&
      (!control || control.kind === 'client_composed')) {
    const { factoryReplyTarget } = await import('./tenant-data/standalone-replies')
    if (await factoryReplyTarget(pool, userId, chain.threadId, latest.runId)) throw new ActionFailureError('threadReplaced')
  }
  if (run.status === 'failed' && run.questionContinuation?.requireSessionResume === true) throw new ActionFailureError('threadCannotContinue')
  if (!run.deviceRepoId) throw new ActionFailureError('threadCannotContinue')
  if (!run.issueId) {
    if (systemEvent || codexGoal || modelChoice || planSelection?.enabled ||
      (control && control.kind !== 'client_composed') || !isOwnerSource(source))
      throw new ActionFailureError('threadCannotContinue')
    const { continueStandaloneThread } = await import('@/lib/threads/standalone')
    return continueStandaloneThread(run, text, sourceEventId, delivery === 'afterRun')
  }
  const issueId = run.issueId
  const { dispatchToTask, latestTaskRun } = await import('@/lib/thread-dispatch')
  const side = run.threadRelation === 'side'
  if (!side && (await latestTaskRun(pool, userId, issueId))?.id !== run.id) throw new ActionFailureError('threadReplaced')
  if (codexGoal && planSelection?.enabled) throw new ActionFailureError('threadPlanChanged')
  if (planSelection?.enabled && control?.kind !== 'plan') {
    if (delivery || (control && control.kind !== 'client_composed')) throw new ActionFailureError('threadDeliveryUnavailable')
    const { prepareSelectedCodexPlan } = await import('@/lib/thread-commands')
    control = await prepareSelectedCodexPlan(pool, userId, run.id, text)
  }
  const claudeGoal = isClaudeGoalControl(run.agentDefinition?.harness, control)
  if (claudeGoal) {
    if (delivery || modelChoice || !run.workspaceId || !run.deviceId || !isOwnerSource(source)) throw new ActionFailureError('threadCannotContinue')
    const { readThreadGoalActions } = await import('@/lib/thread-goal-view')
    const actions = await readThreadGoalActions({ ownerId: userId, workspaceId: run.workspaceId, issueId, rootRunId: chain.rootRunId, latestRunId: run.id, goal: null })
    if (!actions || !('claude' in actions) || !actions.claude) throw new ActionFailureError('threadCannotContinue')
  }
  const result = await dispatchToTask(userId, issueId, {
    note: control?.kind === 'plan' ? control.task : text,
    side,
    expectedRunId: run.id,
    start: async (previous, note) => {
      if (!previous) throw new ActionFailureError('threadReplaced')
      if ((automatic || codexGoal || claudeGoal) && (await readRunChain(pool, userId, chain.rootRunId))?.codexPlanEnabled)
        throw new ActionFailureError('threadPlanChanged')
      if (side && codexGoal) throw new ActionFailureError('threadCannotContinue')
      const request = await prepareContinuationRequest(userId, run, issueId, text, isOwnerSource(source), sourceEventId, systemEvent)
      return queueNextRun(userId, run, previous, note, request, modelChoice, control, systemEvent ? sourceEventId : undefined, codexGoal)
    },
  })
  if ('error' in result) throw new ActionFailureError(isActionErrorCode(result.error) ? result.error : 'runInvalid')
  if (result.thread === 'working') throw new ActionFailureError('threadCannotContinue')
  const origin = isOwnerSource(source) ? 'owner' : 'peer'
  await recordContinuationDisplayMessage(userId, result.runId, text, origin, sourceEventId, Boolean(codexGoal?.resume))
  return { runId: result.runId, continued: true }
}
