// ── 1. Conversation Kinds & Canonical Typed IDs ──────────────────────────────────────────────

export const MIKKA_CONVERSATION_KINDS = ['bot', 'group', 'thread', 'subagent'] as const
export type MikkaConversationKind = (typeof MIKKA_CONVERSATION_KINDS)[number]

export const MIKKA_CONVERSATION_PREFIXES = {
  bot: 'bot:',
  group: 'group:',
  thread: 'thread:',
  subagent: 'subagent:',
} as const satisfies Record<MikkaConversationKind, `${MikkaConversationKind}:`>

export type MikkaBotConversationId = `bot:${string}`
export type MikkaGroupConversationId = `group:${string}`
export type MikkaThreadConversationId = `thread:${string}`
export type MikkaSubagentConversationId = `subagent:${string}`

export type MikkaConversationId<K extends MikkaConversationKind = MikkaConversationKind> =
  K extends 'bot'
    ? MikkaBotConversationId
    : K extends 'group'
      ? MikkaGroupConversationId
      : K extends 'thread'
        ? MikkaThreadConversationId
        : K extends 'subagent'
          ? MikkaSubagentConversationId
          : never

export type MikkaConversationRef<K extends MikkaConversationKind = MikkaConversationKind> =
  K extends MikkaConversationKind
    ? {
        readonly kind: K
        readonly rawId: string
        readonly id: MikkaConversationId<K>
      }
    : never

const RAW_ID_MAX_LENGTH = 128
const RAW_ID_PATTERN = /^[A-Za-z0-9._-]+$/
const KIND_SET: ReadonlySet<string> = new Set(MIKKA_CONVERSATION_KINDS)

export function isValidConversationRawId(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value.length === 0 || value.length > RAW_ID_MAX_LENGTH) return false
  if (value === '.' || value === '..') return false
  return RAW_ID_PATTERN.test(value)
}

export function isConversationKind(value: unknown): value is MikkaConversationKind {
  return typeof value === 'string' && KIND_SET.has(value)
}

export function formatConversationId<K extends MikkaConversationKind>(
  kind: K,
  rawId: string,
): MikkaConversationId<K> {
  if (!isConversationKind(kind)) {
    throw new RangeError(`Invalid MikkaConversationKind: ${String(kind)}`)
  }
  if (!isValidConversationRawId(rawId)) {
    throw new RangeError(`Invalid raw conversation id for kind "${kind}": ${JSON.stringify(rawId)}`)
  }
  return `${MIKKA_CONVERSATION_PREFIXES[kind]}${rawId}` as MikkaConversationId<K>
}

export const botConversationId = (botId: string): MikkaBotConversationId =>
  formatConversationId('bot', botId)

export const groupConversationId = (groupId: string): MikkaGroupConversationId =>
  formatConversationId('group', groupId)

export const threadConversationId = (runId: string): MikkaThreadConversationId =>
  formatConversationId('thread', runId)

export const subagentConversationId = (runId: string): MikkaSubagentConversationId =>
  formatConversationId('subagent', runId)

export function parseConversationId(value: unknown): MikkaConversationRef | null {
  if (typeof value !== 'string') return null
  const colon = value.indexOf(':')
  if (colon <= 0) return null
  const kind = value.slice(0, colon)
  if (!isConversationKind(kind)) return null
  const rawId = value.slice(colon + 1)
  if (!isValidConversationRawId(rawId)) return null
  switch (kind) {
    case 'bot':
      return { kind: 'bot', rawId, id: `bot:${rawId}` }
    case 'group':
      return { kind: 'group', rawId, id: `group:${rawId}` }
    case 'thread':
      return { kind: 'thread', rawId, id: `thread:${rawId}` }
    case 'subagent':
      return { kind: 'subagent', rawId, id: `subagent:${rawId}` }
  }
}

export function assertConversationId(value: unknown): MikkaConversationRef {
  const parsed = parseConversationId(value)
  if (!parsed) {
    throw new RangeError(`Invalid canonical MikkaConversationId: ${JSON.stringify(value)}`)
  }
  return parsed
}

export function isConversationId(value: unknown): value is MikkaConversationId {
  return parseConversationId(value) !== null
}

export function isConversationIdOfKind<K extends MikkaConversationKind>(
  value: unknown,
  kind: K,
): value is MikkaConversationId<K> {
  const parsed = parseConversationId(value)
  return parsed !== null && parsed.kind === kind
}

const LEGACY_BOT_CHAT_PREFIX = 'bot-chat:'

export function fromLegacyAdapterThreadId(value: unknown): MikkaConversationRef | null {
  if (typeof value !== 'string') return null
  if (value.startsWith(LEGACY_BOT_CHAT_PREFIX)) {
    const rawId = value.slice(LEGACY_BOT_CHAT_PREFIX.length)
    if (!isValidConversationRawId(rawId)) return null
    return { kind: 'bot', rawId, id: botConversationId(rawId) }
  }
  return parseConversationId(value)
}

// ── 2. Canonical Statuses & Timestamps ───────────────────────────────────────────────────────

export const MIKKA_CONVERSATION_STATUSES = [
  'idle',
  'queued',
  'running',
  'waiting_input',
  'paused',
  'completed',
  'stopped',
  'failed',
] as const
export type MikkaConversationStatus = (typeof MIKKA_CONVERSATION_STATUSES)[number]

export const MIKKA_SUBAGENT_STATUSES = [
  'queued',
  'running',
  'waiting_input',
  'completed',
  'stopped',
  'failed',
] as const
export type MikkaSubagentStatus = (typeof MIKKA_SUBAGENT_STATUSES)[number]

