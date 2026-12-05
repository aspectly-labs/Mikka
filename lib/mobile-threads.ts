import 'server-only'
import { and, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm'
import { joinThreadRead, threadUnread } from '@/lib/thread-reads'
import { db, pool } from '@/lib/db'
import { agentRuns, agents, conversationReads, devices, issues } from '@/lib/db/schema'
import { citationSources } from '@/lib/coordinator/store'
import { runHistoryWindow } from '@/lib/task-state-query'
import { deviceOnlineStates } from '@/lib/device-presence'
import { threadName } from '@/lib/issue-threads'
import type { RunSource } from '@/lib/coordinator/citations'
import { runBotName, runTaskPrompt } from '@/lib/run-bot-name'
import { readIssueMetadata } from '@/lib/issue-metadata'
import { issueAttrsContent } from '@/lib/issue-summary-columns'
import { groupThreads, pullRequestsOf, THREAD_GROUPS, threadGroup, type GroupIssue, type PrGroup, type ThreadGroup } from '@/lib/thread-groups'
import { pinnedByDefault } from '@/lib/chat-preferences'
import { notThreadMachineDevice } from '@/lib/cloud-computer/thread-devices'
import { devicePresenceGrant } from '@mikka/protocol/device-presence'
import { readHomeScopeProof } from '@/lib/live/home-scope-proof'
import { liveGatewayConfig } from '@/lib/live/scope'
import type { ListLiveRead } from '@/lib/live/list-read'
import type { PresenceDevice } from '@mikka/protocol/live-presence'
import { runtimeEnv } from '@/lib/env/server'

export { mobileThreadStatus, type MobileThreadStatus } from '@/lib/mobile-thread-status'
import { mobileThreadStatus, type MobileThreadStatus } from '@/lib/mobile-thread-status'

/** A machine as the app draws it: an icon, never its name as a status (mobile.md). */
export function machineKind(device: { name: string | null; platform: string | null; kind?: string | null } | null): 'cloud' | 'laptop' | 'server' {
  if (!device || device.kind === 'cloud') return 'cloud'
  if (device.platform === 'darwin' || device.platform === 'win32') return 'laptop'
  if (/cloud/i.test(device.name ?? '')) return 'cloud'
  return 'server'
}

export interface MobileThread {
  unread: boolean
  id: string
  name: string
  status: MobileThreadStatus
  /** The Bot that started the thread, including the Coordinator. */
  by: string
  harness: string
  device: { id: string; name: string; kind: 'cloud' | 'laptop' | 'server' } | null
  createdAt: string
  finishedAt: string | null
  /** Its place in the list, as on the web (R-52): 等待你, 进行中, 受阻, 空闲 or 已解决. */
  group: ThreadGroup
  /** How many threads its task has had (第 N 次尝试); a list shows only the newest of them. */
  attempts: number
}

/** A thread's name when it has none of its own: the task as "MIK-11 群聊建表", else the first line of its prompt (glossary). */
function nameOf(source: RunSource | undefined, prompt: string, agentName: string) {
  const issue = source?.issue
  if (issue) {
    const key = issue.identifier ?? (issue.number === null ? null : `#${issue.number}`)
    return key ? `${key} ${issue.title}` : issue.title
  }
  return threadName(prompt, agentName)
}

type MachineKind = ReturnType<typeof machineKind>

async function threadRows(userId: string, filter: SQL | undefined, limit: number): Promise<MobileThread[]> {
  return (await runRows(userId, filter, limit)).map(row => row.thread)
}

/** A list's rows: a task's threads fold into its newest, with the task's attempt count, newest first (R-52). */
function listed(rows: Awaited<ReturnType<typeof runRows>>): MobileThread[] {
  const byId = new Map(rows.map(row => [row.thread.id, row]))
  const groups = groupThreads(rows.map(row => ({ id: row.thread.id, status: row.status, issueId: row.issue?.id ?? null, createdAt: row.thread.createdAt, outcome: row.outcome })),
    id => rows.find(row => row.issue?.id === id)?.task)
  return THREAD_GROUPS.flatMap(group => groups[group].map(item => ({ ...byId.get(item.id)!.thread, group, attempts: item.attempts })))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

/** Threads with what their task links: its id, title and pull requests, as far as this person can see it. */
async function runRows(userId: string, filter: SQL | undefined, limit: number) {
  const rows = await db.select({
    unread: threadUnread, id: agentRuns.id, title: agentRuns.title, prompt: sql<string>`left(${runTaskPrompt}, 300)`, status: agentRuns.status,
    agentName: runBotName, harness: agents.harness,
    deviceId: devices.id, deviceName: devices.name, platform: devices.platform, deviceKind: devices.kind,
    createdAt: agentRuns.createdAt, finishedAt: agentRuns.finishedAt, outcome: agentRuns.outcome,
  }).from(agentRuns).innerJoin(agents, eq(agents.id, agentRuns.agentId))
    .leftJoin(devices, eq(devices.id, agentRuns.deviceId))
    .leftJoin(conversationReads, joinThreadRead(userId))
    .where(and(eq(agentRuns.userId, userId), isNull(agentRuns.deletedAt), filter))
    .orderBy(desc(agentRuns.createdAt)).limit(limit)
  const sources = rows.length ? await citationSources(userId, [], rows.map(row => row.id), { includeReview: false }) : {}
  // The tasks' state and PRs, for the group; only tasks the person can see (citationSources checked them).
  const issueIds = [...new Set(Object.values(sources).flatMap(source => source?.kind === 'run' && source.issue ? [source.issue.id] : []))]
  const tasks = new Map<string, GroupIssue>((issueIds.length ? await db.select({ id: issues.id, status: issues.status, content: issueAttrsContent }).from(issues).where(inArray(issues.id, issueIds)) : [])
    .map(issue => [issue.id, { status: issue.status, metadata: { pullRequests: readIssueMetadata(issue.content).pullRequests } }]))
  // citationSources already applies readRun's visibility gate. A missing run
  // must stay out of the list instead of reappearing under its raw prompt.
  return rows.filter(row => sources[row.id]?.kind === 'run').map(row => {
    const found = sources[row.id]
    const source = found?.kind === 'run' ? found : undefined
    const thread: MobileThread = {
      id: row.id, unread: row.unread,
      name: row.title || nameOf(source, row.prompt, row.agentName),
      status: mobileThreadStatus(row.status),
      by: row.agentName,
      harness: row.harness,
      device: row.deviceId ? { id: row.deviceId, name: row.deviceName ?? '', kind: machineKind({ name: row.deviceName, platform: row.platform, kind: row.deviceKind }) } : null,
      createdAt: row.createdAt.toISOString(),
      finishedAt: row.finishedAt?.toISOString() ?? null,
      group: threadGroup({ id: row.id, status: row.status, issueId: source?.issue?.id ?? null, createdAt: row.createdAt.toISOString(), outcome: row.outcome }, source?.issue ? tasks.get(source.issue.id) : undefined),
      attempts: 1,
    }
    return { thread, status: row.status, issue: source?.issue ?? null, pullRequests: source?.pullRequests ?? [], task: source?.issue ? tasks.get(source.issue.id) : undefined, outcome: row.outcome }
  })
}

/** The person's threads from the last 30 days, newest first, and their machines with whether each is online (R-24). */
export async function mobileThreads(userId: string, limit = 60, homeScopeToken?: string, workspaceId?: string | null): Promise<{ threads: MobileThread[]; devices: { id: string; name: string; kind: MachineKind; online: boolean }[]; live: ListLiveRead }> {
  const [threads, machines] = await Promise.all([
    runRows(userId, and(sql`${agentRuns.createdAt} > now() - ${runHistoryWindow}`,
      workspaceId === undefined ? undefined : workspaceId ? eq(agentRuns.workspaceId, workspaceId) : sql`false`), limit).then(listed),
    // A task's own cloud sandbox is not one of the person's machines (Alex, 2026-11-01).
    db.select({ id: devices.id, name: devices.name, platform: devices.platform, kind: devices.kind, sessionOpenedAt: devices.sessionOpenedAt, sessionClosedAt: devices.sessionClosedAt }).from(devices)
      .where(and(eq(devices.ownerId, userId), isNull(devices.removedAt), notThreadMachineDevice)),
  ])
  const presence = deviceOnlineStates(machines)
  // The ticket already resolved the actual personal home in the workspace DB.
  // Verify it after this fresh owned-device read; expiry cannot be renewed by a slow read.
  const config = liveGatewayConfig(runtimeEnv()), issuedAt = Date.now()
  const scope = config && homeScopeToken ? readHomeScopeProof(homeScopeToken, userId, config.secret, issuedAt) : null
  const live: ListLiveRead = { ownerId: userId, workspaceId: scope?.workspaceId ?? null }
  if (machines.length) {
    const observed = machines.map((device): PresenceDevice => [device.id, presence.get(device.id) ?? false, 0])
    live.presence = scope && config ? devicePresenceGrant(scope, observed, config.secret, issuedAt, scope.expiresAt) : null
  }
  return {
    threads, live,
    devices: machines.map(device => ({
      id: device.id, name: device.name, kind: machineKind(device),
      online: presence.get(device.id) ?? false,
    })),
  }
}

/** One of the person's threads, for its page. */
export async function mobileThread(userId: string, runId: string): Promise<MobileThread | null> {
  return (await threadRows(userId, eq(agentRuns.id, runId), 1))[0] ?? null
}

export type MobilePullRequest = { url: string; number: number; title: string; group: PrGroup }
export type MobileSchedule = { id: string; title: string; status: 'active' | 'paused'; nextAt: string | null }
export type MobileArtifact = { id: string; title: string; kind: 'markdown' | 'html'; version: number; updatedAt: string }

/**
 * A bot's page (docs/design/mobile.md, 资料): its threads, the pull requests
 * of the tasks they worked on, its scheduled tasks, its 资料库 (what those
 * threads handed over) and the person's 置顶 / 通知 for it, as the web's right
 * panel shows them. The Coordinator is one of the bots: its threads carry its bot row's id.
 */
export async function mobileBot(userId: string, workspaceId: string, botId: string): Promise<{ threads: MobileThread[]; pullRequests: MobilePullRequest[]; schedules: MobileSchedule[]; library: MobileArtifact[]; pinned: boolean; muted: boolean }> {
  // An MCP client's runs are the Coordinator's too, but its page lists only the threads it dispatched, as before.
  const own = and(eq(agentRuns.botId, botId), eq(agentRuns.workspaceId, workspaceId), sql`${agentRuns.source} IS DISTINCT FROM 'mcp'`)
  const [rows, schedules] = await Promise.all([
    runRows(userId, own, 60),
    pool.query<{ id: string; title: string; status: 'active' | 'paused'; next_at: Date | null }>(
      `SELECT id, definition->>'title' AS title, status, next_at FROM user_schedules
       WHERE owner_id=$1 AND workspace_id=$2::uuid AND bot_id=$3::uuid AND status IN ('active','paused')
       ORDER BY next_at ASC NULLS LAST LIMIT 50`, [userId, workspaceId, botId]),
  ])
  // 资料库: what its threads handed over, newest first; and the person's 置顶 / 通知 for this chat.
  const runIds = rows.map(row => row.thread.id)
  const [library, preference] = await Promise.all([
    runIds.length ? pool.query<{ id: string; title: string; kind: 'markdown' | 'html'; version: number; updated_at: Date }>(
      `SELECT id, title, kind, "latestVersion" AS version, "updatedAt" AS updated_at FROM artifacts
       WHERE "userId"=$1 AND "runId" = ANY($2::uuid[]) ORDER BY "updatedAt" DESC LIMIT 30`, [userId, runIds]) : { rows: [] },
    pool.query<{ pinned: boolean; muted: boolean }>('SELECT pinned, muted FROM chat_preferences WHERE "userId"=$1 AND "chatKey"=$2', [userId, botId]),
  ])
  // A PR's own title when it was published with one, else its task's.
  const titles = new Map(rows.flatMap(row => row.pullRequests.map(pr => [pr.url, pr.title ?? row.issue?.title ?? ''] as const)))
  const pullRequests = pullRequestsOf(
    rows.map(row => ({ id: row.thread.id, status: row.status, issueId: row.issue?.id ?? null })),
    [...new Map(rows.flatMap(row => row.issue ? [[row.issue.id, { id: row.issue.id, metadata: { pullRequests: row.pullRequests } }] as const] : [])).values()],
  ).map(row => ({ url: row.url, number: row.number, title: titles.get(row.url) ?? '', group: row.group }))
  return {
    threads: listed(rows),
    pullRequests,
    schedules: schedules.rows.map(row => ({ id: row.id, title: row.title, status: row.status, nextAt: row.next_at?.toISOString() ?? null })),
    library: library.rows.map(row => ({ id: row.id, title: row.title, kind: row.kind, version: row.version, updatedAt: row.updated_at.toISOString() })),
    pinned: preference.rows[0]?.pinned ?? await pinnedByDefault(userId, botId),
    muted: preference.rows[0]?.muted ?? false,
  }
}
