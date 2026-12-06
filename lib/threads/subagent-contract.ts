import { z } from 'zod'
import { type UserWorkStatus } from '../user-work-status'

/**
 * Canonical Thread & Subagent relationship taxonomy (Mikka #4073 / #4066 / #2300).
 *
 * Separates the five execution relationships so product surfaces, dispatch guards,
 * and runtime adapters share one source of truth:
 * - `subagent`: Agent-delegated local subtask nested inside a parent Thread; keeps
 *   the parent Thread running and never produces a top-level standalone Thread.
 * - `crew`: Multi-agent peer collaboration; keeps existing Threads running and owns
 *   its own standalone Thread.
 * - `fork`: Non-destructive branch from an existing Thread; keeps the parent Thread
 *   running and produces a standalone Thread.
 * - `side_chat`: Parallel side Thread alongside a primary Thread; keeps the primary
 *   Thread running and produces a standalone Thread.
 * - `replace`: Explicit replacement of an existing Task Thread; stops the previous
 *   Thread and requires explicit replacement intent.
 */
export const THREAD_RELATION_KINDS = [
  'subagent',
  'crew',
  'fork',
  'side_chat',
  'replace',
] as const

export type ThreadRelationKind = (typeof THREAD_RELATION_KINDS)[number]
export const threadRelationKindSchema = z.enum(THREAD_RELATION_KINDS)

export const THREAD_OWNERSHIP_SCOPES = [
  'parent_thread_nested',
  'standalone_thread',
] as const

export type ThreadOwnershipScope = (typeof THREAD_OWNERSHIP_SCOPES)[number]

export interface ThreadRelationPolicy {
  readonly kind: ThreadRelationKind
  readonly keepsParentRunning: boolean
  readonly stopsParentThread: boolean
  readonly createsTopLevelThread: boolean
  readonly requiresParentThread: boolean
  readonly subjectToTaskSingleThreadGuard: boolean
  readonly requiresExplicitReplaceIntent: boolean
  readonly inheritsParentEnvironment: boolean
  readonly ownershipScope: ThreadOwnershipScope
}

export const THREAD_RELATION_POLICIES: Readonly<Record<ThreadRelationKind, ThreadRelationPolicy>> = Object.freeze({
  subagent: Object.freeze({
    kind: 'subagent',
    keepsParentRunning: true,
    stopsParentThread: false,
    createsTopLevelThread: false,
    requiresParentThread: true,
    subjectToTaskSingleThreadGuard: false,
    requiresExplicitReplaceIntent: false,
    inheritsParentEnvironment: true,
    ownershipScope: 'parent_thread_nested',
  }),
  crew: Object.freeze({
    kind: 'crew',
    keepsParentRunning: true,
    stopsParentThread: false,
    createsTopLevelThread: true,
    requiresParentThread: false,
    subjectToTaskSingleThreadGuard: false,
    requiresExplicitReplaceIntent: false,
    inheritsParentEnvironment: false,
    ownershipScope: 'standalone_thread',
  }),
  fork: Object.freeze({
    kind: 'fork',
    keepsParentRunning: true,
    stopsParentThread: false,
    createsTopLevelThread: true,
    requiresParentThread: true,
    subjectToTaskSingleThreadGuard: false,
    requiresExplicitReplaceIntent: false,
    inheritsParentEnvironment: true,
    ownershipScope: 'standalone_thread',
  }),
  side_chat: Object.freeze({
    kind: 'side_chat',
    keepsParentRunning: true,
    stopsParentThread: false,
    createsTopLevelThread: true,
    requiresParentThread: true,
    subjectToTaskSingleThreadGuard: false,
    requiresExplicitReplaceIntent: false,
    inheritsParentEnvironment: true,
    ownershipScope: 'standalone_thread',
  }),
  replace: Object.freeze({
    kind: 'replace',
    keepsParentRunning: false,
    stopsParentThread: true,
    createsTopLevelThread: true,
    requiresParentThread: true,
    subjectToTaskSingleThreadGuard: true,
    requiresExplicitReplaceIntent: true,
    inheritsParentEnvironment: false,
    ownershipScope: 'standalone_thread',
  }),
})

/**
 * Execution backends that may host a Subagent while projecting into one unified
 * product contract under its parent Thread.
 */