export const MIKKA_TURN_STATUSES = ['in_progress', 'completed', 'interrupted', 'failed'] as const
export type MikkaTurnStatus = (typeof MIKKA_TURN_STATUSES)[number]

export type TimestampInput = Date | string | number | null | undefined

export const EPOCH_ISO = '1970-01-01T00:00:00.000Z'

export function normalizeIsoTimestamp(value: TimestampInput): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? new Date(value).toISOString() : null
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    const ms = Date.parse(trimmed)
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null
  }
  return null
}

export function isoFromUnixSeconds(seconds: number | null | undefined): string | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return null
  return new Date(seconds * 1000).toISOString()
}

export function computeDurationMs(
  startedAt: TimestampInput,
  finishedAt: TimestampInput,
): number | null {
  const startIso = normalizeIsoTimestamp(startedAt)
  const endIso = normalizeIsoTimestamp(finishedAt)
  if (!startIso || !endIso) return null
  const delta = Date.parse(endIso) - Date.parse(startIso)
  return Number.isFinite(delta) && delta >= 0 ? Math.round(delta) : null
}

export function toTimestampMs(value: TimestampInput): number | null {
  const iso = normalizeIsoTimestamp(value)
  if (!iso) return null
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

export function normalizeCount(value: number | string | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined
  const num = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : undefined
}

export function resolveParentThreadId(input: {
  readonly parentThreadId?: string | null
  readonly parentRunId?: string | null
  readonly botId?: string | null
}): MikkaConversationId | null {
  if (input.parentThreadId) {
    const parsed = parseConversationId(input.parentThreadId)
    if (parsed) return parsed.id
    if (isValidConversationRawId(input.parentThreadId)) {
      return threadConversationId(input.parentThreadId)
    }
  }
  if (input.parentRunId && isValidConversationRawId(input.parentRunId)) {
    return threadConversationId(input.parentRunId)
  }
  if (input.botId && isValidConversationRawId(input.botId)) {
    return botConversationId(input.botId)
  }
  return null
}

export function isActiveConversationStatus(status: MikkaConversationStatus): boolean {
  return (
    status === 'queued' ||
    status === 'running' ||
    status === 'waiting_input' ||
    status === 'paused'
  )
}

export function isWorkingConversationStatus(status: MikkaConversationStatus): boolean {
  return status === 'queued' || status === 'running'
}

export function isTerminalConversationStatus(status: MikkaConversationStatus): boolean {
  return status === 'completed' || status === 'stopped' || status === 'failed'
}

export interface ConversationStatusInput {
  readonly status?: string | null
  readonly outcome?: string | null
  readonly stopReason?: string | null
  readonly working?: boolean
  readonly error?: string | null
}

export function normalizeConversationStatus(
  input: string | ConversationStatusInput | null | undefined,
): MikkaConversationStatus {
  if (typeof input === 'string') {
    return normalizeConversationStatus({ status: input })
  }
  if (!input) return 'idle'

  const rawStatus = input.status?.trim().toLowerCase() ?? ''
  const rawOutcome = input.outcome?.trim().toLowerCase() ?? ''
  const rawStop = input.stopReason?.trim().toLowerCase() ?? ''

  if (rawStatus === 'queued' || rawStatus === 'preparing' || rawStatus === 'pendinginit' || rawStatus === 'pending_init' || rawStatus === 'submitted') {
    return 'queued'
  }
  if (
    rawStatus === 'running' ||
    rawStatus === 'working' ||
    rawStatus === 'streaming' ||
    rawStatus === 'finishing' ||
    rawStatus === 'inprogress' ||
    rawStatus === 'in_progress' ||
    rawStatus === 'active'
  ) {
    return 'running'
  }
  if (rawStatus === 'paused') return 'paused'
  if (
    rawStatus === 'waiting_input' ||
    rawStatus === 'waiting' ||
    rawStatus === 'waiting_on_you' ||
    rawStatus === 'waiting-on-you' ||
    rawStatus === 'needs_input' ||
    rawStatus === 'needs-you' ||
    rawStatus === 'needs_you' ||
    rawStatus === 'awaiting_input'
  ) {
    return 'waiting_input'
  }
  if (
    rawStatus === 'failed' ||
    rawStatus === 'error' ||
    rawStatus === 'errored' ||
    rawStatus === 'blocked' ||
    rawStatus === 'systemerror' ||
    rawStatus === 'system_error'
  ) {
    return 'failed'
  }
  if (
    rawStatus === 'stopped' ||
    rawStatus === 'cancelled' ||
    rawStatus === 'canceled' ||
    rawStatus === 'interrupted' ||
    rawStatus === 'shutdown'
  ) {
    if (!rawOutcome && rawStop === 'asked_human') return 'waiting_input'
    return 'stopped'
  }
  if (rawStatus === 'succeeded' || rawStatus === 'completed' || rawStatus === 'done') {
    if (rawOutcome === 'failed' || rawOutcome === 'blocked') return 'failed'
    if (rawOutcome === 'needs_input') return 'waiting_input'
    if (!rawOutcome && rawStop === 'asked_human') return 'waiting_input'
    return 'completed'
  }

  if (input.working === true) return 'running'
  if (input.error && input.error.trim().length > 0) return 'failed'
  return 'idle'
}

export function normalizeSubagentStatus(
  input: ConversationStatusInput & { readonly finishedAt?: TimestampInput },
): MikkaSubagentStatus {
  const status = normalizeConversationStatus(input)
  switch (status) {
    case 'queued':
    case 'running':
    case 'waiting_input':
    case 'completed':
    case 'stopped':
    case 'failed':
      return status
    case 'paused':
      return 'waiting_input'
    case 'idle':
      return normalizeIsoTimestamp(input.finishedAt) ? 'completed' : 'queued'
  }
}
