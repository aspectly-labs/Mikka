import { z } from 'zod'
import { ActionFailureError, runAction } from '@/lib/action-error'
import { pool } from '@/lib/db'
import { sendThreadMessage } from '@/lib/thread-continue'
import { threadModelChoice } from '@/lib/thread-model-choice'
import { loadWorkspaceContext } from '@/lib/workspace-access'
import {
  readableThread, requireThreadHumanSession, threadColumns,
  type GoalActionTarget, type ThreadMessageInput, type ThreadMessageResult, type getWorkspaceReader,
} from './agents-auth'

type AssertWritableFn = (
  userId: string,
  row: { id: string; issueId: string | null; kind?: string | null; threadRelation?: string | null },
) => Promise<import('@/lib/threads/read').RunChain>

function validateThreadSendInput(input: ThreadMessageInput) {
  const text = z.string().trim().min(1).max(10_000).safeParse(input.text)
  if (!text.success) throw new ActionFailureError('messageRequired')
  if (input.expectedLatestRunId !== undefined && (!z.uuid().safeParse(input.expectedLatestRunId).success ||
    !input.requestId || (input.delivery && input.delivery !== 'queue') || input.goal)) throw new ActionFailureError('validationGeneric')
  if (input.delivery !== undefined && (!['queue', 'steer'].includes(input.delivery) || !input.requestId)) throw new ActionFailureError('validationGeneric')
  if (input.requestId !== undefined && !z.uuid().safeParse(input.requestId).success) throw new ActionFailureError('validationGeneric')
  if (input.modelChoice !== undefined && (!input.requestId || !threadModelChoice.safeParse(input.modelChoice).success)) throw new ActionFailureError('validationGeneric')
  if (input.expectedCodexPlan !== undefined && (typeof input.expectedCodexPlan !== 'boolean')) throw new ActionFailureError('validationGeneric')
  return text.data
}

export async function executeThreadReply(
  deps: {
    assertWritable: AssertWritableFn
    sessionId: string
    reader: Awaited<ReturnType<typeof getWorkspaceReader>>
    refuseUnavailableReferences: (userId: string, runId: string, text: string) => Promise<void>
  },
  input: ThreadMessageInput,
): Promise<ThreadMessageResult> {
  const textData = validateThreadSendInput(input)
  if (input.expectedOwnerId && deps.reader.id !== input.expectedOwnerId) throw new ActionFailureError('authRequired')
  const { row, user } = await readableThread(null, input.runId, threadColumns, deps.reader)
  if (input.expectedWorkspaceId && row.workspaceId !== input.expectedWorkspaceId) throw new ActionFailureError('workspaceAccessDenied')
  await deps.assertWritable(user.id, row)
  if (input.goal !== undefined) {
    const { codexGoalRequestSchema } = await import('@mikka/protocol/run')
    if (!input.requestId || !input.expectedOwnerId || !input.expectedWorkspaceId ||
      input.delivery || input.modelChoice || input.expectedCodexPlan !== undefined || input.sendAsText)
      throw new ActionFailureError('validationGeneric')
    const goal = codexGoalRequestSchema.safeParse(input.goal)
    if (!goal.success) throw new ActionFailureError('validationGeneric')
    return sendThreadMessage(user.id, row.id, textData, { source: 'human', sessionId: deps.sessionId },
      input.requestId, undefined, undefined, undefined, undefined, undefined,
      { id: input.requestId.toLowerCase(), objective: textData, tokenBudget: goal.data.tokenBudget })
  }
  const { prepareThreadSlashMessage } = await import('@/lib/thread-commands')
  const prepared = await prepareThreadSlashMessage(pool, user.id, row.id, textData, {
    sendAsText: input.sendAsText,
  })
  if (prepared.kind === 'blocked') return { runId: prepared.runId, continued: false, blocked: prepared.blocked }
  await deps.refuseUnavailableReferences(user.id, row.id, textData)
  return sendThreadMessage(user.id, row.id, textData, {
    source: 'human', sessionId: deps.sessionId, expectedLatestRunId: input.expectedLatestRunId,
  }, input.requestId, input.delivery, input.modelChoice, prepared.control, input.expectedCodexPlan)
}

