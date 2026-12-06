/**
 * Canonical Model Key scope boundary & team-switch precedence contract
 * (ADR 2026-11-27-1740, Mikka #4074 / #2506 / #3484).
 *
 * Invariants:
 * 1. Every model API key belongs to exactly ONE scope: either a person (`personal`)
 *    or a team workspace (`workspace`), never both and never neither.
 * 2. A personal key serves only its owner's own runs — never another member's run,
 *    Bot chat, or model picker.
 * 3. A workspace key is added by a workspace admin, serves every active member's
 *    runs in that workspace, survives the adder leaving, and is managed only by
 *    workspace admins.
 * 4. Team switch `团队权限 › 订阅与 API Key` (`allowMemberOwnCredentials`):
 *    - ON (default): member's own subscriptions & keys first, then workspace keys, then Mikka credits.
 *    - OFF: workspace keys and Mikka credits only (member's own subscriptions & keys excluded).
 *    - Personal workspaces have no team switch: own subscriptions & keys, then Mikka credits.
 * 5. Cross-scope sharing or transfer between personal and workspace is strictly
 *    forbidden in either direction (`MODEL_KEY_SCOPE_ISOLATED`); no grant table exists.
 */

export const MODEL_KEY_SCOPES = ['personal', 'workspace'] as const
export type ModelKeyScope = (typeof MODEL_KEY_SCOPES)[number]

export const CREDENTIAL_SOURCE_KINDS = [
  'personal_subscription',
  'personal_api_key',
  'workspace_api_key',
  'mikka_credits',
] as const
export type CredentialSourceKind = (typeof CREDENTIAL_SOURCE_KINDS)[number]

export const CROSS_SCOPE_KEY_OPERATIONS = [
  'share_to_workspace',
  'share_to_member',
  'transfer_to_workspace',
  'transfer_to_personal',
  'grant_table_write',
] as const
export type CrossScopeKeyOperation = (typeof CROSS_SCOPE_KEY_OPERATIONS)[number]

export type ModelKeyBoundaryErrorCode =
  | 'MODEL_KEY_SCOPE_INVALID'
  | 'MODEL_KEY_SCOPE_ISOLATED'

export class ModelKeyBoundaryError extends Error {
  constructor(
    readonly code: ModelKeyBoundaryErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'ModelKeyBoundaryError'
  }
}

export interface ModelKeyOwnershipRecord {
  readonly id: string
  readonly scope: ModelKeyScope
  /** Non-empty user ID for `personal` keys; must be null for `workspace` keys. */
  readonly ownerId: string | null
  /** Non-empty workspace ID for `workspace` keys; must be null for `personal` keys. */
  readonly workspaceId: string | null
  /** Audit-only record of which admin added a workspace key; never grants ownership or revokes on leave. */
  readonly addedBy?: string | null
}

export interface ModelKeyUsageContext {
  readonly actorUserId: string
  readonly workspaceId: string
  readonly workspaceKind: 'personal' | 'team'
  readonly actorIsActiveMember: boolean
  /** Team switch `团队权限 › 订阅与 API Key`. Defaults to true when omitted. */
  readonly allowMemberOwnCredentials?: boolean
}

export interface ModelKeyManageContext {
  readonly actorUserId: string
  readonly workspaceId: string | null
  readonly actorIsWorkspaceAdmin: boolean
}

export interface CrossScopeAttemptDecision {
  readonly allowed: false
  readonly code: 'MODEL_KEY_SCOPE_ISOLATED'
  readonly operation: CrossScopeKeyOperation
  readonly reason: string
}

export interface UsableModelKeysResult<T extends ModelKeyOwnershipRecord> {
  readonly credentialOrder: readonly CredentialSourceKind[]
  readonly personalKeys: readonly T[]
  readonly workspaceKeys: readonly T[]
  readonly orderedKeys: readonly T[]
}

const hasNonEmptyId = (value: string | null | undefined): value is string =>
  typeof value === 'string' && value.trim().length > 0

/**
 * Validates that a model key record satisfies the strict XOR ownership invariant:
 * - `personal` => `ownerId` non-empty AND `workspaceId === null`
 * - `workspace` => `workspaceId` non-empty AND `ownerId === null`
 */
export function isValidModelKeyOwnership(record: ModelKeyOwnershipRecord): boolean {
  const hasOwner = hasNonEmptyId(record.ownerId)
  const hasWorkspace = hasNonEmptyId(record.workspaceId)
  if (record.scope === 'personal') return hasOwner && !hasWorkspace
  return hasWorkspace && !hasOwner
}

