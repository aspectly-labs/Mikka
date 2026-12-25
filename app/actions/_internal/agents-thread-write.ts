import { z } from 'zod'
import { ActionFailureError, runAction } from '@/lib/action-error'
import { auth } from '@/lib/auth'
import { pool } from '@/lib/db'
import { desktopHumanSessionId } from '@/lib/desktop-rpc/session'
import { FactoryError } from '@/lib/factory/contract'
import { headers } from '@/lib/server-runtime/headers'
import { sendThreadMessage } from '@/lib/thread-continue'
import { threadModelChoice } from '@/lib/thread-model-choice'
import { loadWorkspaceContext } from '@/lib/workspace-access'
import {
  readableThread, requireThreadHumanSession, threadColumns,
  type ChainSummary, type GoalActionTarget, type SendIssueThreadMessageInput, type SendIssueThreadMessageResult,
} from './agents-auth'

export type OriginalSessionQuestion = {
  questionId: string
  questionRevision: number
  questionStatus: string
  continuationRunId: string | null
  originRunId: string
  originSessionId: string | null
  botId: string
  taskStatus: string
  runStatus: string
  binding: unknown
  recoveryRequest?: { input?: unknown } | null
}

type AssertWritableFn = (
  userId: string,
  row: { id: string; issueId: string | null; kind?: string | null; threadRelation?: string | null },
) => Promise<{ nativeGoal?: boolean } | undefined>

function originalSessionRetryAvailable(question: OriginalSessionQuestion | undefined, runId: string) {
  return !!question && (!!question.recoveryRequest || (question.questionStatus === 'blocked' && question.taskStatus === 'blocked' && question.runStatus === 'failed' && question.continuationRunId === runId))
}

function validateThreadSendInput(input: SendIssueThreadMessageInput) {
  const text = z.string().trim().min(1).max(10_000).safeParse(input.text)
  if (!text.success) throw new ActionFailureError('messageRequired')
  if (input.retryOriginalSession !== undefined && input.retryOriginalSession !== true) throw new ActionFailureError('runInvalid')
  if (input.delivery !== undefined && (!['queue', 'steer', 'interrupt'].includes(input.delivery) || !input.requestId || input.retryOriginalSession)) throw new ActionFailureError('validationGeneric')
  if (input.requestId !== undefined && !z.uuid().safeParse(input.requestId).success) throw new ActionFailureError('validationGeneric')
  if (input.modelChoice !== undefined && (input.retryOriginalSession || !input.requestId || !threadModelChoice.safeParse(input.modelChoice).success)) throw new ActionFailureError('validationGeneric')
  if (input.requestId !== undefined && input.retryOriginalSession) throw new ActionFailureError('validationGeneric')
  if (input.expectedCodexPlan !== undefined && (typeof input.expectedCodexPlan !== 'boolean' || input.retryOriginalSession)) throw new ActionFailureError('validationGeneric')
  if (input.questionWakeGeneration !== undefined && (!input.retryOriginalSession || !z.uuid().safeParse(input.questionWakeGeneration).success)) throw new ActionFailureError('validationGeneric')
  return text.data
}

async function expandThreadMessageBody(
  input: SendIssueThreadMessageInput,
  baseText: string,
  userId: string,
  workspaceId: string | null,
  control: unknown,
  runtime: { harness: string; commands: Array<{ name: string; description?: string; _meta: { source: string } }> } | null,
) {
  const slashProtocol = await import('@mikka/protocol/slash-commands')
  let body = baseText
  if (!control && input.references?.length) {
    const refsMod = await import('@/lib/thread-references-server')
    const refs = z.array(refsMod.threadReference).max(20).safeParse(input.references)
    if (!refs.success) throw new ActionFailureError('validationGeneric')
    const resolved = await refsMod.resolveThreadReferences(pool, userId, workspaceId, refs.data)
    body = refsMod.expandReferences(resolved) + body
    if (body.length > 10_000) throw new ActionFailureError('messageRequired')
  }
  if (!control && input.mentions?.length) {
    const parsedMentions = slashProtocol.structuredMentionsSchema.safeParse(input.mentions)
    if (!parsedMentions.success) throw new ActionFailureError('validationGeneric')
    const { resolveStructuredMentions, expandStructuredMentions } = await import('@/lib/thread-references-server')
    const runtimeSkills = runtime?.commands.filter(c => c._meta.source === 'skill').map(c => ({ name: c.name, description: c.description }))
    const resolvedMentions = await resolveStructuredMentions(pool, userId, workspaceId, parsedMentions.data, { runtimeSkills })
    const mentionPrefix = expandStructuredMentions(resolvedMentions)
    if (mentionPrefix && body.length + mentionPrefix.length <= 10_000) body = mentionPrefix + body
  }
  if (!control && runtime) {
    const skillMentions = (input.mentions ?? []).filter(m => m.kind === 'skill').map(m => m.id)
    const runtimeSkills = runtime.commands.filter(c => c._meta.source === 'skill').map(c => c.name)
    const knownSkills = [...new Set([...skillMentions, ...runtimeSkills])]
    if (knownSkills.length) {
      const resolvedSkills = slashProtocol.resolveSkillMentionsForHarness(runtime.harness, body, knownSkills)
      if (resolvedSkills.text.length <= 10_000) body = resolvedSkills.text
    }
  }
  return body
}

