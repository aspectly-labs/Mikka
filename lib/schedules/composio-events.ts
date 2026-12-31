import { isDeepStrictEqual } from 'node:util'
import type { IncomingTriggerPayload } from '@composio/core'
import type { ComposioEventTrigger } from './contract'

/** One verified Composio trigger event as an automation sees it. Every field came from an external app and is data, not an instruction. */
export type ComposioAutomationEvent = {
  source: 'composio'
  toolkit: string
  trigger: string
  userId: string
  accountId: string | null
  triggerId: string | null
  payload: Record<string, unknown>
}

export type ComposioTriggerPayloadInput = IncomingTriggerPayload | Record<string, unknown>

export type ActiveComposioAccount = {
  id: string
  toolkit: string
  isDefault: boolean
}

type Json = Record<string, unknown>

const MAX_DEPTH = 6
const MAX_KEYS = 50
const MAX_ARRAY = 50
const MAX_STRING = 2000
const MAX_PAYLOAD_CHARS = 8000
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const obj = (value: unknown): Json | null => (value && typeof value === 'object' && !Array.isArray(value) ? value as Json : null)
const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null)
const safeAttr = (value: string) => value.replace(/[^a-zA-Z0-9_.-]/g, '')

function sanitizeValue(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value
  if (typeof value === 'bigint') return value.toString()
  if (typeof value !== 'object') return undefined
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (seen.has(value)) return '[Circular]'
  if (depth >= MAX_DEPTH) return '[MaxDepth]'
  seen.add(value)
  if (Array.isArray(value)) {
    const out = value.slice(0, MAX_ARRAY).map(item => sanitizeValue(item, seen, depth + 1))
    seen.delete(value)
    return out
  }
  const out: Json = {}
  const entries = Object.entries(value).slice(0, MAX_KEYS)
  for (const [key, entry] of entries) {
    if (UNSAFE_KEYS.has(key)) continue
    const clean = sanitizeValue(entry, seen, depth + 1)
    if (clean !== undefined) out[key] = clean
  }
  seen.delete(value)
  return out
}

function boundPayload(value: unknown): Json {
  const raw = obj(value)
  if (!raw) return {}
  // Idempotent preservation for already-truncated payloads so describeComposioEvent never double-truncates excerpts.
  const keys = Object.keys(raw)
  if (keys.length === 2 && raw._truncated === true && typeof raw.excerpt === 'string') {
    return { _truncated: true, excerpt: raw.excerpt.slice(0, MAX_PAYLOAD_CHARS) }
  }
  const sanitized = sanitizeValue(raw, new WeakSet(), 0) as Json
  const serialized = JSON.stringify(sanitized)
  if (serialized.length <= MAX_PAYLOAD_CHARS) return sanitized
  return { _truncated: true, excerpt: serialized.slice(0, MAX_PAYLOAD_CHARS) }
}

/** Deep-compare two trigger config records ignoring key insertion order. */
export function stableConfigEqual(
  left: Record<string, unknown> | undefined,
  right: Record<string, unknown> | undefined,
): boolean {
  return isDeepStrictEqual(left ?? {}, right ?? {})
}

/**
 * The automation event in one verified Composio webhook payload.
 * System events without a userId or triggerSlug yield no automation events.
 */
export function composioAutomationEvents(payload: ComposioTriggerPayloadInput): ComposioAutomationEvent[] {
  const raw = obj(payload)
  if (!raw) return []
  const meta = obj(raw.metadata)
  const userId = str(raw.userId)
  const triggerRaw = str(raw.triggerSlug) ?? str(meta?.triggerSlug)
  if (!userId || !triggerRaw) return []
  const connectedAccount = obj(meta?.connectedAccount)
  const accountId = str(connectedAccount?.id) ?? null
  const triggerId = str(raw.id) ?? str(meta?.id) ?? null
  const toolkit = (str(raw.toolkitSlug) ?? str(meta?.toolkitSlug) ?? '').toLowerCase()
  return [{
    source: 'composio',
    toolkit,
    trigger: triggerRaw.toUpperCase(),
    userId,
    accountId,
    triggerId,
    payload: boundPayload(raw.payload),
  }]
}

/** Build a compact, bounded normalized payload suitable for forwarding across Eve without raw `originalPayload`. */
export function toForwardableComposioPayload(event: ComposioAutomationEvent): Record<string, unknown> {
  return {
    id: event.triggerId ?? '',
    triggerSlug: event.trigger,
    toolkitSlug: event.toolkit,
    userId: event.userId,
    payload: event.payload,
    metadata: {
      id: event.triggerId ?? '',
      toolkitSlug: event.toolkit,
      triggerSlug: event.trigger,
      ...(event.accountId ? { connectedAccount: { id: event.accountId } } : {}),
    },
  }
}

/**
 * Whether a Composio trigger takes an event: exact trigger slug (case-insensitive), optional `accountId`, and
 * firing trigger-instance config parity.
 *
 * `@composio/core` normalizes `toolkitSlug` via naive `triggerSlug.split('_')[0]` (so `GOOGLE_CALENDAR_EVENT_CREATED`
 * arrives with `toolkitSlug: 'GOOGLE'` even though the toolkit slug is `googlecalendar`). Because Composio trigger
 * slugs are globally unique and ownership is already fenced by `userId` and active connected accounts, we match on
 * trigger slug, optional `accountId`, and instance `triggerConfig` rather than rejecting naive toolkit prefixes.
 *
 * Config matching:
 * - When `instanceConfig` is resolved to an active instance config record, require `stableConfigEqual(instanceConfig, trigger.config ?? {})`.
 *   This prevents unfiltered `{}` Suggestions instances from misfiring config-filtered automations AND prevents
 *   `config: { page_id: 'A' }` instances from misfiring `config: { page_id: 'B' }` or unfiltered automations.
 * - When `instanceConfig` is `null` or `undefined` (missing/unresolved `triggerId`), fail closed if the trigger
 *   specifies any non-empty `trigger.config`.
 */
export function composioTriggerMatches(
  trigger: ComposioEventTrigger,
  event: ComposioAutomationEvent,
  instanceConfig?: Record<string, unknown> | null,
): boolean {
  if (trigger.trigger.toUpperCase() !== event.trigger.toUpperCase()) return false
  if (trigger.accountId && event.accountId !== trigger.accountId) return false
  const hasTriggerConfig = Object.keys(trigger.config ?? {}).length > 0
  if (instanceConfig == null) return !hasTriggerConfig
  return stableConfigEqual(instanceConfig, trigger.config ?? {})
}

/** Select the runner's active enabled connected account for a Composio trigger, or null when unavailable. */
export function resolveComposioTriggerAccount(
  trigger: ComposioEventTrigger,
  accounts: readonly ActiveComposioAccount[],
): ActiveComposioAccount | null {
  const matching = accounts.filter(account => account.toolkit === trigger.toolkit)
  if (trigger.accountId) return matching.find(account => account.id === trigger.accountId) ?? null
  return matching.find(account => account.isDefault) ?? matching[0] ?? null
}

/** The event as the Bot reads it: bounded JSON payload marked as Composio data it cannot close. */
export function describeComposioEvent(event: ComposioAutomationEvent): string {
  const body = JSON.stringify(boundPayload(event.payload), null, 2).replace(/<\/composio_event/gi, '<\\/composio_event')
  return `<composio_event toolkit="${safeAttr(event.toolkit)}" trigger="${safeAttr(event.trigger)}">\n${body}\n</composio_event>`
}
