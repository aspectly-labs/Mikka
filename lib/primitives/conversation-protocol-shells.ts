import {
  isConversationId,
  normalizeIsoTimestamp,
  parseConversationId,
  type MikkaBotConversationId,
  type MikkaConversationId,
  type MikkaConversationKind,
  type MikkaConversationStatus,
  type MikkaGroupConversationId,
  type MikkaSubagentConversationId,
  type MikkaThreadConversationId,
} from './conversation-protocol-ids'

export interface MikkaConversationShellBase {
  readonly title: string
  readonly status: MikkaConversationStatus
  readonly createdAt: string | null
  readonly updatedAt: string
  /** Completion timestamp (ISO-8601), preserved on settled threads and subagents (Evidence A). */
  readonly finishedAt?: string | null
  /** Linked task/issue UUID when this thread/subagent works on a task. */
  readonly issueId?: string | null
  /** Canonical parent conversation ID (`thread:<id>` or `bot:<id>`) for child/subagent lineage. */
  readonly parentThreadId?: MikkaConversationId | null
  readonly preview?: string | null
  readonly unreadCount?: number
  readonly pinned?: boolean
  readonly archived?: boolean
}

export interface MikkaBotConversationShell extends MikkaConversationShellBase {
  readonly kind: 'bot'
  readonly id: MikkaBotConversationId
  readonly rawId: string
  readonly readOnly: boolean
  readonly canReply: boolean
  readonly canRetry: boolean
  readonly coordinator?: boolean
  readonly color?: string | null
  readonly shape?: string | null
}

export interface MikkaGroupConversationShell extends MikkaConversationShellBase {
  readonly kind: 'group'
  readonly id: MikkaGroupConversationId
  readonly rawId: string
  readonly readOnly: boolean
  readonly canReply: boolean
  readonly canRetry: false
  readonly workspaceId?: string | null
  readonly memberCount?: number
}

export interface MikkaThreadConversationShell extends MikkaConversationShellBase {
  readonly kind: 'thread'
  readonly id: MikkaThreadConversationId
  readonly rawId: string
  /** Newest run in the thread chain where replies and stop commands route. */
  readonly liveRunId: string
  readonly readOnly: boolean
  readonly canReply: boolean
  readonly canRetry: false
  readonly harness?: string | null
  readonly model?: string | null
  readonly dispatchedBy?: string | null
}

export interface MikkaSubagentConversationShell extends MikkaConversationShellBase {
  readonly kind: 'subagent'
  readonly id: MikkaSubagentConversationId
  readonly rawId: string
  readonly latestRunId: string
  readonly readOnly: true
  readonly canReply: false
  readonly canRetry: false
  readonly parentThreadId: MikkaConversationId | null
  readonly finishedAt: string | null
  readonly harness?: string | null
  readonly model?: string | null
  readonly agentRole?: string | null
  readonly brief?: string | null
  readonly profile?: { readonly name: string; readonly icon: string; readonly color: string } | null
}

export type MikkaConversationShell =
  | MikkaBotConversationShell
  | MikkaGroupConversationShell
  | MikkaThreadConversationShell
  | MikkaSubagentConversationShell

export function isSubagentShell(
  shell: MikkaConversationShell,
): shell is MikkaSubagentConversationShell {
  return shell.kind === 'subagent'
}

export function isReadOnlyConversation(shell: Pick<MikkaConversationShell, 'kind' | 'readOnly' | 'canReply'>): boolean {
  return shell.kind === 'subagent' || shell.readOnly || !shell.canReply
}

export function assertConversationShellInvariants(shell: MikkaConversationShell): void {
  const shellId: string = shell.id
  const parsed = parseConversationId(shellId)
  if (!parsed) {
    throw new Error(`Shell id is not a valid canonical MikkaConversationId: ${JSON.stringify(shellId)}`)
  }
  if (parsed.kind !== shell.kind || parsed.rawId !== shell.rawId) {
    throw new Error(
      `Shell id "${shellId}" disagrees with kind="${shell.kind}" rawId="${shell.rawId}"`,
    )
  }
  if (shell.kind === 'subagent') {
    const flags: { readonly readOnly: boolean; readonly canReply: boolean; readonly canRetry: boolean } = shell
    if (flags.readOnly !== true || flags.canReply !== false || flags.canRetry !== false) {
      throw new Error(
        `Subagent shell "${shellId}" violated Decision 1 / R-10 read-only invariant`,
      )
    }
  }
  if (shell.readOnly && shell.canReply) {
    throw new Error(`Shell "${shellId}" cannot have both readOnly=true and canReply=true`)
  }
  if (shell.parentThreadId !== undefined && shell.parentThreadId !== null) {
    if (!isConversationId(shell.parentThreadId)) {
      throw new Error(
        `Shell "${shellId}" has invalid canonical parentThreadId: ${JSON.stringify(shell.parentThreadId)}`,
      )
    }
  }
  if (!normalizeIsoTimestamp(shell.updatedAt)) {
    throw new Error(`Shell "${shellId}" has invalid updatedAt: ${JSON.stringify(shell.updatedAt)}`)
  }
  if (shell.finishedAt !== undefined && shell.finishedAt !== null && !normalizeIsoTimestamp(shell.finishedAt)) {
    throw new Error(`Shell "${shellId}" has invalid finishedAt: ${JSON.stringify(shell.finishedAt)}`)
  }
}

export interface MikkaConversationShellCollection {
  readonly items: readonly MikkaConversationShell[]
  readonly byId: Readonly<Record<string, MikkaConversationShell>>
  readonly counts: Readonly<Record<MikkaConversationKind, number>>
}

export function buildConversationShellCollection(
  shells: readonly MikkaConversationShell[],
): MikkaConversationShellCollection {
  const map = new Map<MikkaConversationId, MikkaConversationShell>()
  for (const shell of shells) {
    assertConversationShellInvariants(shell)
    map.set(shell.id, shell)
  }

  const items = [...map.values()].sort((a, b) => {
    const pinnedDelta = Number(b.pinned === true) - Number(a.pinned === true)
    if (pinnedDelta !== 0) return pinnedDelta
    const timeDelta = Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
    if (Number.isFinite(timeDelta) && timeDelta !== 0) return timeDelta
    return a.id.localeCompare(b.id)
  })

  const counts: Record<MikkaConversationKind, number> = {
    bot: 0,
    group: 0,
    thread: 0,
    subagent: 0,
  }
  const byId: Record<string, MikkaConversationShell> = {}
  for (const item of items) {
    counts[item.kind] += 1
    byId[item.id] = item
  }

  return { items, byId, counts }
}

export function filterShellsByKind<K extends MikkaConversationKind>(
  shells: readonly MikkaConversationShell[],
  kind: K,
): Extract<MikkaConversationShell, { readonly kind: K }>[] {
  return shells.filter(
    (shell): shell is Extract<MikkaConversationShell, { readonly kind: K }> => shell.kind === kind,
  )
}
