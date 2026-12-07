/**
 * Canonical Subagent product semantics (ADR 2026-12-06-1325, #4073 B03):
 * - Subagents inherit their parent Thread's Environment (same-environment invariant).
 * - Subagents never block, replace, or advance the parent Thread/Task status; they
 *   execute alongside the main thread and notify the parent thread on completion.
 * - A subagent link is single-owner, single-workspace, set once, and acyclic.
 */

export type SubagentLinkErrorCode =
  | 'runNotFound'
  | 'subagentParentMismatch'
  | 'subagentEnvironmentMismatch'
  | 'subagentParentFixed'
  | 'subagentParentCycle'

type NonBlockingChildRelation = 'side' | 'subagent'

/** Relations whose lifecycle never blocks or advances the parent Task/Thread. */
function isNonBlockingChildRelation(relation: string | null | undefined): relation is NonBlockingChildRelation {
  return relation === 'side' || relation === 'subagent'
}

/** Whether a child run ending should publish a live refresh on its parent thread. */
export function notifiesParentThreadOnEnd(
  relation: string | null | undefined,
  parentRunId: string | null | undefined,
): boolean {
  return Boolean(parentRunId && isNonBlockingChildRelation(relation))
}

/** Whether a run ending may advance its parent Task's status (e.g. to `review`). */
export function advancesParentTaskOnEnd(relation: string | null | undefined): boolean {
  return !isNonBlockingChildRelation(relation)
}

/** Normalize a frozen Environment ID extracted from a run's `agentDefinition`. */
function normalizeRunEnvironmentId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase()
  return trimmed.length > 0 ? trimmed : null
}

/** Extract the frozen Environment ID from a run's `agentDefinition.projectExecution.environment.id`. */
export function extractRunEnvironmentId(agentDefinition: unknown): string | null {
  if (!agentDefinition || typeof agentDefinition !== 'object') return null
  const projectExecution = (agentDefinition as { projectExecution?: unknown }).projectExecution
  if (!projectExecution || typeof projectExecution !== 'object') return null
  const environment = (projectExecution as { environment?: unknown }).environment
  if (!environment || typeof environment !== 'object') return null
  return normalizeRunEnvironmentId((environment as { id?: unknown }).id)
}

interface SubagentLinkFacts {
  parentRunId: string
  childRunId: string
  parentWorkspaceId: string | null
  childWorkspaceId: string | null
  parentEnvironmentId: string | null
  childEnvironmentId: string | null
  childParentRunId: string | null
  parentReplacedBy: string | null
  cycle: boolean
}

type SubagentLinkVerdict =
  | { ok: true }
  | { ok: false; code: SubagentLinkErrorCode }

/**
 * Pure contract guard for linking a child run as a subagent of a parent run.
 * Enforces:
 * 1. Distinct runs in the same non-null Workspace.
 * 2. Non-blocking main thread (a subagent cannot be the run that replaced its parent).
 * 3. Same-Environment inheritance (parent and child share the exact same Environment ID, or both null).
 * 4. Immutable single parent (re-linking to the same parent is idempotent; changing parent is rejected).
 * 5. Acyclicity.
 */
export function validateSubagentLink(facts: SubagentLinkFacts): SubagentLinkVerdict {
  if (
    facts.childRunId === facts.parentRunId ||
    !facts.childWorkspaceId ||
    facts.childWorkspaceId !== facts.parentWorkspaceId ||
    facts.parentReplacedBy === facts.childRunId
  ) {
    return { ok: false, code: 'subagentParentMismatch' }
  }
  if (normalizeRunEnvironmentId(facts.childEnvironmentId) !== normalizeRunEnvironmentId(facts.parentEnvironmentId)) {
    return { ok: false, code: 'subagentEnvironmentMismatch' }
  }
  if (facts.childParentRunId && facts.childParentRunId !== facts.parentRunId) {
    return { ok: false, code: 'subagentParentFixed' }
  }
  if (facts.cycle) {
    return { ok: false, code: 'subagentParentCycle' }
  }
  return { ok: true }
}