export const SUBAGENT_RUNTIME_KINDS = [
  'claude_code',
  'codex',
  'cloud_browser',
  'eve_worker',
  'local_daemon',
] as const

export type SubagentRuntimeKind = (typeof SUBAGENT_RUNTIME_KINDS)[number]
export const subagentRuntimeKindSchema = z.enum(SUBAGENT_RUNTIME_KINDS)

export const SUBAGENT_LIFECYCLE_STATES = [
  'queued',
  'running',
  'needs_you',
  'done',
  'failed',
  'stopped',
] as const

export type SubagentLifecycleState = (typeof SUBAGENT_LIFECYCLE_STATES)[number]
export const subagentLifecycleStateSchema = z.enum(SUBAGENT_LIFECYCLE_STATES)

export const SUBAGENT_DELEGATORS = ['agent', 'system'] as const
export type SubagentDelegator = (typeof SUBAGENT_DELEGATORS)[number]
export const subagentDelegatorSchema = z.enum(SUBAGENT_DELEGATORS)

export const DEFAULT_MAX_SUBAGENT_NESTING_DEPTH = 3

const nonEmptyIdSchema = z.string().trim().min(1).max(200)

export const threadRelationActionInputSchema = z.object({
  kind: threadRelationKindSchema,
  parentThreadId: nonEmptyIdSchema.nullable().optional(),
  childId: nonEmptyIdSchema.optional(),
  workspaceId: nonEmptyIdSchema,
  environmentId: nonEmptyIdSchema,
  parentEnvironmentId: nonEmptyIdSchema.nullable().optional(),
  createsTopLevelThread: z.boolean().optional(),
  stopsParentThread: z.boolean().optional(),
  explicitReplaceIntent: z.boolean().optional(),
}).strict()

export type ThreadRelationActionInput = z.infer<typeof threadRelationActionInputSchema>

export const subagentSpawnInputSchema = z.object({
  subagentId: nonEmptyIdSchema,
  parentThreadId: nonEmptyIdSchema,
  parentRunId: nonEmptyIdSchema.nullable().optional(),
  workspaceId: nonEmptyIdSchema,
  environmentId: nonEmptyIdSchema,
  parentEnvironmentId: nonEmptyIdSchema,
  runtimeKind: subagentRuntimeKindSchema,
  taskSummary: z.string().trim().min(1).max(2000),
  delegatedBy: subagentDelegatorSchema.default('agent'),
  createsTopLevelThread: z.boolean().optional(),
  stopsParentThread: z.boolean().optional(),
  ancestorSubagentIds: z.array(nonEmptyIdSchema).optional(),
  maxNestingDepth: z.number().int().min(1).max(16).optional(),
}).strict()

export type SubagentSpawnInput = z.input<typeof subagentSpawnInputSchema>

export type ThreadRelationViolationCode =
  | 'invalid_input'
  | 'parent_thread_required'
  | 'self_parent_forbidden'
  | 'subagent_top_level_thread_forbidden'
  | 'parent_stop_forbidden'
  | 'replace_intent_required'
  | 'replace_must_stop_parent'
  | 'environment_mismatch'
  | 'subagent_cycle_detected'
  | 'subagent_nesting_depth_exceeded'

export type ThreadRelationValidationResult =
  | {
      readonly ok: true
      readonly policy: ThreadRelationPolicy
      readonly normalized: {
        readonly kind: ThreadRelationKind
        readonly parentThreadId: string | null
        readonly workspaceId: string
        readonly environmentId: string
        readonly createsTopLevelThread: boolean
        readonly stopsParentThread: boolean
        readonly keepsParentRunning: boolean
        readonly ownershipScope: ThreadOwnershipScope
      }
    }
  | {
      readonly ok: false
      readonly code: ThreadRelationViolationCode
      readonly reason: string
    }

export interface SubagentOwnershipDescriptor {
  readonly kind: 'subagent'
  readonly subagentId: string
  readonly parentThreadId: string
  readonly parentRunId: string | null
  readonly workspaceId: string
  readonly environmentId: string
  readonly runtimeKind: SubagentRuntimeKind
  readonly delegatedBy: SubagentDelegator
  readonly taskSummary: string
  readonly nestingDepth: number
  readonly createsTopLevelThread: false
  readonly keepsParentRunning: true
  readonly stopsParentThread: false
  readonly ownershipScope: 'parent_thread_nested'
}