export async function executeSendIssueThreadMessage(
  deps: {
    assertWritable: AssertWritableFn
    readOriginalSessionRetry: (userId: string, runId: string, issueId: string) => Promise<{ requestId: string; question: OriginalSessionQuestion | undefined }>
    refuseUnavailableReferences: (userId: string, runId: string, text: string) => Promise<void>
  },
  input: SendIssueThreadMessageInput,
): Promise<SendIssueThreadMessageResult> {
  const textData = validateThreadSendInput(input)
  const { row, user } = await readableThread(input.issueId, input.runId, threadColumns)
  const session = await requireThreadHumanSession(user.id)
  if (input.expectedOwnerId && session.user.id !== input.expectedOwnerId) throw new ActionFailureError('authRequired')
  if (input.expectedWorkspaceId && (await loadWorkspaceContext(undefined, session.user)).workspace.id !== input.expectedWorkspaceId) throw new ActionFailureError('workspaceAccessDenied')
  if (row.userId !== user.id) throw new ActionFailureError('runNotFound')
  const controlTarget = await deps.assertWritable(user.id, row)
  if (input.goal !== undefined) {
    const { codexGoalRequestSchema } = await import('@mikka/protocol/run')
    if (!input.requestId || !input.expectedOwnerId || !input.expectedWorkspaceId || input.retryOriginalSession ||
      input.delivery || input.modelChoice || input.expectedCodexPlan !== undefined || input.sendAsText || input.references?.length || input.mentions?.length)
      throw new ActionFailureError('validationGeneric')
    if (row.workspaceId !== input.expectedWorkspaceId) throw new ActionFailureError('workspaceAccessDenied')
    const goal = codexGoalRequestSchema.safeParse(input.goal)
    if (!goal.success) throw new ActionFailureError('validationGeneric')
    return sendThreadMessage(user.id, row.id, textData, { source: 'human', sessionId: session.session.id },
      input.requestId, undefined, undefined, undefined, undefined, undefined,
      { id: input.requestId.toLowerCase(), objective: textData, tokenBudget: goal.data.tokenBudget })
  }
  if (input.questionWakeGeneration !== undefined) {
    if (!row.issueId) throw new ActionFailureError('threadCannotContinue')
    try {
      const { retryQueuedQuestionWake } = await import('@/lib/factory/questions/wake')
      return await retryQueuedQuestionWake(pool, { userId: user.id, sessionId: session.session.id }, row.id, input.questionWakeGeneration)
    } catch (error) {
      if (error instanceof FactoryError) throw new ActionFailureError(error.code === 'factoryNotFound' ? 'runNotFound' : 'threadRecoveryUnavailable', undefined, undefined, { cause: error })
      throw error
    }
  }
  if (input.retryOriginalSession && row.issueId) {
    const { requestId, question } = await deps.readOriginalSessionRetry(user.id, row.id, row.issueId)
    if (question) {
      if (!originalSessionRetryAvailable(question, row.id)) throw new ActionFailureError('threadCannotContinue')
      const recoveryInput = question.recoveryRequest?.input ?? { requestId, expectedFailedRunId: row.id, reference: { questionId: question.questionId, questionRevision: question.questionRevision, binding: question.binding, originRunId: question.originRunId, originSessionId: question.originSessionId } }
      try {
        const { factoryRuntimeForBot } = await import('@/lib/factory/runtime')
        const recovered = await factoryRuntimeForBot(question.botId).questions.recover({ source: 'human', userId: user.id, sessionId: session.session.id }, recoveryInput as Parameters<ReturnType<typeof factoryRuntimeForBot>['questions']['recover']>[1])
        return { runId: recovered.continuationRunId, continued: true }
      } catch (error) {
        if (error instanceof FactoryError) throw new ActionFailureError(error.code === 'factoryNotFound' ? 'runNotFound' : 'threadRecoveryUnavailable', undefined, undefined, { cause: error })
        throw error
      }
    }
  }
  if (input.retryOriginalSession && controlTarget?.nativeGoal) throw new ActionFailureError('threadCannotContinue')
  const { prepareThreadSlashMessage } = await import('@/lib/thread-commands')
  const prepared = await prepareThreadSlashMessage(pool, user.id, row.id, textData, {
    sendAsText: input.sendAsText,
    hasSkillMentions: Boolean(input.mentions?.some(m => m.kind === 'skill')),
  })
  if (prepared.kind === 'blocked') return { runId: prepared.runId, continued: false, blocked: prepared.blocked }
  const body = await expandThreadMessageBody(input, textData, user.id, row.workspaceId ?? null, prepared.control, prepared.runtime)
  await deps.refuseUnavailableReferences(user.id, row.id, textData)
  return sendThreadMessage(user.id, row.id, body, { source: 'human', sessionId: session.session.id }, input.requestId, input.delivery, input.modelChoice, prepared.control, input.expectedCodexPlan)
}

