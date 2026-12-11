import { z } from 'zod'

/**
 * Canonical Thread presence & typing contract (Mikka #4075).
 *
 * Scoped strictly to `(workspaceId, threadId)` over push-only live updates:
 * - Zero polling (`pollingAllowed: false`, exposes `nextExpiryAtMs` for one-shot local expiry).
 * - Zero internal `Run` leakage (`.strict()` rejects `runId` / `runStatus` fields).
 * - Automatic TTL expiry and out-of-order stale-signal protection.
 */
export const PRESENCE_PARTICIPANT_KINDS = ['human', 'bot', 'coordinator'] as const
export type PresenceParticipantKind = (typeof PRESENCE_PARTICIPANT_KINDS)[number]
export const presenceParticipantKindSchema = z.enum(PRESENCE_PARTICIPANT_KINDS)

export const PRESENCE_ACTIVITY_STATES = ['viewing', 'typing', 'thinking', 'idle'] as const
export type PresenceActivityState = (typeof PRESENCE_ACTIVITY_STATES)[number]
export const presenceActivityStateSchema = z.enum(PRESENCE_ACTIVITY_STATES)

export const THREAD_PRESENCE_CHANNEL_PREFIX = 'thread_presence:v1:'

export const DEFAULT_VIEWING_TTL_MS = 30_000
export const DEFAULT_TYPING_TTL_MS = 8_000
export const DEFAULT_THINKING_TTL_MS = 20_000
export const MAX_PRESENCE_TTL_MS = 120_000

const SAFE_SCOPE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/
const scopeIdSchema = z.string().trim().regex(SAFE_SCOPE_ID_RE)
const nonEmptyIdSchema = z.string().trim().min(1).max(200)

export const presenceSignalSchema = z.object({
  workspaceId: scopeIdSchema,
  threadId: scopeIdSchema,
  participantId: nonEmptyIdSchema,
  participantKind: presenceParticipantKindSchema,
  displayName: z.string().trim().min(1).max(120),
  activity: presenceActivityStateSchema,
  updatedAtMs: z.number().int().nonnegative(),
  ttlMs: z.number().int().positive().max(MAX_PRESENCE_TTL_MS).optional(),
  clear: z.boolean().optional(),
}).strict()

export type PresenceSignalInput = z.input<typeof presenceSignalSchema>

export interface ThreadPresenceEntry {
  readonly workspaceId: string
  readonly threadId: string
  readonly participantId: string
  readonly participantKind: PresenceParticipantKind
  readonly displayName: string
  readonly activity: Exclude<PresenceActivityState, 'idle'>
  readonly updatedAtMs: number
  readonly expiresAtMs: number
}

export interface ThreadPresenceScope {
  readonly workspaceId: string
  readonly threadId: string
}

export interface ThreadPresenceProjection {
  readonly channelKey: string
  readonly workspaceId: string
  readonly threadId: string
  readonly transport: 'live_push'
  readonly pollingAllowed: false
  readonly exposesRun: false
  readonly viewers: readonly ThreadPresenceEntry[]
  readonly typingHumans: readonly ThreadPresenceEntry[]
  readonly activeAgents: readonly ThreadPresenceEntry[]
  readonly nextExpiryAtMs: number | null
}

export type PresenceMergeResult =
  | { readonly ok: true; readonly status: 'updated' | 'removed' | 'ignored_stale'; readonly entries: readonly ThreadPresenceEntry[] }
  | { readonly ok: false; readonly code: 'invalid_signal' | 'cross_scope_rejected'; readonly reason: string; readonly entries: readonly ThreadPresenceEntry[] }

/**
 * Build the canonical push-channel key for a `(workspaceId, threadId)` scope.
 * Rejects colons, whitespace, and control characters to prevent channel spoofing.
 */
export function buildThreadPresenceChannelKey(scope: ThreadPresenceScope): string | null {
  const ws = scopeIdSchema.safeParse(scope.workspaceId)
  const th = scopeIdSchema.safeParse(scope.threadId)
  if (!ws.success || !th.success) return null
  return `${THREAD_PRESENCE_CHANNEL_PREFIX}${ws.data}:${th.data}`
}

