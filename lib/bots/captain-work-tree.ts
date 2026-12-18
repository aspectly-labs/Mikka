/**
 * Capy-style Captain Bot -> Thread work-tree grouping, ordering, and
 * `bot_home` / `work` projection pure contract (#4072, ADR 2026-12-06-1325,
 * ADR 2026-11-19-2105-bot-is-captain-no-promote).
 *
 * Key invariants:
 * - Bots are Captains with NO Promote / Demote (`canPromote: false`, `canDemote: false`).
 * - Coordinator (`isCoordinator: true`, `environmentId: null`) always leads the work tree.
 * - Each Bot owns at most one `bot_home` primary chat thread (`reparentable: false`)
 *   plus zero or more `work` threads in the exact same workspace and `Environment`.
 * - Standalone work threads (`botId: null`) are projected separately into `standaloneThreads`
 *   and never silently attached to a Bot.
 * - Cross-workspace or cross-Environment mismatches fail closed (excluded from a Bot's branch).
 * - Exposes only the 3 core objects (`Bot`, `Thread`, `Environment`) and 6 user work states;
 *   never exposes internal `Run` or retired `Project` concepts.
 */

export const WORK_TREE_STATUSES = ['needs_you', 'working', 'waiting', 'blocked', 'done', 'archived'] as const
export type WorkTreeStatus = (typeof WORK_TREE_STATUSES)[number]

export interface CaptainBotNodeInput {
  id: string
  workspaceId: string
  name: string
  isCoordinator: boolean
  environmentId: string | null
  archivedAt: string | null
  updatedAt: string
}

export interface CaptainThreadInput {
  id: string
  workspaceId: string
  kind: 'work' | 'bot_home'
  botId: string | null
  environmentId: string | null
  title: string
  status: WorkTreeStatus
  pinned: boolean
  archivedAt: string | null
  updatedAt: string
}

export interface CaptainThreadProjection {
  id: string
  workspaceId: string
  kind: 'work' | 'bot_home'
  botId: string | null
  environmentId: string | null
  title: string
  status: WorkTreeStatus
  pinned: boolean
  archived: boolean
  reparentable: boolean
  updatedAt: string
}

export interface CaptainBotGroupProjection {
  botId: string
  workspaceId: string
  name: string
  isCoordinator: boolean
  environmentId: string | null
  archived: boolean
  /** Bots are Capy-style Captains without Promote/Demote (ADR 2026-11-19-2105). */
  canPromote: false
  canDemote: false
  homeThread: CaptainThreadProjection | null
  workThreads: CaptainThreadProjection[]
  activeWorkCount: number
  needsAttentionCount: number
}

export interface CaptainWorkTreeProjection {
  workspaceId: string
  bots: CaptainBotGroupProjection[]
  standaloneThreads: CaptainThreadProjection[]
}

const STATUS_PRIORITY: Record<WorkTreeStatus, number> = {
  needs_you: 0,
  working: 1,
  waiting: 2,
  blocked: 3,
  done: 4,
  archived: 5,
}

function compareIsoDesc(a: string, b: string): number {
  if (a === b) return 0
  return a > b ? -1 : 1
}

function compareThreads(a: CaptainThreadProjection, b: CaptainThreadProjection): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
  if (a.archived !== b.archived) return a.archived ? 1 : -1
  const statusDiff = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status]
  if (statusDiff !== 0) return statusDiff
  const updatedDiff = compareIsoDesc(a.updatedAt, b.updatedAt)
  if (updatedDiff !== 0) return updatedDiff
  return a.id.localeCompare(b.id, 'en')
}

function compareBots(a: CaptainBotNodeInput, b: CaptainBotNodeInput): number {
  if (a.isCoordinator !== b.isCoordinator) return a.isCoordinator ? -1 : 1
  const aArchived = a.archivedAt !== null
  const bArchived = b.archivedAt !== null
  if (aArchived !== bArchived) return aArchived ? 1 : -1
  const nameDiff = a.name.localeCompare(b.name, 'en')
  if (nameDiff !== 0) return nameDiff
  return a.id.localeCompare(b.id, 'en')
}

