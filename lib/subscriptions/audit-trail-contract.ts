/**
 * Canonical 5-path Subscription Audit Trail Contract (Mikka #4074, #2506, #3484).
 *
 * Invariants:
 * 1. Covers all 5 Mikka subscription routes (`codex_cli`, `claude_code_cli`,
 *    `codex_cpa`, `claude_cpa`, `openai_siwc`) per Alex's 2026-12-06 directive.
 * 2. Fail-closed secret stripping: only strictly allowlisted metadata keys are
 *    retained, and any token/secret/JWT/credential-bearing key or value is
 *    stripped before emission.
 * 3. Strict owner-only isolation (ADR 2026-11-17): user-initiated lifecycle
 *    events require `actorUserId === ownerId`, and audit trail reads are
 *    strictly scoped to `viewerOwnerId`.
 */

export const SUBSCRIPTION_AUDIT_ROUTES = [
  'codex_cli',
  'claude_code_cli',
  'codex_cpa',
  'claude_cpa',
  'openai_siwc',
] as const
export type SubscriptionAuditRoute = (typeof SUBSCRIPTION_AUDIT_ROUTES)[number]

export const SUBSCRIPTION_AUDIT_EVENT_KINDS = [
  'subscription.connected',
  'subscription.reconnected',
  'subscription.rotated',
  'subscription.paused',
  'subscription.resumed',
  'subscription.disconnected',
  'subscription.revoked',
] as const
export type SubscriptionAuditEventKind = (typeof SUBSCRIPTION_AUDIT_EVENT_KINDS)[number]

export type SubscriptionAuditActorKind = 'owner' | 'system'

export const ALLOWED_AUDIT_METADATA_KEYS = [
  'plan',
  'reasonCode',
  'flow',
  'previousRevision',
  'clientPlatform',
  'errorCode',
] as const
export type AllowedAuditMetadataKey = (typeof ALLOWED_AUDIT_METADATA_KEYS)[number]

const ALLOWED_META_SET: ReadonlySet<string> = new Set(ALLOWED_AUDIT_METADATA_KEYS)

const SECRET_KEY_PATTERN =
  /(token|secret|password|passwd|apikey|api_key|authorization|cookie|credential|private[_-]?key|bearer|jwt|session[_-]?key)/i

const SECRET_VALUE_PATTERN =
  /(?:^|\s)(?:bearer\s+\S+|sk-[a-z0-9_-]{12,}|eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}|gh[pousr]_[a-zA-Z0-9]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,})/i

const MAX_META_STRING_LEN = 128

export class SubscriptionAuditError extends Error {
  constructor(
    readonly code: 'CROSS_MEMBER_AUDIT_FORBIDDEN' | 'INVALID_AUDIT_EVENT' | 'SECRET_LEAK_DETECTED',
    message: string,
  ) {
    super(message)
    this.name = 'SubscriptionAuditError'
  }
}

export interface SubscriptionAuditInput {
  readonly eventId: string
  readonly kind: SubscriptionAuditEventKind
  readonly route: SubscriptionAuditRoute
  readonly connectionId: string
  readonly ownerId: string
  readonly actorKind: SubscriptionAuditActorKind
  readonly actorUserId: string | null
  readonly revision: number
  readonly occurredAt: string
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface SubscriptionAuditEvent {
  readonly eventId: string
  readonly kind: SubscriptionAuditEventKind
  readonly route: SubscriptionAuditRoute
  readonly provider: 'openai' | 'anthropic'
  readonly connectionId: string
  readonly ownerId: string
  readonly actorKind: SubscriptionAuditActorKind
  readonly actorUserId: string | null
  readonly revision: number
  readonly occurredAt: string
  readonly metadata: Readonly<Partial<Record<AllowedAuditMetadataKey, string | number>>>
  readonly strippedFieldCount: number
  readonly sanitized: true
}

const ROUTE_PROVIDER: Readonly<Record<SubscriptionAuditRoute, 'openai' | 'anthropic'>> =
  Object.freeze({
    codex_cli: 'openai',
    claude_code_cli: 'anthropic',
    codex_cpa: 'openai',
    claude_cpa: 'anthropic',
    openai_siwc: 'openai',
  })

/** Returns true if a key name or string value resembles a token, secret, or credential. */
export function containsSecretLikeContent(value: string): boolean {
  return SECRET_KEY_PATTERN.test(value) || SECRET_VALUE_PATTERN.test(value)
}

function sanitizeMetadata(
  raw: Readonly<Record<string, unknown>> | undefined,
): {
  readonly metadata: Readonly<Partial<Record<AllowedAuditMetadataKey, string | number>>>
  readonly strippedFieldCount: number
} {
  if (!raw) return { metadata: Object.freeze({}), strippedFieldCount: 0 }

  const clean: Partial<Record<AllowedAuditMetadataKey, string | number>> = {}
  let strippedFieldCount = 0

  for (const [key, value] of Object.entries(raw)) {
    if (!ALLOWED_META_SET.has(key) || SECRET_KEY_PATTERN.test(key)) {
      strippedFieldCount += 1
      continue
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      clean[key as AllowedAuditMetadataKey] = value
      continue
    }
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (!trimmed || trimmed.length > MAX_META_STRING_LEN || containsSecretLikeContent(trimmed)) {
        strippedFieldCount += 1
        continue
      }
      clean[key as AllowedAuditMetadataKey] = trimmed
      continue
    }
    strippedFieldCount += 1
  }

