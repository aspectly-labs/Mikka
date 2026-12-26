/**
 * Pure domain contract for in-place Thread context compaction and summary
 * checkpoints (ADR 2026-12-06-1325, #4073).
 *
 * Invariants:
 * - Compaction operates strictly in-place on the existing Thread: `threadId`
 *   and `environmentId` (including `null`) remain immutable, no new Thread is
 *   created (`createsNewThread: false`), and internal execution IDs are never
 *   exposed (`exposesRunId: false`).
 * - Standing instruction layers (`workspace`, `environment`, `bot`, `thread`)
 *   are preserved verbatim and never compacted away.
 * - Compaction is scoped exclusively to `thread_context`: it never deletes
 *   Artifacts and never mutates cross-thread `memory` or persistent `drive`.
 */

export const PRESERVED_INSTRUCTION_LAYERS = ['workspace', 'environment', 'bot', 'thread'] as const
export type PreservedInstructionLayer = (typeof PRESERVED_INSTRUCTION_LAYERS)[number]

export const DEFAULT_COMPACTION_TRIGGER_RATIO = 0.8
export const DEFAULT_PRESERVE_RECENT_TURNS = 4

export interface CompactableThreadTurn {
  readonly turnId: string
  readonly role: 'user' | 'assistant' | 'tool_summary'
  readonly tokenCount: number
  readonly pinned?: boolean
}

export interface CompactableThreadSnapshot {
  readonly id: string
  readonly workspaceId: string
  readonly environmentId: string | null
  readonly lifecycleState: 'active' | 'archived' | 'deleted'
  readonly activeInstructionLayers: readonly PreservedInstructionLayer[]
  readonly previousCheckpointVersion: number
}

export interface ThreadCompactionRequest {
  readonly workspaceId: string
  readonly thread: CompactableThreadSnapshot
  readonly turns: readonly CompactableThreadTurn[]
  readonly contextBudgetTokens: number
  readonly triggerThresholdRatio?: number
  readonly preserveRecentTurns?: number
  readonly force?: boolean
  /** Optional environment assertion: if supplied, must match `thread.environmentId`. */
  readonly requestedEnvironmentId?: string | null
  /** Must never be true: compaction operates in-place on the same Thread. */
  readonly createNewThread?: boolean
  /** Must never be true: standing instruction layers are always preserved. */
  readonly dropStandingInstructions?: boolean
  /** Must never be true: user-facing checkpoints never expose internal execution IDs. */
  readonly exposeRunId?: boolean
}

export type ThreadCompactionErrorCode =
  | 'compaction_workspace_required'
  | 'compaction_thread_required'
  | 'compaction_cross_workspace_forbidden'
  | 'compaction_thread_archived'
  | 'compaction_thread_deleted'
  | 'compaction_environment_mismatch'
  | 'compaction_new_thread_forbidden'
  | 'compaction_instruction_drop_forbidden'
  | 'compaction_run_id_exposure_forbidden'
  | 'compaction_budget_invalid'
  | 'compaction_threshold_invalid'
  | 'compaction_duplicate_turn_id'
  | 'compaction_negative_token_count'

export interface ThreadCompactionCheckpoint {
  readonly checkpointVersion: number
  readonly threadId: string
  readonly workspaceId: string
  readonly environmentId: string | null
  readonly compactedTurnIds: readonly string[]
  readonly retainedTurnIds: readonly string[]
  readonly compactedTokenCount: number
  readonly retainedTokenCount: number
  readonly preservedInstructionLayers: readonly PreservedInstructionLayer[]
  readonly preservesThreadIdentity: true
  readonly createsNewThread: false
  readonly exposesRunId: false
  readonly preservesArtifacts: true
  readonly mutatesMemoryOrDrive: false
}

export type ThreadCompactionDecision =
  | {
      readonly ok: true
      readonly shouldCompact: false
      readonly reason: 'below_threshold' | 'nothing_to_compact'
      readonly threadId: string
      readonly environmentId: string | null
      readonly totalTokens: number
      readonly thresholdTokens: number
      readonly checkpoint: null
    }
  | {
      readonly ok: true
      readonly shouldCompact: true
      readonly reason: 'threshold_reached' | 'forced'
      readonly threadId: string
      readonly environmentId: string | null
      readonly totalTokens: number
      readonly thresholdTokens: number
      readonly checkpoint: ThreadCompactionCheckpoint
    }
  | {
      readonly ok: false
      readonly code: ThreadCompactionErrorCode
    }

