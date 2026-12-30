import 'server-only'
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db, pool } from '@/lib/db'
import { agentRuns } from '@/lib/db/schema'
import { threadModelChoice, type ThreadModelChoice } from '@/lib/thread-model-choice'
import type { TaskThreadRun } from '@/lib/thread-dispatch'
import { ActionFailureError } from '@/lib/action-error'
import { ACTION_ERROR_CODES, type ActionErrorCode } from '@/lib/action-result'
import { addRunMessage, type AccountPeerMessageAdmission } from '@/lib/agent-runs'
import { readRunChain } from '@/lib/threads/read'
import { linkReplyVersionResult } from '@/lib/thread-reply-versions'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { splitChatFiles } from '@mikka/protocol/chat-attachments'
import { isClaudeGoalControl, type GitHubThreadEvent } from '@mikka/protocol/slash-commands'
import type { CodexGoalIntent } from '@mikka/protocol/run'
import { normalizeThreadDelivery } from '@/lib/thread-delivery'
import {
  assertThreadSubmissionEligibility,
  prepareContinuationRequest,
  queueLocalSideRun,
  queueNextRun,
  recordContinuationDisplayMessage,
  recordForkDisplayMessage,
  resolveContinuationRunModel,
  validateThreadAttachments,
  withReferenceNote,
  type ThreadMessageControl,
} from './thread-continue-runs'

export type { ThreadMessageControl }

type Source = Exclude<Parameters<typeof addRunMessage>[2], { source: 'peer' }> & { expectedLatestRunId?: string; retryRunId?: string }
const isActionErrorCode = (code: string): code is ActionErrorCode => (ACTION_ERROR_CODES as readonly string[]).includes(code)
const isOwnerSource = (source: Source) => source === 'user' || (typeof source === 'object' && source.source === 'human')

type PlanSelection = { enabled: boolean; expected?: boolean }

function assertPlanSelection(selection: PlanSelection | undefined) {
  if (selection?.expected !== undefined && selection.expected !== selection.enabled) throw new ActionFailureError('threadPlanChanged')
}

/**
 * An owner can steer an active worker in place (R-10, R-81). Issue-backed
 * workers and historical native threads can continue on the same machine.
 * After an Eve handoff, an idle worker needs a new Foreman turn unless it
 * asked a question or the owner explicitly retries its failed run.
 */