function toThreadProjection(thread: CaptainThreadInput): CaptainThreadProjection {
  const archived = thread.archivedAt !== null || thread.status === 'archived'
  return {
    id: thread.id,
    workspaceId: thread.workspaceId,
    kind: thread.kind,
    botId: thread.botId,
    environmentId: thread.environmentId,
    title: thread.title,
    status: archived ? 'archived' : thread.status,
    pinned: thread.pinned,
    archived,
    reparentable: thread.kind === 'work',
    updatedAt: thread.updatedAt,
  }
}

function botAcceptsThread(bot: CaptainBotNodeInput, thread: CaptainThreadInput): boolean {
  if (bot.workspaceId !== thread.workspaceId) return false
  if (bot.isCoordinator) return thread.environmentId === null
  return bot.environmentId !== null && thread.environmentId === bot.environmentId
}

/**
 * Projects a workspace's Bots and Threads into the canonical Capy-style Captain work tree.
 */
export function buildCaptainWorkTree(input: {
  workspaceId: string
  bots: readonly CaptainBotNodeInput[]
  threads: readonly CaptainThreadInput[]
  includeArchivedBots?: boolean
}): CaptainWorkTreeProjection {
  const includeArchivedBots = input.includeArchivedBots ?? false
  const workspaceBots = input.bots
    .filter(bot => bot.workspaceId === input.workspaceId && (includeArchivedBots || bot.archivedAt === null))
    .filter(bot => (bot.isCoordinator ? bot.environmentId === null : bot.environmentId !== null))
    .slice()
    .sort(compareBots)

  const botMap = new Map<string, CaptainBotNodeInput>()
  const groupMap = new Map<string, CaptainBotGroupProjection>()
  for (const bot of workspaceBots) {
    botMap.set(bot.id, bot)
    groupMap.set(bot.id, {
      botId: bot.id,
      workspaceId: bot.workspaceId,
      name: bot.name,
      isCoordinator: bot.isCoordinator,
      environmentId: bot.environmentId,
      archived: bot.archivedAt !== null,
      canPromote: false,
      canDemote: false,
      homeThread: null,
      workThreads: [],
      activeWorkCount: 0,
      needsAttentionCount: 0,
    })
  }

  const standaloneThreads: CaptainThreadProjection[] = []

  for (const thread of input.threads) {
    if (thread.workspaceId !== input.workspaceId) continue
    const projected = toThreadProjection(thread)

    if (thread.botId === null) {
      if (thread.kind === 'work') standaloneThreads.push(projected)
      continue
    }

    const bot = botMap.get(thread.botId)
    const group = groupMap.get(thread.botId)
    if (!bot || !group) {
      // Orphaned work thread whose Bot is archived/missing stays visible as standalone.
      if (thread.kind === 'work') {
        standaloneThreads.push({ ...projected, botId: null })
      }
      continue
    }

    // Fail closed on cross-Environment mismatch.
    if (!botAcceptsThread(bot, thread)) continue

    if (thread.kind === 'bot_home') {
      if (group.homeThread === null) {
        group.homeThread = projected
      }
      continue
    }

    group.workThreads.push(projected)
    if (projected.status === 'working' || projected.status === 'waiting') {
      group.activeWorkCount++
    }
    if (projected.status === 'needs_you' || projected.status === 'blocked') {
      group.needsAttentionCount++
    }
  }

  for (const group of groupMap.values()) {
    group.workThreads.sort(compareThreads)
  }
  standaloneThreads.sort(compareThreads)

  return {
    workspaceId: input.workspaceId,
    bots: [...groupMap.values()],
    standaloneThreads,
  }
}