function isNonEmptyId(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function canonicalInstructionLayers(
  layers: readonly PreservedInstructionLayer[],
): readonly PreservedInstructionLayer[] {
  const present = new Set(layers)
  return Object.freeze(PRESERVED_INSTRUCTION_LAYERS.filter(layer => present.has(layer)))
}

export function planThreadContextCompaction(input: ThreadCompactionRequest): ThreadCompactionDecision {
  if (!isNonEmptyId(input.workspaceId)) return { ok: false, code: 'compaction_workspace_required' }
  if (!isNonEmptyId(input.thread?.id)) return { ok: false, code: 'compaction_thread_required' }
  if (input.thread.workspaceId !== input.workspaceId) return { ok: false, code: 'compaction_cross_workspace_forbidden' }
  if (input.thread.lifecycleState === 'deleted') return { ok: false, code: 'compaction_thread_deleted' }
  if (input.thread.lifecycleState === 'archived') return { ok: false, code: 'compaction_thread_archived' }
  if (input.requestedEnvironmentId !== undefined && input.requestedEnvironmentId !== input.thread.environmentId) {
    return { ok: false, code: 'compaction_environment_mismatch' }
  }
  if (input.createNewThread) return { ok: false, code: 'compaction_new_thread_forbidden' }
  if (input.dropStandingInstructions) return { ok: false, code: 'compaction_instruction_drop_forbidden' }
  if (input.exposeRunId) return { ok: false, code: 'compaction_run_id_exposure_forbidden' }

  if (!Number.isInteger(input.contextBudgetTokens) || input.contextBudgetTokens <= 0) {
    return { ok: false, code: 'compaction_budget_invalid' }
  }

  const ratio = input.triggerThresholdRatio ?? DEFAULT_COMPACTION_TRIGGER_RATIO
  if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 1) {
    return { ok: false, code: 'compaction_threshold_invalid' }
  }

  const seenTurnIds = new Set<string>()
  let totalTokens = 0
  for (const turn of input.turns) {
    if (!isNonEmptyId(turn.turnId) || seenTurnIds.has(turn.turnId)) {
      return { ok: false, code: 'compaction_duplicate_turn_id' }
    }
    if (!Number.isInteger(turn.tokenCount) || turn.tokenCount < 0) {
      return { ok: false, code: 'compaction_negative_token_count' }
    }
    seenTurnIds.add(turn.turnId)
    totalTokens += turn.tokenCount
  }

  const thresholdTokens = Math.floor(input.contextBudgetTokens * ratio)
  const triggered = Boolean(input.force) || totalTokens >= thresholdTokens
  if (!triggered) {
    return {
      ok: true,
      shouldCompact: false,
      reason: 'below_threshold',
      threadId: input.thread.id,
      environmentId: input.thread.environmentId,
      totalTokens,
      thresholdTokens,
      checkpoint: null,
    }
  }

  const preserveRecent = Math.max(1, Math.floor(input.preserveRecentTurns ?? DEFAULT_PRESERVE_RECENT_TURNS))
  const recentCutoffIndex = Math.max(0, input.turns.length - preserveRecent)

  const compactedTurnIds: string[] = []
  const retainedTurnIds: string[] = []
  let compactedTokenCount = 0
  let retainedTokenCount = 0

  for (let index = 0; index < input.turns.length; index++) {
    const turn = input.turns[index]!
    const keep = index >= recentCutoffIndex || Boolean(turn.pinned)
    if (keep) {
      retainedTurnIds.push(turn.turnId)
      retainedTokenCount += turn.tokenCount
    } else {
      compactedTurnIds.push(turn.turnId)
      compactedTokenCount += turn.tokenCount
    }
  }

  if (compactedTurnIds.length === 0) {
    return {
      ok: true,
      shouldCompact: false,
      reason: 'nothing_to_compact',
      threadId: input.thread.id,
      environmentId: input.thread.environmentId,
      totalTokens,
      thresholdTokens,
      checkpoint: null,
    }
  }

  return {
    ok: true,
    shouldCompact: true,
    reason: input.force ? 'forced' : 'threshold_reached',
    threadId: input.thread.id,
    environmentId: input.thread.environmentId,
    totalTokens,
    thresholdTokens,
    checkpoint: Object.freeze({
      checkpointVersion: Math.max(0, input.thread.previousCheckpointVersion) + 1,
      threadId: input.thread.id,
      workspaceId: input.workspaceId,
      environmentId: input.thread.environmentId,
      compactedTurnIds: Object.freeze(compactedTurnIds),
      retainedTurnIds: Object.freeze(retainedTurnIds),
      compactedTokenCount,
      retainedTokenCount,
      preservedInstructionLayers: canonicalInstructionLayers(input.thread.activeInstructionLayers),
      preservesThreadIdentity: true,
      createsNewThread: false,
      exposesRunId: false,
      preservesArtifacts: true,
      mutatesMemoryOrDrive: false,
    }),
  }
}
