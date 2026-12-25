import {
  EPOCH_ISO,
  groupConversationId,
  normalizeConversationStatus,
  normalizeCount,
  normalizeIsoTimestamp,
  toTimestampMs,
  type MikkaConversationStatus,
  type TimestampInput,
} from './conversation-protocol-ids'
import type { MikkaProtocolItem, MikkaSpeaker } from './conversation-protocol-items'
import {
  normalizeHistoryPage,
  type MikkaHistoryPage,
  type RawHistoryCursor,
} from './conversation-protocol-pagination'
import type { MikkaGroupConversationShell } from './conversation-protocol-shells'

export interface GroupShellInput {
  readonly id: string
  readonly title?: string | null
  readonly workspaceId?: string | null
  readonly createdAt?: TimestampInput
  readonly updatedAt?: TimestampInput
  readonly lastMessage?: { readonly body?: string | null; readonly createdAt?: TimestampInput } | null
  readonly unreadCount?: number | string | null
  readonly pinned?: boolean
  readonly archived?: boolean
  readonly answering?: ReadonlyArray<{ readonly memberType: string; readonly id: string }> | null
  readonly agentStatus?: { readonly status?: string | null } | null
  readonly stopped?: boolean
  readonly routingError?: { readonly code?: string } | null
  readonly memberCount?: number
  readonly readOnly?: boolean
  readonly canReply?: boolean
}

export function normalizeGroupShell(input: GroupShellInput): MikkaGroupConversationShell {
  const id = groupConversationId(input.id)
  const readOnly = input.readOnly === true || input.canReply === false
  const canReply = !readOnly
  const createdAt = normalizeIsoTimestamp(input.createdAt)
  const updatedAt =
    normalizeIsoTimestamp(input.updatedAt) ??
    normalizeIsoTimestamp(input.lastMessage?.createdAt) ??
    createdAt ??
    EPOCH_ISO

  let status: MikkaConversationStatus
  if (input.answering && input.answering.length > 0) {
    status = 'running'
  } else if (input.agentStatus?.status) {
    status = normalizeConversationStatus(input.agentStatus.status)
  } else if (input.stopped === true) {
    status = 'stopped'
  } else if (input.routingError) {
    status = 'failed'
  } else {
    status = 'idle'
  }

  const unreadCount = normalizeCount(input.unreadCount)

  return {
    kind: 'group',
    id,
    rawId: input.id,
    title: input.title?.trim() || 'Group',
    status,
    readOnly,
    canReply,
    canRetry: false,
    createdAt,
    updatedAt,
    finishedAt: null,
    issueId: null,
    parentThreadId: null,
    preview: input.lastMessage?.body ?? null,
    workspaceId: input.workspaceId ?? null,
    ...(unreadCount !== undefined ? { unreadCount } : {}),
    ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
    ...(input.archived !== undefined ? { archived: input.archived } : {}),
    ...(typeof input.memberCount === 'number' ? { memberCount: input.memberCount } : {}),
  }
}

export interface GroupMemberInput {
  readonly id: string
  readonly name: string
  readonly memberType: 'user' | 'bot' | 'agent'
  readonly avatarUrl?: string | null
  readonly color?: string | null
  readonly shape?: string | null
}

export interface GroupMessageInput {
  readonly id: string
  readonly position: string | number | bigint
  readonly authorType: 'user' | 'bot' | 'agent'
  readonly authorId: string
  readonly body: string
  readonly createdAt: TimestampInput
  readonly replyToId?: string | null
  readonly pending?: boolean
}

export interface GroupExchangeInput {
  readonly type: 'agent_exchange'
  readonly linkId: string
  readonly anchorPosition: string | number | bigint
  readonly count: string | number
  readonly participants?: readonly GroupMemberInput[]
}

export interface GroupHistoryInput {
  readonly messages: readonly GroupMessageInput[]
  readonly exchanges?: readonly GroupExchangeInput[]
  readonly timeline?: ReadonlyArray<{ readonly type?: string } & Readonly<Record<string, unknown>>>
  readonly members?: readonly GroupMemberInput[]
  readonly viewerId?: string | null
  readonly nextBefore?: RawHistoryCursor
  readonly hasMore?: boolean
  readonly totalItems?: number | null
}

function extractGroupExchanges(input: GroupHistoryInput): GroupExchangeInput[] {
  const out: GroupExchangeInput[] = [...(input.exchanges ?? [])]
  for (const entry of input.timeline ?? []) {
    if (entry.type !== 'agent_exchange') continue
    if (
      typeof entry.linkId === 'string' &&
      (typeof entry.anchorPosition === 'string' ||
        typeof entry.anchorPosition === 'number' ||
        typeof entry.anchorPosition === 'bigint') &&
      (typeof entry.count === 'string' || typeof entry.count === 'number')
    ) {
      out.push({
        type: 'agent_exchange',
        linkId: entry.linkId,
        anchorPosition: entry.anchorPosition,
        count: entry.count,
        participants: Array.isArray(entry.participants)
          ? (entry.participants as GroupMemberInput[])
          : undefined,
      })
    }
  }
  return out
}