/** Throws `ModelKeyBoundaryError('MODEL_KEY_SCOPE_INVALID')` if ownership violates XOR. */
export function assertValidModelKeyOwnership(record: ModelKeyOwnershipRecord): void {
  if (!isValidModelKeyOwnership(record)) {
    throw new ModelKeyBoundaryError(
      'MODEL_KEY_SCOPE_INVALID',
      `Model key ${record.id} violates exclusive personal-or-workspace ownership (${record.scope})`,
    )
  }
}

/**
 * Resolves the canonical credential source precedence for a workspace context
 * per ADR 2026-11-27-1740.
 */
export function resolveCredentialSourceOrder(input: {
  readonly workspaceKind: 'personal' | 'team'
  readonly allowMemberOwnCredentials?: boolean
}): readonly CredentialSourceKind[] {
  if (input.workspaceKind === 'personal') {
    return ['personal_subscription', 'personal_api_key', 'mikka_credits']
  }
  const allowOwn = input.allowMemberOwnCredentials ?? true
  return allowOwn
    ? ['personal_subscription', 'personal_api_key', 'workspace_api_key', 'mikka_credits']
    : ['workspace_api_key', 'mikka_credits']
}

/**
 * Determines whether `actorUserId` may execute a run or pick a model using `record`
 * in the given workspace context. Fails closed on invalid ownership or inactive membership.
 */
export function canUseModelKey(
  record: ModelKeyOwnershipRecord,
  context: ModelKeyUsageContext,
): boolean {
  if (!isValidModelKeyOwnership(record) || !context.actorIsActiveMember) return false
  if (record.scope === 'personal') {
    if (record.ownerId !== context.actorUserId) return false
    return context.workspaceKind === 'personal' || (context.allowMemberOwnCredentials ?? true)
  }
  return context.workspaceKind === 'team' && record.workspaceId === context.workspaceId
}

/**
 * Determines whether `actorUserId` may mutate (rename, rotate, refresh, toggle models,
 * or delete) `record`.
 * - Personal keys: owner only.
 * - Workspace keys: workspace admins only (never ordinary members, and never contingent on `addedBy`).
 */
export function canManageModelKey(
  record: ModelKeyOwnershipRecord,
  context: ModelKeyManageContext,
): boolean {
  if (!isValidModelKeyOwnership(record)) return false
  if (record.scope === 'personal') {
    return record.ownerId === context.actorUserId
  }
  return context.actorIsWorkspaceAdmin && record.workspaceId === context.workspaceId
}

/**
 * Filters and orders candidate model keys for a run or model picker strictly according
 * to ADR 2026-11-27-1740: personal keys (when allowed) precede workspace keys, and
 * foreign personal/workspace keys are always excluded.
 */
export function filterUsableModelKeys<T extends ModelKeyOwnershipRecord>(
  candidates: readonly T[],
  context: ModelKeyUsageContext,
): UsableModelKeysResult<T> {
  const credentialOrder = resolveCredentialSourceOrder(context)
  const personalKeys: T[] = []
  const workspaceKeys: T[] = []

  for (const candidate of candidates) {
    if (!canUseModelKey(candidate, context)) continue
    if (candidate.scope === 'personal') personalKeys.push(candidate)
    else workspaceKeys.push(candidate)
  }

  return {
    credentialOrder,
    personalKeys,
    workspaceKeys,
    orderedKeys: [...personalKeys, ...workspaceKeys],
  }
}

/**
 * Evaluates any attempt to share, transfer, or grant a model key across personal
 * and workspace boundaries. Always refuses with `MODEL_KEY_SCOPE_ISOLATED`.
 */
export function evaluateModelKeyCrossScopeAttempt(
  operation: CrossScopeKeyOperation,
): CrossScopeAttemptDecision {
  return {
    allowed: false,
    code: 'MODEL_KEY_SCOPE_ISOLATED',
    operation,
    reason:
      'Personal and workspace model keys are strictly isolated; add a separate workspace connection instead of sharing or transferring.',
  }
}

/** Throws `ModelKeyBoundaryError('MODEL_KEY_SCOPE_ISOLATED')` for any cross-scope key operation. */
export function assertNoModelKeyCrossScopeOperation(operation: CrossScopeKeyOperation): never {
  const decision = evaluateModelKeyCrossScopeAttempt(operation)
  throw new ModelKeyBoundaryError(decision.code, `${decision.operation}: ${decision.reason}`)
}
