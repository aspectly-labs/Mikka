import { z } from 'zod'

/**
 * Canonical ownership boundaries separating Mikka's three context stores (Mikka #4075 Slice 2):
 * - `memory`: person-owned cross-thread long-term facts/notes (never workspace policy or file storage)
 * - `drive`: persistent file and document assets (workspace- or owner-scoped, outliving any single thread)
 * - `thread_context`: ephemeral/active state scoped strictly to one Thread and its immutable Environment
 */
export const CONTEXT_STORE_KINDS = [
  'memory',
  'drive',
  'thread_context',
] as const

export type ContextStoreKind = (typeof CONTEXT_STORE_KINDS)[number]
export const contextStoreKindSchema = z.enum(CONTEXT_STORE_KINDS)

export type ContextOwnerScope = 'person' | 'workspace_or_person' | 'thread'
export type ContextLifespan = 'cross_thread' | 'persistent_asset' | 'single_thread'

export interface ContextStoreBoundary {
  readonly kind: ContextStoreKind
  readonly ownerScope: ContextOwnerScope
  readonly lifespan: ContextLifespan
  readonly storesFiles: boolean
  readonly storesStandingInstructions: boolean
  readonly crossThreadReadable: boolean
  readonly mutableByTeammates: boolean
  readonly canonicalBacking: readonly string[]
}

export const CONTEXT_STORE_BOUNDARIES: Readonly<Record<ContextStoreKind, ContextStoreBoundary>> = Object.freeze({
  memory: Object.freeze({
    kind: 'memory',
    ownerScope: 'person',
    lifespan: 'cross_thread',
    storesFiles: false,
    storesStandingInstructions: false,
    crossThreadReadable: true,
    mutableByTeammates: false,
    canonicalBacking: Object.freeze(['user_profile_memory', 'session_memory']),
  }),
  drive: Object.freeze({
    kind: 'drive',
    ownerScope: 'workspace_or_person',
    lifespan: 'persistent_asset',
    storesFiles: true,
    storesStandingInstructions: false,
    crossThreadReadable: true,
    mutableByTeammates: true,
    canonicalBacking: Object.freeze(['drive_storage', 'workspace_files']),
  }),
  thread_context: Object.freeze({
    kind: 'thread_context',
    ownerScope: 'thread',
    lifespan: 'single_thread',
    storesFiles: false,
    storesStandingInstructions: true,
    crossThreadReadable: false,
    mutableByTeammates: true,
    canonicalBacking: Object.freeze(['thread_messages', 'thread_instructions']),
  }),
})

export const CONTEXT_PAYLOAD_KINDS = [
  'fact',
  'preference',
  'file',
  'artifact',
  'turn_message',
  'thread_instruction',
  'working_scratch',
] as const

export type ContextPayloadKind = (typeof CONTEXT_PAYLOAD_KINDS)[number]
export const contextPayloadKindSchema = z.enum(CONTEXT_PAYLOAD_KINDS)

const PAYLOAD_TO_STORE: Readonly<Record<ContextPayloadKind, ContextStoreKind>> = Object.freeze({
  fact: 'memory',
  preference: 'memory',
  file: 'drive',
  artifact: 'drive',
  turn_message: 'thread_context',
  thread_instruction: 'thread_context',
  working_scratch: 'thread_context',
})

/** Returns the immutable boundary contract for one canonical context store. */
export function getContextStoreBoundary(kind: ContextStoreKind): ContextStoreBoundary {
  const parsed = contextStoreKindSchema.parse(kind)
  return CONTEXT_STORE_BOUNDARIES[parsed]
}

/** Routes a payload category to its single canonical context store. */
export function classifyContextPayload(payloadKind: ContextPayloadKind): ContextStoreKind {
  const parsed = contextPayloadKindSchema.parse(payloadKind)
  return PAYLOAD_TO_STORE[parsed]
}

export interface ContextBoundaryCheck {
  crossThread?: boolean
  fileAsset?: boolean
  standingPolicy?: boolean
  teammateWrite?: boolean
}

export type ContextBoundaryVerdict =
  | { allowed: true }
  | { allowed: false; reason: 'file_asset_requires_drive' | 'thread_context_not_cross_thread' | 'standing_policy_not_in_store' | 'memory_not_teammate_writable' }

/**
 * Fail-closed guard enforcing the ownership boundaries between `memory`,
 * `drive`, and `thread_context`.
 */
export function checkContextScopeBoundary(
  store: ContextStoreKind,
  operation: ContextBoundaryCheck,
): ContextBoundaryVerdict {
  const boundary = getContextStoreBoundary(store)
  if (operation.fileAsset && !boundary.storesFiles) {
    return { allowed: false, reason: 'file_asset_requires_drive' }
  }
  if (operation.crossThread && !boundary.crossThreadReadable) {
    return { allowed: false, reason: 'thread_context_not_cross_thread' }
  }
  if (operation.standingPolicy && !boundary.storesStandingInstructions) {
    return { allowed: false, reason: 'standing_policy_not_in_store' }
  }
  if (operation.teammateWrite && !boundary.mutableByTeammates) {
    return { allowed: false, reason: 'memory_not_teammate_writable' }
  }
  return { allowed: true }
}