  return { metadata: Object.freeze(clean), strippedFieldCount }
}

/**
 * Builds a sanitized, allowlist-only subscription audit event for any of the 5 routes.
 * Fails closed on cross-member owner actors, invalid revisions, or non-ISO timestamps.
 */
export function buildSubscriptionAuditEvent(
  input: SubscriptionAuditInput,
): SubscriptionAuditEvent {
  if (!input.eventId.trim() || !input.connectionId.trim() || !input.ownerId.trim()) {
    throw new SubscriptionAuditError('INVALID_AUDIT_EVENT', 'Audit event identifiers must be non-empty.')
  }
  if (!Number.isSafeInteger(input.revision) || input.revision < 1) {
    throw new SubscriptionAuditError('INVALID_AUDIT_EVENT', 'Audit event revision must be a positive integer.')
  }
  if (!Number.isFinite(Date.parse(input.occurredAt))) {
    throw new SubscriptionAuditError('INVALID_AUDIT_EVENT', 'Audit event occurredAt must be a valid timestamp.')
  }
  if (input.actorKind === 'owner' && input.actorUserId !== input.ownerId) {
    throw new SubscriptionAuditError(
      'CROSS_MEMBER_AUDIT_FORBIDDEN',
      'Owner-initiated subscription audit events require actorUserId === ownerId.',
    )
  }

  const { metadata, strippedFieldCount } = sanitizeMetadata(input.metadata)

  return Object.freeze({
    eventId: input.eventId.trim(),
    kind: input.kind,
    route: input.route,
    provider: ROUTE_PROVIDER[input.route],
    connectionId: input.connectionId.trim(),
    ownerId: input.ownerId.trim(),
    actorKind: input.actorKind,
    actorUserId: input.actorKind === 'system' ? null : input.actorUserId,
    revision: input.revision,
    occurredAt: new Date(Date.parse(input.occurredAt)).toISOString(),
    metadata,
    strippedFieldCount,
    sanitized: true,
  })
}

/** Verifies an already-constructed audit event carries no secret-like keys or values. */
export function assertAuditEventSecretFree(event: SubscriptionAuditEvent): void {
  for (const [key, value] of Object.entries(event.metadata)) {
    if (!ALLOWED_META_SET.has(key) || SECRET_KEY_PATTERN.test(key)) {
      throw new SubscriptionAuditError('SECRET_LEAK_DETECTED', `Disallowed audit metadata key: ${key}`)
    }
    if (typeof value === 'string' && containsSecretLikeContent(value)) {
      throw new SubscriptionAuditError('SECRET_LEAK_DETECTED', `Secret-like audit metadata value in key: ${key}`)
    }
  }
}

/**
 * Filters a subscription audit trail strictly to `viewerOwnerId` and returns
 * events ordered newest-first with deterministic tie-breaking by `eventId`.
 */
export function filterSubscriptionAuditTrail(
  events: readonly SubscriptionAuditEvent[],
  viewerOwnerId: string,
): readonly SubscriptionAuditEvent[] {
  const viewer = viewerOwnerId.trim()
  if (!viewer) return []
  return events
    .filter((event) => event.ownerId === viewer)
    .sort((a, b) => {
      const timeDiff = Date.parse(b.occurredAt) - Date.parse(a.occurredAt)
      return timeDiff !== 0 ? timeDiff : a.eventId.localeCompare(b.eventId)
    })
}