/** Resolve the default TTL for a presence activity state. */
export function defaultPresenceTtlMs(activity: Exclude<PresenceActivityState, 'idle'>): number {
  switch (activity) {
    case 'typing':
      return DEFAULT_TYPING_TTL_MS
    case 'thinking':
      return DEFAULT_THINKING_TTL_MS
    case 'viewing':
      return DEFAULT_VIEWING_TTL_MS
  }
}

/**
 * Merge a single incoming presence/typing signal into the Thread's presence map.
 * Enforces `(workspaceId, threadId)` isolation, rejects out-of-order stale updates,
 * and removes entries on `idle` or `clear: true`.
 */
export function mergeThreadPresenceSignal(
  scope: ThreadPresenceScope,
  existing: readonly ThreadPresenceEntry[],
  rawSignal: unknown,
): PresenceMergeResult {
  const parsed = presenceSignalSchema.safeParse(rawSignal)
  if (!parsed.success) {
    return {
      ok: false,
      code: 'invalid_signal',
      reason: 'Presence signal failed schema validation or contained forbidden fields.',
      entries: existing,
    }
  }

  const signal = parsed.data
  if (signal.workspaceId !== scope.workspaceId || signal.threadId !== scope.threadId) {
    return {
      ok: false,
      code: 'cross_scope_rejected',
      reason: 'Presence signal workspaceId/threadId does not match target Thread scope.',
      entries: existing,
    }
  }

  const prior = existing.find(entry => entry.participantId === signal.participantId)
  if (prior && signal.updatedAtMs < prior.updatedAtMs) {
    return { ok: true, status: 'ignored_stale', entries: existing }
  }

  const remaining = existing.filter(entry => entry.participantId !== signal.participantId)
  if (signal.clear === true || signal.activity === 'idle') {
    return { ok: true, status: 'removed', entries: remaining }
  }

  const ttl = Math.min(signal.ttlMs ?? defaultPresenceTtlMs(signal.activity), MAX_PRESENCE_TTL_MS)
  const nextEntry: ThreadPresenceEntry = {
    workspaceId: signal.workspaceId,
    threadId: signal.threadId,
    participantId: signal.participantId,
    participantKind: signal.participantKind,
    displayName: signal.displayName,
    activity: signal.activity,
    updatedAtMs: signal.updatedAtMs,
    expiresAtMs: signal.updatedAtMs + ttl,
  }

  return { ok: true, status: 'updated', entries: [...remaining, nextEntry] }
}

function compareByParticipantId(a: ThreadPresenceEntry, b: ThreadPresenceEntry): number {
  return a.participantId.localeCompare(b.participantId)
}

/**
 * Prune expired TTL entries and project active viewers, typing humans, and
 * active agents for a `(workspaceId, threadId)` scope. Returns `nextExpiryAtMs`
 * so clients schedule a single one-shot expiry instead of polling.
 */
export function projectActiveThreadPresence(
  scope: ThreadPresenceScope,
  entries: readonly ThreadPresenceEntry[],
  nowMs: number,
): ThreadPresenceProjection {
  const channelKey = buildThreadPresenceChannelKey(scope) ?? `${THREAD_PRESENCE_CHANNEL_PREFIX}invalid`
  const active = entries
    .filter(entry =>
      entry.workspaceId === scope.workspaceId
      && entry.threadId === scope.threadId
      && entry.expiresAtMs > nowMs)
    .sort(compareByParticipantId)

  const typingHumans = active.filter(entry => entry.participantKind === 'human' && entry.activity === 'typing')
  const activeAgents = active.filter(
    entry => (entry.participantKind === 'bot' || entry.participantKind === 'coordinator')
      && (entry.activity === 'thinking' || entry.activity === 'typing'),
  )

  let nextExpiryAtMs: number | null = null
  for (const entry of active) {
    if (nextExpiryAtMs === null || entry.expiresAtMs < nextExpiryAtMs) {
      nextExpiryAtMs = entry.expiresAtMs
    }
  }

  return {
    channelKey,
    workspaceId: scope.workspaceId,
    threadId: scope.threadId,
    transport: 'live_push',
    pollingAllowed: false,
    exposesRun: false,
    viewers: active,
    typingHumans,
    activeAgents,
    nextExpiryAtMs,
  }
}