export async function executeBtwThreadMessage(
  assertWritable: AssertWritableFn,
  readChain: (userId: string, runId: string) => Promise<ChainSummary>,
  input: { issueId: string | null; runId: string; text: string; fromMessageId?: string | null },
) {
  const text = z.string().trim().min(1).max(10_000).safeParse(input.text)
  if (!text.success) throw new ActionFailureError('messageRequired')
  if (input.fromMessageId !== undefined && input.fromMessageId !== null && !z.uuid().safeParse(input.fromMessageId).success) {
    throw new ActionFailureError('validationGeneric')
  }
  const { row, user } = await readableThread(input.issueId, input.runId, threadColumns)
  if (row.userId !== user.id) throw new ActionFailureError('runNotFound')
  await assertWritable(user.id, row)
  const { spawnThread } = await import('@/lib/thread-lifecycle')
  const { appendThreadSystemEvent } = await import('@/lib/thread-commands')
  const chain = await readChain(user.id, row.id)
  const targetRunId = chain?.latestRunId ?? row.id
  const sideRun = await spawnThread(user, row.id, { relation: 'side', fromMessageId: input.fromMessageId ?? null, question: text.data })
  if (!sideRun) throw new ActionFailureError('threadCannotContinue')
  await appendThreadSystemEvent(targetRunId, user.id, { kind: 'side_note', question: text.data, sideRunId: String(sideRun.id), status: 'pending' })
  return { stored: true, sideRunId: String(sideRun.id) }
}

export async function executeCompactThread(assertWritable: AssertWritableFn, input: { issueId: string | null; runId: string; instructions?: string }) {
  const instructions = input.instructions?.trim().slice(0, 4_000) || undefined
  const { row, user } = await readableThread(input.issueId, input.runId, threadColumns)
  if (row.userId !== user.id) throw new ActionFailureError('runNotFound')
  await assertWritable(user.id, row)
  const display = instructions ? `/compact ${instructions}` : '/compact'
  const result = await sendThreadMessage(user.id, row.id, display, 'user', undefined, undefined, undefined, { kind: 'compact', ...(instructions ? { instructions } : {}) })
  return { requested: true, runId: result.runId, continued: result.continued }
}

export async function executeSetThreadCodexPlan(assertWritable: AssertWritableFn, input: { issueId: string | null; runId: string; enabled: boolean }) {
  if (typeof input.enabled !== 'boolean') throw new ActionFailureError('validationGeneric')
  const { row, user } = await readableThread(input.issueId, input.runId, threadColumns)
  if (row.userId !== user.id) throw new ActionFailureError('runNotFound')
  await assertWritable(user.id, row)
  const { setThreadCodexPlanSelection } = await import('@/lib/thread-commands')
  if (!row.issueId) return setThreadCodexPlanSelection(pool, user.id, row.id, input.enabled)
  const { withTaskDispatchLock } = await import('@/lib/task-dispatch-lock')
  return withTaskDispatchLock(user.id, row.issueId, () => setThreadCodexPlanSelection(pool, user.id, row.id, input.enabled))
}

async function requireHumanGoalTarget(assertWritable: AssertWritableFn, input: GoalActionTarget) {
  const { row, user } = await readableThread(input.issueId, input.runId, threadColumns)
  const session = await requireThreadHumanSession(user.id)
  if (input.expectedOwnerId !== session.user.id) throw new ActionFailureError('authRequired')
  if (row.userId !== user.id || !row.workspaceId || !row.issueId) throw new ActionFailureError('runNotFound')
  if (row.workspaceId !== input.expectedWorkspaceId || (await loadWorkspaceContext(undefined, session.user)).workspace.id !== input.expectedWorkspaceId)
    throw new ActionFailureError('workspaceAccessDenied')
  await assertWritable(user.id, row)
  return { runId: row.id, ownerId: user.id, workspaceId: row.workspaceId, issueId: row.issueId, sessionId: session.session.id, reader: session.user }
}

