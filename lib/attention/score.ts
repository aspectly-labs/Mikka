import 'server-only'
import { runComposioAction } from '@/lib/composio'
import { fullSource } from './source'
import { decide } from '@/lib/coordinator/decide'
import { decisionInput } from '@/lib/coordinator/decision'
import { observeDecisionFailure } from '@/lib/coordinator/decision-failure'
import type { ExternalNotification } from '@/lib/suggestions/notification'
import { judgeAttention, type AttentionJudge, type AttentionScore, type MatterContext } from './judgment'

/** An unclear answer is judged again at most this many times, each with more of the source than before. */
export const UNCLEAR_REJUDGMENTS = 2
export type Score = AttentionScore

/** The Decisions API call for one notification, billed to the person's execution workspace. */
const decisionsJudge = (beforeRequest?: () => Promise<void>): AttentionJudge => async (notification, state, questions) => {
  const { hostedBillingScope } = await import('@/lib/abuse/context')
  const { executionWorkspace } = await import('@/lib/execution-settings')
  const answers = await hostedBillingScope.run({ workspaceId: await executionWorkspace(notification.userId, null), ownerId: notification.userId }, async () => {
    if (beforeRequest) await beforeRequest()
    return decide('attention', decisionInput(state), questions)
  })
  // A valid Decisions envelope may omit or refuse the required attention level.
  if (answers && !answers.has('level')) observeDecisionFailure('attention', 'invalid_response')
  return answers
}

/**
 * Rates one notification with the Decisions API and nothing else: no rule
 * runs before it and none stands in for it. Null when the API gives no usable
 * answer; the caller stores nothing, so a later delivery or the hourly
 * backfill judges it again. Never throws.
 */
export async function scoreNotification(notification: ExternalNotification, matters: readonly MatterContext[], same: MatterContext | null, now = new Date()): Promise<Score | null> {
  'use step'
  return scoreWithAdmission(notification, matters, same, now)
}

/** Scheduled ingestion can fence each outgoing decision and supplemental source read.
 * Keep the ordinary workflow step's arguments serializable; the local guard is never a step argument. */
export function scoreWithAdmission(notification: ExternalNotification, matters: readonly MatterContext[], same: MatterContext | null, now: Date, beforeRequest?: () => Promise<void>): Promise<Score | null> {
  return judgeAttention(notification, matters, same, now, decisionsJudge(beforeRequest), current => fullSource(current, async (...args) => {
    if (beforeRequest) await beforeRequest()
    return runComposioAction(...args)
  }), UNCLEAR_REJUDGMENTS)
}