function parseBigIntPosition(value: string | number | bigint): bigint | null {
  if (typeof value === 'bigint') return value
  if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null
  const trimmed = value.trim()
  if (!/^-?[0-9]+$/.test(trimmed)) return null
  return BigInt(trimmed)
}

function compareBigIntPositions(a: string | number | bigint, b: string | number | bigint): number {
  const left = parseBigIntPosition(a)
  const right = parseBigIntPosition(b)
  if (left !== null && right !== null) {
    return left < right ? -1 : left > right ? 1 : 0
  }
  return String(a).localeCompare(String(b))
}

function resolveGroupSpeaker(
  authorType: 'user' | 'bot' | 'agent',
  authorId: string,
  membersByKey: ReadonlyMap<string, GroupMemberInput>,
): MikkaSpeaker {
  const found = membersByKey.get(`${authorType}:${authorId}`)
  const kind: MikkaSpeaker['kind'] = authorType === 'user' ? 'person' : authorType
  const fallbackName = authorType === 'user' ? 'Member' : authorType === 'agent' ? 'Agent' : 'Bot'
  return {
    kind,
    id: authorId,
    name: found?.name.trim() || fallbackName,
    avatarUrl: found?.avatarUrl ?? null,
    color: found?.color ?? null,
    shape: found?.shape ?? null,
  }
}

export function normalizeGroupHistoryPage(
  groupId: string,
  input: GroupHistoryInput,
): MikkaHistoryPage<MikkaProtocolItem> {
  const conversationId = groupConversationId(groupId)
  const membersByKey = new Map<string, GroupMemberInput>(
    (input.members ?? []).map((member) => [`${member.memberType}:${member.id}`, member]),
  )

  const sortedMessages = [...input.messages].sort((a, b) =>
    compareBigIntPositions(a.position, b.position),
  )

  const exchanges = extractGroupExchanges(input)
  const exchangesByAnchor = new Map<string, GroupExchangeInput[]>()
  for (const exchange of exchanges) {
    const anchor = String(exchange.anchorPosition)
    const list = exchangesByAnchor.get(anchor)
    if (list) list.push(exchange)
    else exchangesByAnchor.set(anchor, [exchange])
  }

  const emittedExchangeIds = new Set<string>()
  const items: MikkaProtocolItem[] = []

  const pushExchange = (exchange: GroupExchangeInput, fallbackCreatedAt: string) => {
    if (emittedExchangeIds.has(exchange.linkId)) return
    emittedExchangeIds.add(exchange.linkId)
    const names = (exchange.participants ?? []).map((p) => p.name.trim()).filter(Boolean)
    const count = String(exchange.count)
    const label =
      names.length > 0 ? `${names.join(' ↔ ')} (${count})` : `Agent exchange (${count})`
    items.push({
      type: 'status_notice',
      id: `exchange:${exchange.linkId}`,
      conversationId,
      position: String(exchange.anchorPosition),
      createdAt: fallbackCreatedAt,
      noticeKind: 'agent_exchange',
      level: 'info',
      text: label,
      code: 'agent_exchange',
      meta: {
        linkId: exchange.linkId,
        anchorPosition: String(exchange.anchorPosition),
        count,
      },
    })
  }

  for (const msg of sortedMessages) {
    const posStr = String(msg.position)
    const createdAt = normalizeIsoTimestamp(msg.createdAt) ?? EPOCH_ISO
    const createdAtMs = toTimestampMs(createdAt)
    const mine = msg.authorType === 'user' && Boolean(input.viewerId) && msg.authorId === input.viewerId

    items.push({
      type: 'message',
      id: msg.id,
      conversationId,
      position: posStr,
      createdAt,
      startedAtMs: createdAtMs,
      completedAtMs: msg.pending ? null : createdAtMs,
      role: msg.authorType === 'user' ? 'user' : 'assistant',
      text: msg.body,
      mine,
      speaker: resolveGroupSpeaker(msg.authorType, msg.authorId, membersByKey),
      replyToId: msg.replyToId ?? null,
      ...(msg.pending === true ? { pending: true } : {}),
    })

    for (const exchange of exchangesByAnchor.get(posStr) ?? []) {
      pushExchange(exchange, createdAt)
    }
  }

  const tailTime = items.at(-1)?.createdAt ?? EPOCH_ISO
  for (const exchange of exchanges) {
    pushExchange(exchange, tailTime)
  }

  return normalizeHistoryPage({
    items,
    nextBefore: input.nextBefore,
    hasMore: input.hasMore,
    totalItems: input.totalItems,
  })
}
