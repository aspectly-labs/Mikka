import { ActionFailureError } from '@/lib/action-error'

/**
 * Canonical context store kinds (refs #4075, ADR 2026-12-06-1325):
 * - `memory`: person-owned cross-thread facts & preferences (never teammate-writable, never file storage or policy)
 * - `drive`: persistent file/artifact assets (plans, reports, rules, files; never personal memory or standing policy)
 * - `thread_context`: single-thread turns, thread instructions, and scratch state (never cross-thread leakage)
 */
const CONTEXT_STORE_KINDS = ['memory', 'drive', 'thread_context'] as const
type ContextStoreKind = (typeof CONTEXT_STORE_KINDS)[number]

type ContextPayloadCategory =
  | 'user_fact'
  | 'user_preference'
  | 'plan_document'
  | 'report_document'
  | 'rule_document'
  | 'persistent_artifact'
  | 'thread_turn'
  | 'thread_instruction'
  | 'working_scratch'

interface ContextStoreBoundary {
  readonly store: ContextStoreKind
  readonly ownerModel: 'person' | 'workspace_or_scope' | 'thread'
  readonly crossThread: boolean
  readonly teammateWritable: boolean
  readonly mayCarryStandingPolicy: boolean
  readonly allowedCategories: readonly ContextPayloadCategory[]
}

const CONTEXT_STORE_BOUNDARIES: Readonly<Record<ContextStoreKind, ContextStoreBoundary>> = Object.freeze({
  memory: Object.freeze({
    store: 'memory',
    ownerModel: 'person',
    crossThread: true,
    teammateWritable: false,
    mayCarryStandingPolicy: false,
    allowedCategories: Object.freeze(['user_fact', 'user_preference'] as const),
  }),
  drive: Object.freeze({
    store: 'drive',
    ownerModel: 'workspace_or_scope',
    crossThread: true,
    teammateWritable: true,
    mayCarryStandingPolicy: false,
    allowedCategories: Object.freeze([
      'plan_document',
      'report_document',
      'rule_document',
      'persistent_artifact',
    ] as const),
  }),
  thread_context: Object.freeze({
    store: 'thread_context',
    ownerModel: 'thread',
    crossThread: false,
    teammateWritable: true,
    mayCarryStandingPolicy: false,
    allowedCategories: Object.freeze([
      'thread_turn',
      'thread_instruction',
      'working_scratch',
    ] as const),
  }),
})

const CATEGORY_TO_STORE: Readonly<Record<ContextPayloadCategory, ContextStoreKind>> = Object.freeze({
  user_fact: 'memory',
  user_preference: 'memory',
  plan_document: 'drive',
  report_document: 'drive',
  rule_document: 'drive',
  persistent_artifact: 'drive',
  thread_turn: 'thread_context',
  thread_instruction: 'thread_context',
  working_scratch: 'thread_context',
})

interface ContextScopeBoundaryInput {
  store: ContextStoreKind
  category: ContextPayloadCategory
  actorId?: string | null
  ownerId?: string | null
  sourceThreadId?: string | null
  targetThreadId?: string | null
}

type ContextScopeCheckResult =
  | { ok: true; boundary: ContextStoreBoundary }
  | {
    ok: false
    reason: 'unknown_store' | 'category_store_mismatch' | 'memory_owner_mismatch' | 'thread_context_cross_thread'
    expectedStore?: ContextStoreKind
  }

/**
 * Fail-closed check enforcing ownership and isolation across `memory`, `drive`,
 * and `thread_context`:
 * 1. Every payload category belongs to exactly one canonical store.
 * 2. `memory` is strictly person-owned (`actorId === ownerId` when both are provided; never teammate-writable).
 * 3. `thread_context` never leaks across threads (`sourceThreadId === targetThreadId` when both are provided).
 */
export function checkContextScopeBoundary(input: ContextScopeBoundaryInput): ContextScopeCheckResult {
  if (!Object.prototype.hasOwnProperty.call(CONTEXT_STORE_BOUNDARIES, input.store)) {
    return { ok: false, reason: 'unknown_store' }
  }
  if (!Object.prototype.hasOwnProperty.call(CATEGORY_TO_STORE, input.category)) {
    return { ok: false, reason: 'category_store_mismatch' }
  }
  const expectedStore = CATEGORY_TO_STORE[input.category]
  if (expectedStore !== input.store) {
    return { ok: false, reason: 'category_store_mismatch', expectedStore }
  }
  const boundary = CONTEXT_STORE_BOUNDARIES[input.store]
  if (input.store === 'memory') {
    if (!input.actorId || !input.ownerId || input.actorId !== input.ownerId) {
      return { ok: false, reason: 'memory_owner_mismatch', expectedStore: 'memory' }
    }
  }
  if (input.store === 'thread_context' && input.sourceThreadId && input.targetThreadId) {
    if (input.sourceThreadId !== input.targetThreadId) {
      return { ok: false, reason: 'thread_context_cross_thread', expectedStore: 'thread_context' }
    }
  }
  return { ok: true, boundary }
}

/** Enforces `checkContextScopeBoundary` and throws fail-closed `ActionFailureError('validationGeneric')` on violation. */
export function assertContextScopeBoundary(input: ContextScopeBoundaryInput): ContextStoreBoundary {
  const verdict = checkContextScopeBoundary(input)
  if (!verdict.ok) {
    throw new ActionFailureError('validationGeneric')
  }
  return verdict.boundary
}