export async function sendThreadMessage(
  userId: string,
  runId: string,
  text: string,
  source: Source = 'user',
  requestId?: string,
  delivery?: 'queue' | 'steer' | 'interrupt' | 'afterRun' | 'version',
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
  if (!chain || await threadDeleted(chain.rootRunId)) throw new ActionFailureError('runNotFound')
  const orchestrated = !systemEvent && typeof source === 'object' && source.source === 'orchestrator'
  const planSelection = (typeof source === 'object' && source.source === 'human') || (source === 'user' && delivery === 'version')
    ? { enabled: chain.codexPlanEnabled === true, expected: expectedCodexPlan } : undefined
  await validateThreadAttachments(userId, parsed.data.runId, parsed.data.text)
  const effectiveDelivery = normalizeThreadDelivery(delivery, control)
  if (systemEvent && (effectiveDelivery !== 'afterRun' || source === 'user' || !requestId)) throw new ActionFailureError('threadDeliveryUnavailable')
  const active = UNFINISHED_RUN_STATUSES.some(status => status === chain.attempts.at(-1)?.status)
  if (typeof source === 'object' && source.source === 'human' && source.retryRunId &&
    (source.retryRunId !== parsed.data.runId || source.retryRunId !== chain.latestRunId || chain.attempts.at(-1)?.status !== 'failed'))
    throw new ActionFailureError('threadCannotContinue')
  const claudeGoal = isClaudeGoalControl('claude_code', control)
  if (!claudeGoal && effectiveDelivery === 'queue' && requestId && !parsed.data.modelChoice && control?.kind !== 'plan') {
    const { queueThreadReply, readQueuedReplyReceipt } = await import('./thread-delivery-queue')
    const receipt = await readQueuedReplyReceipt(pool, userId, chain, parsed.data.text, requestId, parsed.data.runId, control)
    if (receipt) return receipt
    assertPlanSelection(planSelection)
    if (active && !planSelection?.enabled) {
      const queued = await queueThreadReply(pool, userId, chain, parsed.data.text, requestId, parsed.data.runId, control)
      if (queued) return queued
    }
  }
  const expected = typeof source === 'object' && source.source === 'human' ? source.expectedLatestRunId : undefined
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
  if (!chain || await threadDeleted(chain.rootRunId)) throw new ActionFailureError('runNotFound')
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

/** A deleted thread (#2936) takes no more work until it is restored. */
async function threadDeleted(rootRunId: string) {
  return Boolean((await pool.query('SELECT 1 FROM agent_runs WHERE id=$1 AND "deletedAt" IS NOT NULL', [rootRunId])).rowCount)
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
  delivery?: 'queue' | 'steer' | 'interrupt' | 'afterRun' | 'version',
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
    const { rows: [run] } = await pool.query(`SELECT coalesce(r."agentDefinition"->>'harness',a.harness) AS harness
      FROM agent_runs r JOIN agents a ON a.id=r."agentId" JOIN devices device ON device.id=r."deviceId" AND device."ownerId"=r."userId"
      WHERE r.id=$1 AND r."userId"=$2 AND r.status='running' AND device.harnesses @> '[{"harness":"codex","installed":true,"activeTurnSteer":true}]'::jsonb
      AND r."stopRequestedAt" IS NULL`, [latestRunId, userId])
    if (run?.harness !== 'codex') throw new ActionFailureError('threadDeliveryUnavailable')
  } else if (!control && isOwnerSource(source)) {
    if (await (await import('@/lib/factory/request-epoch')).continueActiveFactoryRequest(pool, userId, latestRunId, text, sourceEventId, sourceEventId ? { recordOwnerMessage: true, interrupt: delivery === 'interrupt' } : undefined))
      return { runId: latestRunId, continued: false }
  }
  if (delivery === 'interrupt') throw new ActionFailureError('threadDeliveryUnavailable')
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
  delivery?: 'queue' | 'steer' | 'interrupt' | 'afterRun' | 'version',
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
  if (UNFINISHED_RUN_STATUSES.some(status => status === latest.status)) {
    return sendActiveThreadMessage(userId, latest.runId, text, source, automatic, sourceEventId, delivery, control, peerAdmission, planSelection)
  }
  if (peerAdmission) throw new ActionFailureError('runNotActive')
  const [run] = await db.select().from(agentRuns).where(and(eq(agentRuns.id, latest.runId), eq(agentRuns.userId, userId))).limit(1)
  if (!run) throw new ActionFailureError('runNotFound')
  if (((delivery === 'queue' || delivery === 'afterRun') && (run.stopRequestedAt || run.stopReason === 'cancelled')) ||
    (automatic && run.agentDefinition?.codexGoal && !run.agentDefinition.codexGoalClearedAt))
    throw new ActionFailureError('threadDeliveryUnavailable')
  // An ended run that asked a Factory question is answered there, as before.
  const { rows: [question] } = await pool.query('SELECT 1 FROM factory_questions WHERE "originRunId"=$1 AND "userId"=$2 LIMIT 1', [latest.runId, userId])
  if (question) {
    if (codexGoal) throw new ActionFailureError('threadCannotContinue')
    if (delivery === 'afterRun' || delivery === 'version') throw new ActionFailureError('factoryQuestionNeedsAnswerTool')
    if (modelChoice || (control && control.kind !== 'client_composed')) throw new ActionFailureError('threadCannotContinue')
    const messageId = sourceEventId ?? (control ? crypto.randomUUID() : undefined)
    if (control && messageId) await attachMessageControl(userId, latest.runId, messageId, control)
    await addRunMessage(userId, { runId: latest.runId, text }, source, messageId)
    return { runId: latest.runId, continued: false }
  }
  assertPlanSelection(planSelection)
  if (run.status === 'failed' && run.questionContinuation?.requireSessionResume === true) throw new ActionFailureError('threadCannotContinue')
  if (!run.deviceRepoId) throw new ActionFailureError('threadCannotContinue')
  if (!run.issueId) {
    if (systemEvent || codexGoal || modelChoice || planSelection?.enabled || delivery === 'version' ||
      (control && control.kind !== 'client_composed') || !isOwnerSource(source))
      throw new ActionFailureError('threadCannotContinue')
    const { continueStandaloneThread } = await import('@/lib/threads/standalone')
    const message = await withReferenceNote(userId, run.workspaceId, text, text, isOwnerSource(source))
    const retryRunId = typeof source === 'object' && source.source === 'human' ? source.retryRunId : undefined
    return continueStandaloneThread(run, text, message ?? text, sourceEventId, delivery === 'afterRun', retryRunId)
  }
  const issueId = run.issueId
  const { dispatchToTask, latestTaskRun } = await import('@/lib/thread-dispatch')
  const sibling = run.threadRelation === 'fork' || run.threadRelation === 'side' ? run.threadRelation : undefined
  if (!sibling && (await latestTaskRun(pool, userId, issueId))?.id !== run.id) throw new ActionFailureError('threadReplaced')
  const version = delivery === 'version' ? (await db.execute<{ executionNote: string; plan: boolean }>(
    sql`SELECT v."executionNote", anchor."agentDefinition"#>>'{followUpControl,kind}'='plan' AS plan
     FROM thread_reply_versions v JOIN ${agentRuns} anchor ON anchor.id=v."anchorRunId"
       AND anchor."userId"=v."userId" AND anchor."workspaceId"=v."workspaceId"
     WHERE v."sourceEventId"=${sourceEventId} AND v."userId"=${userId} AND v."workspaceId"=${run.workspaceId} AND v."admissionRunId"=${run.id} AND v.text=${text}`)).rows[0] : undefined
  if (delivery === 'version' && !version) throw new ActionFailureError('submissionConflict')
  if (codexGoal && planSelection?.enabled) throw new ActionFailureError('threadPlanChanged')
  if ((planSelection?.enabled || version?.plan) && control?.kind !== 'plan') {
    if ((!version && delivery) || (control && control.kind !== 'client_composed')) throw new ActionFailureError('threadDeliveryUnavailable')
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
    requireContinuation: Boolean(modelChoice || control?.kind === 'plan' || systemEvent || codexGoal || claudeGoal),
    sibling: sibling && { runId: run.id, relation: sibling },
    expectedRunId: run.id,
    start: async (previous, note) => {
      if (!previous) throw new ActionFailureError('threadReplaced')
      if ((automatic || codexGoal || claudeGoal) && (await readRunChain(pool, userId, chain.rootRunId))?.codexPlanEnabled)
        throw new ActionFailureError('threadPlanChanged')
      const resolvedNote = await withReferenceNote(userId, run.workspaceId, text, version?.executionNote ?? note, isOwnerSource(source))
      if (sibling === 'side') {
        if (codexGoal) throw new ActionFailureError('threadCannotContinue')
        return queueNextSideRun(userId, run, previous, resolvedNote, sourceEventId, modelChoice, control, Boolean(version))
      }
      // Local forks were admitted outside the primary Factory request. Continue through that same admission.
      if (sibling === 'fork' && !previous.cloud && isOwnerSource(source) && !systemEvent && !control && !codexGoal && !version) {
        return queueNextRun(userId, run, previous, resolvedNote, undefined, modelChoice, { requestId: sourceEventId ?? crypto.randomUUID() })
      }
      const request = await prepareContinuationRequest(userId, run, issueId, text, isOwnerSource(source), sourceEventId, systemEvent)
      return queueNextRun(userId, run, previous, resolvedNote, request, modelChoice, undefined, control, systemEvent ? sourceEventId : undefined, codexGoal)
    },
  })
  if ('error' in result) throw new ActionFailureError(isActionErrorCode(result.error) ? result.error : 'runInvalid')
  if (result.thread === 'message') return { runId: result.runId, continued: false }
  const origin = isOwnerSource(source) ? 'owner' : 'peer'
  await recordContinuationDisplayMessage(userId, result.runId, text, origin, sourceEventId, Boolean(codexGoal?.resume))
  return { runId: result.runId, continued: true }
}