export type SubagentSpawnValidationResult =
  | { readonly ok: true; readonly descriptor: SubagentOwnershipDescriptor }
  | { readonly ok: false; readonly code: ThreadRelationViolationCode; readonly reason: string }

/** Look up the canonical policy for a Thread relationship kind. */
export function getThreadRelationPolicy(kind: ThreadRelationKind): ThreadRelationPolicy {
  return THREAD_RELATION_POLICIES[kind]
}

/**
 * Only ordinary Task single-thread dispatch and explicit `replace` are constrained
 * by the one-active-thread-per-task guard. `subagent`, `crew`, `fork`, and `side_chat`
 * always preserve existing work and bypass the ordinary Task duplicate-dispatch lock.
 */
export function bypassesTaskSingleThreadGuard(kind: ThreadRelationKind): boolean {
  return !THREAD_RELATION_POLICIES[kind].subjectToTaskSingleThreadGuard
}

/**
 * Validate a requested Thread relationship action against the canonical 5-relation
 * contract. Fails closed on missing parent linkage, forbidden parent stops,
 * unapproved replacements, cross-Environment inheritance drift, or top-level Subagent leaks.
 */
export function validateThreadRelationAction(raw: unknown): ThreadRelationValidationResult {
  const parsed = threadRelationActionInputSchema.safeParse(raw)
  if (!parsed.success) {
    return { ok: false, code: 'invalid_input', reason: 'Thread relation input failed schema validation.' }
  }

  const input = parsed.data
  const policy = THREAD_RELATION_POLICIES[input.kind]
  const parentThreadId = input.parentThreadId ?? null

  if (policy.requiresParentThread && !parentThreadId) {
    return {
      ok: false,
      code: 'parent_thread_required',
      reason: `Relation "${input.kind}" requires a non-empty parentThreadId.`,
    }
  }

  if (parentThreadId && input.childId && parentThreadId === input.childId) {
    return {
      ok: false,
      code: 'self_parent_forbidden',
      reason: 'A Thread or Subagent cannot reference itself as parentThreadId.',
    }
  }

  if (input.kind === 'subagent' && input.createsTopLevelThread === true) {
    return {
      ok: false,
      code: 'subagent_top_level_thread_forbidden',
      reason: 'Subagents are nested under their parent Thread and must not create a top-level standalone Thread.',
    }
  }

  if (policy.keepsParentRunning && input.stopsParentThread === true) {
    return {
      ok: false,
      code: 'parent_stop_forbidden',
      reason: `Relation "${input.kind}" must keep the parent Thread running and cannot stop or replace it.`,
    }
  }

  if (policy.requiresExplicitReplaceIntent && input.explicitReplaceIntent !== true) {
    return {
      ok: false,
      code: 'replace_intent_required',
      reason: 'Relation "replace" requires explicitReplaceIntent=true.',
    }
  }

  if (policy.stopsParentThread && input.stopsParentThread === false) {
    return {
      ok: false,
      code: 'replace_must_stop_parent',
      reason: 'Relation "replace" must stop and supersede the replaced parent Thread.',
    }
  }

  if (policy.inheritsParentEnvironment && input.parentEnvironmentId && input.environmentId !== input.parentEnvironmentId) {
    return {
      ok: false,
      code: 'environment_mismatch',
      reason: `Relation "${input.kind}" must inherit the parent Thread's immutable Environment.`,
    }
  }

  return {
    ok: true,
    policy,
    normalized: {
      kind: input.kind,
      parentThreadId,
      workspaceId: input.workspaceId,
      environmentId: input.environmentId,
      createsTopLevelThread: policy.createsTopLevelThread,
      stopsParentThread: policy.stopsParentThread,
      keepsParentRunning: policy.keepsParentRunning,
      ownershipScope: policy.ownershipScope,
    },
  }
}

/**
 * Validate a Subagent spawn request and project it into a canonical parent-owned
 * Subagent descriptor across all execution backends (`claude_code`, `codex`,
 * `cloud_browser`, `eve_worker`, `local_daemon`).
 */
