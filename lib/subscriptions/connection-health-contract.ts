/**
 * Canonical 5-path Subscription Connection Health, Expiry & Reconnect Projection
 * (Mikka #4074, #2506, #3484).
 *
 * - Covers all 5 Mikka subscription paths (`codex_cli`, `claude_code_cli`,
 *   `codex_cpa`, `claude_cpa`, `openai_siwc`) per Alex's 2026-12-06 directive.
 * - Pure read-only status projection: never reads or exposes secrets, tokens,
 *   or implicit global state.
 * - Preserves owner-only isolation (ADR 2026-11-17): batch summaries scoped to
 *   a viewer never include another owner's subscription connections.
 */

export const SUBSCRIPTION_HEALTH_ROUTES = [
  'codex_cli',
  'claude_code_cli',
  'codex_cpa',
  'claude_cpa',
  'openai_siwc',
] as const
export type SubscriptionHealthRoute = (typeof SUBSCRIPTION_HEALTH_ROUTES)[number]

export const SUBSCRIPTION_CONNECTION_STATES = [
  'connected',
  'pending',
  'refreshing',
  'publication_pending',
  'reconnect_required',
  'disconnected',
] as const
export type SubscriptionConnectionState = (typeof SUBSCRIPTION_CONNECTION_STATES)[number]

export const SUBSCRIPTION_HEALTH_STATES = [
  'healthy',
  'expiring_soon',
  'quota_exhausted',
  'refreshing',
  'pending_auth',
  'paused',
  'reconnect_required',
  'disconnected',
  'unavailable',
] as const
export type SubscriptionHealthState = (typeof SUBSCRIPTION_HEALTH_STATES)[number]

export const SUBSCRIPTION_HEALTH_ACTIONS = [
  'none',
  'resume_sign_in',
  'reconnect',
  'unpause',
  'wait_quota_reset',
  'retry_later',
] as const
export type SubscriptionHealthAction = (typeof SUBSCRIPTION_HEALTH_ACTIONS)[number]

export const DEFAULT_EXPIRING_SOON_WINDOW_MS = 15 * 60_000

export interface SubscriptionHealthInput {
  readonly connectionId: string
  readonly ownerId: string
  readonly route: SubscriptionHealthRoute
  readonly connectionState: SubscriptionConnectionState
  readonly paused?: boolean
  readonly routeReady?: boolean
  readonly bindingRevision?: number | null
  readonly connectionRevision?: number | null
  readonly expiresAt?: string | null
  readonly lastErrorCode?: string | null
  readonly quotaStatus?: 'available' | 'unknown' | 'exhausted'
  readonly quotaResetsAt?: string | null
}

export interface SubscriptionHealthProjection {
  readonly connectionId: string
  readonly ownerId: string
  readonly route: SubscriptionHealthRoute
  readonly provider: 'openai' | 'anthropic'
  readonly execution: 'native' | 'model'
  readonly status: SubscriptionHealthState
  readonly usable: boolean
  readonly needsReconnect: boolean
  readonly isExpired: boolean
  readonly isStaleBinding: boolean
  readonly action: SubscriptionHealthAction
  readonly expiresInMs: number | null
  readonly quotaResetsAt: string | null
}

export interface SubscriptionHealthSummary {
  readonly total: number
  readonly usableCount: number
  readonly needsReconnectCount: number
  readonly routesCovered: readonly SubscriptionHealthRoute[]
  readonly items: readonly SubscriptionHealthProjection[]
}

const ROUTE_META: Readonly<
  Record<SubscriptionHealthRoute, { readonly provider: 'openai' | 'anthropic'; readonly execution: 'native' | 'model' }>
> = Object.freeze({
  codex_cli: { provider: 'openai', execution: 'native' },
  claude_code_cli: { provider: 'anthropic', execution: 'native' },
  codex_cpa: { provider: 'openai', execution: 'model' },
  claude_cpa: { provider: 'anthropic', execution: 'model' },
  openai_siwc: { provider: 'openai', execution: 'model' },
})

function parseExpiryMs(expiresAt: string | null | undefined, now: number): number | null {
  if (!expiresAt) return null
  const parsed = Date.parse(expiresAt)
  return Number.isFinite(parsed) ? parsed - now : null
}

