import type { GroupMessage, RoutingCorrection, RoutingMember } from './group-routing'
import type { DecisionExecution } from './decide'
import type { GroupDecisionFailure, GroupDecisionStep } from './group-decision-chain'

export class GroupJudgmentPendingError extends Error {
  constructor(readonly decisions: GroupDecisionStep[] = [], readonly decisionFailure?: GroupDecisionFailure) { super('group_judgment_pending') }
}

export type CorrectionJudgment =
  | { kind: 'correction'; rightId: string | null; execution?: DecisionExecution }
  | { kind: 'not_correction' }
  | { kind: 'uncertain' }

/** Validate model output against the actual members; invalid output is never a fact. */
export function checkedCorrection(
  judgment: CorrectionJudgment, previous: { message: string; responderId: string }, members: readonly RoutingMember[],
): RoutingCorrection | null | 'uncertain' {
  if (judgment.kind === 'uncertain') return 'uncertain'
  if (judgment.kind === 'not_correction') return null
  if (!members.some(member => member.id === previous.responderId)) return 'uncertain'
  if (judgment.rightId && (judgment.rightId === previous.responderId || !members.some(member => member.id === judgment.rightId))) return 'uncertain'
  return { message: previous.message, wrongId: previous.responderId, ...(judgment.rightId ? { rightId: judgment.rightId } : {}) }
}

export type CorrectionInput = { previous: { message: string; responderId: string }; current: GroupMessage; members: readonly RoutingMember[] }
