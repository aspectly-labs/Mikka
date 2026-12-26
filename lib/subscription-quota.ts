import { quotaSnapshotSchema } from "@mikka/protocol";
import { subscriptionQuotaScope, subscriptionQuotaState } from '@mikka/protocol/subscription'

/** The same selected-model allowance check used at execution. A valid
 * connection alone does not establish that its allowance is available. */
export function subscriptionAvailability(quota: unknown, modelId: string, provider: 'claude' | 'codex', now = Date.now()): { status: 'available' | 'checking' | 'exhausted'; resetsAt: string | null } {
  const parsed = quotaSnapshotSchema.safeParse(quota)
  if (!parsed.success) return { status: 'checking', resetsAt: null }
  const state = subscriptionQuotaState(parsed.data, provider === 'codex' ? 'codex_cpa' : 'claude_cpa', now, modelId)
  const exhausted = parsed.data.windows.filter(window => window.used >= 1 && subscriptionQuotaScope(window, modelId) === 'applicable')
  const times = state === 'exhausted' && exhausted.every(window => window.resetsAt && Date.parse(window.resetsAt) > now) ? exhausted
    .map(window => window.resetsAt!)
    .sort((a, b) => Date.parse(b) - Date.parse(a)) : []
  // Every applicable exhausted window must reset before the model can resume.
  return { status: state === 'unknown' ? 'checking' : state, resetsAt: times[0] ?? null }
}

/** A group may submit an intent for a later authoritative quota check. This
 * proves only a valid past official allowance, never capacity for execution. */
export function hasStaleOfficialAllowance(quota: unknown, modelId: string, provider: 'claude' | 'codex', now = Date.now()): boolean {
  const parsed = quotaSnapshotSchema.safeParse(quota)
  if (!parsed.success || parsed.data.source !== 'official') return false
  const observed = Date.parse(parsed.data.observedAt)
  return Number.isFinite(observed) && observed <= now
    && subscriptionAvailability(parsed.data, modelId, provider, now).status === 'checking'
    && subscriptionAvailability(parsed.data, modelId, provider, observed).status === 'available'
}

/** How long Settings shows the last read allowance before it says 待检查 again. */
export const QUOTA_DISPLAY_MS = 15 * 60_000

/**
 * The last read allowance as Settings shows it. Dispatch reads it fresh (60 s, `subscriptionAvailability`); the
 * page shows what the account last answered, for QUOTA_DISPLAY_MS, so a read a minute ago is not 待检查 again.
 * A used-up window whose reset has passed needs another read: that one is 待检查.
 */
export function shownSubscriptionAvailability(quota: unknown, modelId: string, provider: 'claude' | 'codex', now = Date.now()): ReturnType<typeof subscriptionAvailability> {
  const parsed = quotaSnapshotSchema.safeParse(quota)
  const observed = parsed.success ? Date.parse(parsed.data.observedAt) : NaN
  if (!Number.isFinite(observed) || observed > now || now - observed > QUOTA_DISPLAY_MS) return { status: 'checking', resetsAt: null }
  const shown = subscriptionAvailability(quota, modelId, provider, observed)
  if (shown.status === 'exhausted' && shown.resetsAt && Date.parse(shown.resetsAt) <= now) return { status: 'checking', resetsAt: null }
  return shown
}

/**
 * What Settings would show for a stored reading, as a comparable key: 待检查 (missing or too old), the read status, and
 * each window that is used up with when it resets. A new reading that leaves the key the same changes nothing on
 * screen, so it is not pushed (a meter reads about every 45 s while a subscription is in use).
 */
export function quotaDisplayKey(quota: unknown, now = Date.now()): string {
  const parsed = quotaSnapshotSchema.safeParse(quota)
  const observed = parsed.success ? Date.parse(parsed.data.observedAt) : NaN
  if (!parsed.success || !Number.isFinite(observed) || observed > now || now - observed > QUOTA_DISPLAY_MS) return 'checking'
  const used = parsed.data.windows.filter(window => window.used >= 1).map(window => `${window.kind}:${window.resetsAt ?? ''}`).sort()
  return JSON.stringify([parsed.data.status, used])
}