function buildProjection(
  input: SubscriptionHealthInput,
  overrides: {
    status: SubscriptionHealthState
    usable?: boolean
    needsReconnect?: boolean
    isExpired?: boolean
    isStaleBinding?: boolean
    action: SubscriptionHealthAction
    expiresInMs: number | null
  },
): SubscriptionHealthProjection {
  const meta = ROUTE_META[input.route]
  return {
    connectionId: input.connectionId,
    ownerId: input.ownerId,
    route: input.route,
    provider: meta.provider,
    execution: meta.execution,
    status: overrides.status,
    usable: overrides.usable ?? false,
    needsReconnect: overrides.needsReconnect ?? false,
    isExpired: overrides.isExpired ?? false,
    isStaleBinding: overrides.isStaleBinding ?? false,
    action: overrides.action,
    expiresInMs: overrides.expiresInMs,
    quotaResetsAt: input.quotaResetsAt ?? null,
  }
}

/**
 * Projects a single subscription connection into its canonical read-only health,
 * expiry, and reconnect status.
 */
export function projectSubscriptionHealth(
  input: SubscriptionHealthInput,
  options?: { readonly now?: number; readonly expiringSoonWindowMs?: number },
): SubscriptionHealthProjection {
  const now = options?.now ?? Date.now()
  const expiringSoonWindowMs = options?.expiringSoonWindowMs ?? DEFAULT_EXPIRING_SOON_WINDOW_MS
  const expiresInMs = parseExpiryMs(input.expiresAt, now)
  const isExpired =
    input.lastErrorCode === 'acquire_expired' || (expiresInMs !== null && expiresInMs <= 0)
  const isStaleBinding =
    input.bindingRevision !== undefined &&
    input.bindingRevision !== null &&
    input.connectionRevision !== undefined &&
    input.connectionRevision !== null &&
    input.bindingRevision !== input.connectionRevision

  if (input.connectionState === 'disconnected') {
    return buildProjection(input, {
      status: 'disconnected',
      needsReconnect: true,
      isExpired,
      isStaleBinding,
      action: 'reconnect',
      expiresInMs,
    })
  }

  if (input.paused === true) {
    return buildProjection(input, {
      status: 'paused',
      isExpired,
      isStaleBinding,
      action: 'unpause',
      expiresInMs,
    })
  }

  if (input.connectionState === 'reconnect_required' || isExpired) {
    return buildProjection(input, {
      status: 'reconnect_required',
      needsReconnect: true,
      isExpired,
      isStaleBinding,
      action: 'reconnect',
      expiresInMs,
    })
  }

  if (input.connectionState === 'pending') {
    return buildProjection(input, {
      status: 'pending_auth',
      action: 'resume_sign_in',
      expiresInMs,
    })
  }

  if (
    input.connectionState === 'refreshing' ||
    input.connectionState === 'publication_pending'
  ) {
    return buildProjection(input, {
      status: 'refreshing',
      action: 'retry_later',
      expiresInMs,
    })
  }

  if (isStaleBinding) {
    return buildProjection(input, {
      status: 'reconnect_required',
      needsReconnect: true,
      isStaleBinding: true,
      action: 'reconnect',
      expiresInMs,
    })
  }

  if (input.routeReady === false) {
    return buildProjection(input, {
      status: 'unavailable',
      action: 'retry_later',
      expiresInMs,
    })
  }

  if (input.quotaStatus === 'exhausted') {
    return buildProjection(input, {
      status: 'quota_exhausted',
      action: 'wait_quota_reset',
      expiresInMs,
    })
  }

  if (expiresInMs !== null && expiresInMs <= expiringSoonWindowMs) {
    return buildProjection(input, {
      status: 'expiring_soon',
      usable: true,
      action: 'none',
      expiresInMs,
    })
  }

  return buildProjection(input, {
    status: 'healthy',
    usable: true,
    action: 'none',
    expiresInMs,
  })
}

/**
 * Summarizes subscription health across connections while strictly isolating
 * results to `viewerOwnerId` when provided (owner-only invariant).
 */
export function summarizeSubscriptionHealth(
  inputs: readonly SubscriptionHealthInput[],
  options?: {
    readonly viewerOwnerId?: string
    readonly now?: number
    readonly expiringSoonWindowMs?: number
  },
): SubscriptionHealthSummary {
  const scoped = options?.viewerOwnerId
    ? inputs.filter((item) => item.ownerId === options.viewerOwnerId)
    : inputs

  const items = scoped.map((item) => projectSubscriptionHealth(item, options))
  const routes = new Set<SubscriptionHealthRoute>()
  let usableCount = 0
  let needsReconnectCount = 0

  for (const item of items) {
    routes.add(item.route)
    if (item.usable) usableCount += 1
    if (item.needsReconnect) needsReconnectCount += 1
  }

  return {
    total: items.length,
    usableCount,
    needsReconnectCount,
    routesCovered: [...routes].sort((a, b) => a.localeCompare(b)),
    items,
  }
}