/** Continue a finished side thread (`threadRelation = 'side'`) without touching the primary task's Factory lifecycle. */
async function queueNextSideRun(
  userId: string,
  run: typeof agentRuns.$inferSelect,
  previous: TaskThreadRun,
  note: string | undefined,
  sourceEventId?: string,
  modelChoice?: ThreadModelChoice,
  control?: ThreadMessageControl,
  isReplyVersion = false,
): Promise<{ runId: string }> {
  const issueId = run.issueId!
  const runModel = await resolveContinuationRunModel(userId, run, previous, modelChoice)
  const promptText = note?.trim() || run.prompt
  if (!previous.cloud) {
    return queueLocalSideRun(userId, run, previous, runModel, promptText, sourceEventId, modelChoice, control, isReplyVersion)
  }
  if ((previous.harness !== 'codex' && previous.harness !== 'claude_code') || !run.workspaceId || !run.deviceRepoId) {
    throw new ActionFailureError('threadCannotContinue')
  }
  const [{ withProjectResourceLease }, { queueCloudRun }, { startThreadMachine }] = await Promise.all([
    import('@/lib/project-resources/store'),
    import('@/lib/computer/queue-run'),
    import('@/lib/run-leases'),
  ])
  const actor = { userId, workspaceId: run.workspaceId }
  const queued = await withProjectResourceLease(userId, actor.workspaceId, async () => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const out = await queueCloudRun(pool, actor, {
        ...runModel,
        botId: previous.cloud!.botId, issueId, agentId: run.agentId, deviceRepoId: run.deviceRepoId!,
        title: '', body: '', forkPrompt: promptText, readOnly: previous.readOnly, withoutBot: run.botId === null,
        threadRunId: run.id, origin: 'web', originRef: null,
        ...(control ? { followUpControl: control } : {}),
        ...(sourceEventId ? { idempotencyKey: `thread:${run.id}:${sourceEventId}` } : {}),
      }, client)
      await client.query(
        `UPDATE agent_runs SET "continuesRunId"=$2,"threadRelation"='side',"updatedAt"=now() WHERE id=$1 AND "userId"=$3`,
        [out.runId, run.id, userId],
      )
      if (isReplyVersion && sourceEventId) {
        await linkReplyVersionResult(client, { sourceEventId, admissionRunId: run.id, userId, resultRunId: out.runId, issueId })
      }
      await client.query('COMMIT')
      return out
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  })
  await startThreadMachine(actor, queued.runId)
  return queued
}