export function validateSubagentSpawn(raw: unknown): SubagentSpawnValidationResult {
  const parsed = subagentSpawnInputSchema.safeParse(raw)
  if (!parsed.success) {
    return { ok: false, code: 'invalid_input', reason: 'Subagent spawn input failed schema validation.' }
  }

  const input = parsed.data
  const relationCheck = validateThreadRelationAction({
    kind: 'subagent',
    parentThreadId: input.parentThreadId,
    childId: input.subagentId,
    workspaceId: input.workspaceId,
    environmentId: input.environmentId,
    parentEnvironmentId: input.parentEnvironmentId,
    createsTopLevelThread: input.createsTopLevelThread,
    stopsParentThread: input.stopsParentThread,
  })
  if (!relationCheck.ok) {
    return relationCheck
  }

  const ancestors = input.ancestorSubagentIds ?? []
  const uniqueAncestors = new Set(ancestors)
  if (
    uniqueAncestors.size !== ancestors.length
    || uniqueAncestors.has(input.subagentId)
    || uniqueAncestors.has(input.parentThreadId)
  ) {
    return {
      ok: false,
      code: 'subagent_cycle_detected',
      reason: 'Subagent delegation chain contains a cycle or duplicate ancestor.',
    }
  }

  const nestingDepth = ancestors.length + 1
  const maxDepth = input.maxNestingDepth ?? DEFAULT_MAX_SUBAGENT_NESTING_DEPTH
  if (nestingDepth > maxDepth) {
    return {
      ok: false,
      code: 'subagent_nesting_depth_exceeded',
      reason: `Subagent nesting depth ${nestingDepth} exceeds maximum allowed depth ${maxDepth}.`,
    }
  }

  return {
    ok: true,
    descriptor: {
      kind: 'subagent',
      subagentId: input.subagentId,
      parentThreadId: input.parentThreadId,
      parentRunId: input.parentRunId ?? null,
      workspaceId: input.workspaceId,
      environmentId: input.environmentId,
      runtimeKind: input.runtimeKind,
      delegatedBy: input.delegatedBy,
      taskSummary: input.taskSummary,
      nestingDepth,
      createsTopLevelThread: false,
      keepsParentRunning: true,
      stopsParentThread: false,
      ownershipScope: 'parent_thread_nested',
    },
  }
}

const RUNTIME_STATE_ALIASES: Readonly<Record<string, SubagentLifecycleState>> = Object.freeze({
  queued: 'queued',
  pending: 'queued',
  scheduled: 'queued',
  waiting: 'queued',
  running: 'running',
  in_progress: 'running',
  active: 'running',
  working: 'running',
  preparing: 'running',
  finishing: 'running',
  needs_you: 'needs_you',
  waiting_input: 'needs_you',
  needs_input: 'needs_you',
  awaiting_human: 'needs_you',
  paused_for_human: 'needs_you',
  done: 'done',
  completed: 'done',
  succeeded: 'done',
  finished: 'done',
  failed: 'failed',
  error: 'failed',
  timed_out: 'failed',
  stopped: 'stopped',
  cancelled: 'stopped',
  canceled: 'stopped',
  aborted: 'stopped',
})

/**
 * Normalize backend-specific subagent status strings into the canonical
 * `SubagentLifecycleState`, or return `null` when unknown (fail-closed).
 */
export function normalizeSubagentState(raw: string | null | undefined): SubagentLifecycleState | null {
  if (typeof raw !== 'string') return null
  const key = raw.trim().toLowerCase()
  if (!key) return null
  return RUNTIME_STATE_ALIASES[key] ?? null
}

/** Whether a Subagent lifecycle state is terminal and will not emit further work. */
export function isTerminalSubagentState(state: SubagentLifecycleState): boolean {
  return state === 'done' || state === 'failed' || state === 'stopped'
}

/**
 * Project a canonical `SubagentLifecycleState` into Mikka's canonical 6-state
 * user-facing display work status (`UserWorkStatus`).
 */
export function projectSubagentToUserWorkStatus(state: SubagentLifecycleState): UserWorkStatus {
  switch (state) {
    case 'queued':
      return 'waiting'
    case 'running':
      return 'working'
    case 'needs_you':
      return 'needs_you'
    case 'done':
    case 'stopped':
      return 'done'
    case 'failed':
      return 'blocked'
  }
}