export async function executeBtwThreadMessage(
  assertWritable: AssertWritableFn,
  input: { issueId: string | null; runId: string; text: string; fromMessageId?: string | null },
) {
  const text = z.string().trim().min(1).max(10_000).safeParse(input.text)
  if (!text.success) throw new ActionFailureError('messageRequired')
  if (input.fromMessageId !== undefined && input.fromMessageId !== null && !z.uuid().safeParse(input.fromMessageId).success) {
    throw new ActionFailureError('validationGeneric')
  }
  const { row, user } = await readableThread(input.issueId, input.runId, threadColumns)
  const { latestRunId } = await assertWritable(user.id, row)
  const { askSideQuestion } = await import('@/lib/thread-lifecycle')
  const { appendThreadSystemEvent } = await import('@/lib/thread-commands')
  const receipt = await askSideQuestion(user, row.id, { messageId: input.fromMessageId, question: text.data })
  if (!receipt) throw new ActionFailureError('threadCannotContinue')
  const sideThreadId = receipt.threadId
  await appendThreadSystemEvent(latestRunId, user.id, { kind: 'side_note', question: text.data, sideThreadId, status: 'pending' })
  return { stored: true, sideThreadId }
}

export async function executeCompactThread(assertWritable: AssertWritableFn, input: { issueId: string | null; runId: string; instructions?: string }) {
  const instructions = input.instructions?.trim().slice(0, 4_000) || undefined
  const { row, user } = await readableThread(input.issueId, input.runId, threadColumns)
  await assertWritable(user.id, row)
  const display = instructions ? `/compact ${instructions}` : '/compact'
  const result = await sendThreadMessage(user.id, row.id, display, 'user', undefined, undefined, undefined, { kind: 'compact', ...(instructions ? { instructions } : {}) })
  return { requested: true, runId: result.runId, continued: result.continued }
}

export async function executeSetThreadCodexPlan(assertWritable: AssertWritableFn, input: { issueId: string | null; runId: string; enabled: boolean }) {
  if (typeof input.enabled !== 'boolean') throw new ActionFailureError('validationGeneric')
  const { row, user } = await readableThread(input.issueId, input.runId, threadColumns)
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
  if (!row.workspaceId || !row.issueId) throw new ActionFailureError('runNotFound')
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

async function ownedReplyThread(input: { issueId: string | null; runId: string }) {
  const { row, user } = await readableThread(input.issueId, input.runId, threadColumns)
  const session = await requireThreadHumanSession(user.id, 'runNotFound')
  return { row, user: session.user }
}

export async function changeQueuedThreadReply(input: { expectedOwnerId: string; expectedWorkspaceId: string; issueId: string | null; runId: string; messageId: string } & (
  | { action: 'cancel' | 'sendNow' | 'edit'; text?: string }
  | { action: 'moveUp' | 'moveDown'; neighborToken: string }
)) {
  return runAction(async () => {
    if (!z.uuid().safeParse(input.messageId).success || !['cancel', 'sendNow', 'edit', 'moveUp', 'moveDown'].includes(input.action)
      || ((input.action === 'moveUp' || input.action === 'moveDown') && !z.uuid().safeParse(input.neighborToken).success)
      || (input.action === 'edit' && !z.string().min(1).max(10_000).safeParse(input.text).success)) throw new ActionFailureError('validationGeneric')
    const { row, user } = await ownedReplyThread(input)
    if (user.id !== input.expectedOwnerId) throw new ActionFailureError('authRequired')
    if (row.workspaceId !== input.expectedWorkspaceId ||
        (await loadWorkspaceContext(undefined, user)).workspace.id !== input.expectedWorkspaceId)
      throw new ActionFailureError('workspaceAccessDenied')
    const { cancelQueuedThreadReply, deliverQueuedThreadReply, editQueuedThreadReply, moveQueuedThreadReply } = await import('@/lib/thread-delivery-queue')
    if (input.action === 'moveUp' || input.action === 'moveDown') {
      return { status: await moveQueuedThreadReply(pool, user.id, row.id, input.messageId, input.action, input.neighborToken) }
    }
    if (input.action === 'cancel') return { status: await cancelQueuedThreadReply(pool, user.id, row.id, input.messageId) }
    if (input.action === 'edit') {
      const text = typeof input.text === 'string' ? input.text : ''
      if (!text.trim() || text.length > 10000) return { status: 'invalid' as const }
      return { status: await editQueuedThreadReply(pool, user.id, row.id, input.messageId, text) }
    }
    return { status: await deliverQueuedThreadReply(pool, user.id, row.id, input.messageId) ? 'sent' as const : 'tooLate' as const }
  })
}