/** Fork from a message (#2936, #4073, ADR 2026-12-06-1325): creates a new independent sibling thread. */
export async function forkThread(userId: string, workspaceId: string, input: { runId: string; itemId?: string | null; mode: import('./thread-fork-context').ForkMode; text: string; requestId: string }): Promise<{ runId: string; threadId: string; replacedThreadId: string | null }> {
  const parsed = z.object({ runId: z.uuid(), itemId: z.string().min(1).max(200).nullish(), mode: z.enum(['full', 'summary']), text: z.string().trim().min(1).max(4_000), requestId: z.uuid() }).safeParse(input)
  if (!parsed.success) throw new ActionFailureError(typeof input?.text === 'string' && !input.text.trim() ? 'messageRequired' : 'validationGeneric')
  const { readOwnedThread } = await import('./thread-lifecycle-owner')
  const chain = await readOwnedThread(pool, { ownerId: userId, workspaceId, runId: parsed.data.runId })
  if (!chain) throw new ActionFailureError('runNotFound')
  const reference = parsed.data.runId.toLowerCase()
  const sourceRunId = chain.attempts.some(attempt => attempt.runId === reference) ? reference : chain.latestRunId
  const [run] = await db.select().from(agentRuns).where(and(eq(agentRuns.id, chain.latestRunId), eq(agentRuns.userId, userId))).limit(1)
  if (!run || run.deletedAt) throw new ActionFailureError('runNotFound')
  if (!run.issueId) throw new ActionFailureError('threadCannotContinue')
  const { forkNote } = await import('./thread-fork-context')
  const fork = await forkNote(pool, userId, chain, { runId: sourceRunId, itemId: parsed.data.itemId }, parsed.data.mode, parsed.data.text)
  if (!fork) throw new ActionFailureError('runNotFound')
  const { readTaskThreadRun, admittedThreadId } = await import('@/lib/thread-dispatch')
  const sourceRun = await readTaskThreadRun(pool, userId, run.id)
  if (!sourceRun) throw new ActionFailureError('runNotFound')
  const queued = await queueNextRun(userId, run, sourceRun, fork.note, undefined, undefined, { requestId: parsed.data.requestId, parentRunId: fork.sourceRunId })
  if ('error' in queued) throw new ActionFailureError(isActionErrorCode(queued.error) ? queued.error : 'runInvalid')
  await recordForkDisplayMessage(userId, queued.runId, parsed.data.requestId, parsed.data.text)
  return { runId: queued.runId, threadId: await admittedThreadId(userId, run.issueId, queued.runId), replacedThreadId: null }
}