export async function executePauseThreadGoal(assertWritable: AssertWritableFn, input: GoalActionTarget) {
  return runAction(async () => {
    const target = await requireHumanGoalTarget(assertWritable, input)
    const { requestThreadGoalPause } = await import('@/lib/thread-goal-pause')
    await requestThreadGoalPause(target.reader, target.workspaceId, target.issueId, target.runId, input.goalId)
    return { requested: true as const }
  })
}

export async function executeResumeThreadGoal(assertWritable: AssertWritableFn, input: GoalActionTarget & { requestId: string }) {
  return runAction(async () => {
    const target = await requireHumanGoalTarget(assertWritable, input)
    const { readThreadGoal } = await import('@/lib/thread-goal-view')
    const goal = await readThreadGoal(pool, target.ownerId, target.workspaceId, [target.runId])
    if (!goal || goal.id !== input.goalId || goal.status !== 'paused') throw new ActionFailureError('threadDeliveryUnavailable')
    return sendThreadMessage(target.ownerId, target.runId, goal.objective, { source: 'human', sessionId: target.sessionId },
      input.requestId, undefined, undefined, undefined, undefined, undefined,
      { id: goal.id, objective: goal.objective, tokenBudget: goal.tokenBudget, resume: true })
  })
}

export async function executeClearThreadGoal(assertWritable: AssertWritableFn, input: GoalActionTarget) {
  return runAction(async () => {
    const target = await requireHumanGoalTarget(assertWritable, input)
    const { clearThreadGoal } = await import('@/lib/thread-goal-clear')
    return clearThreadGoal(target.reader, target.workspaceId, target.issueId, target.runId, input.goalId)
  })
}

export async function executeCreateThreadReplyVersion(
  assertWritable: AssertWritableFn,
  input: { issueId: string | null; runId: string; change: import('@/lib/thread-reply-versions').ReplyVersionInput },
) {
  return runAction(async () => {
    const { row, user } = await readableThread(input.issueId, input.runId, threadColumns)
    const requestHeaders = await headers()
    if (!desktopHumanSessionId() && (requestHeaders.has('authorization') || !requestHeaders.get('cookie'))) throw new ActionFailureError('authRequired')
    const session = await auth.api.getSession({ headers: requestHeaders, query: { disableCookieCache: true } })
    if (!session?.session?.id || session.user.id !== user.id || row.userId !== user.id) throw new ActionFailureError('runNotFound')
    await assertWritable(user.id, row)
    return (await import('@/lib/thread-reply-versions')).createReplyVersion(pool, user.id, row.id, input.change)
  })
}

export async function executeChangeQueuedThreadReply(input: { issueId: string | null; runId: string; messageId: string; action: 'cancel' | 'sendNow' | 'edit'; text?: string }) {
  return runAction(async () => {
    if (!z.uuid().safeParse(input.messageId).success || !['cancel', 'sendNow', 'edit'].includes(input.action)
      || (input.action === 'edit' && !z.string().min(1).max(10_000).safeParse(input.text).success)) throw new ActionFailureError('validationGeneric')
    const { row, user } = await readableThread(input.issueId, input.runId, threadColumns)
    const requestHeaders = await headers()
    if (!desktopHumanSessionId() && (requestHeaders.has('authorization') || !requestHeaders.get('cookie'))) throw new ActionFailureError('authRequired')
    const session = await auth.api.getSession({ headers: requestHeaders, query: { disableCookieCache: true } })
    if (!session?.session?.id || session.user.id !== user.id || row.userId !== user.id) throw new ActionFailureError('runNotFound')
    const { cancelQueuedThreadReply, deliverQueuedThreadReply, editQueuedThreadReply } = await import('@/lib/thread-delivery-queue')
    if (input.action === 'cancel') return { status: await cancelQueuedThreadReply(pool, user.id, row.id, input.messageId) }
    if (input.action === 'edit') {
      const text = typeof input.text === 'string' ? input.text : ''
      if (!text.trim() || text.length > 10000) return { status: 'invalid' as const }
      return { status: await editQueuedThreadReply(pool, user.id, row.id, input.messageId, text) }
    }
    return { status: await deliverQueuedThreadReply(pool, user.id, row.id, input.messageId) ? 'sent' as const : 'tooLate' as const }
  })
}
