import { createHash } from 'node:crypto'
import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import type { PresenceDevice } from '@mikka/protocol/live-presence'
import { ActionFailureError } from '@/lib/action-error'
import { auth } from '@/lib/auth'
import { gatewayConfig } from '@/lib/builtin-gateway/config'
import type { ConversationTarget } from '@/lib/conversation-directory-input'
import type { ConversationOrganizationChange } from '@/lib/conversation-organization'
import { db } from '@/lib/db'
import { withDatabaseOperation } from '@/lib/db/egress-sample'
import { queryVersionWithExpiry } from '@/lib/db/query-version'
import { agents, agentRuns, bots, conversationReads, devices, issues, type RunOutcome, type RunStatus } from '@/lib/db/schema'
import { deviceOnlineStates, deviceSessionOpen } from '@/lib/device-presence'
import { enterprisePrincipal, type EnterprisePrincipal } from '@/lib/enterprise/principal'
import { runtimeEnv } from '@/lib/env/server'
import type { IssuePullRequest } from '@/lib/issue-metadata'
import { threadName } from '@/lib/issue-threads'
import { issueVisibility } from '@/lib/issue-visibility'
import { changedListIds, listPositionKey, unchangedList, type ListPosition } from '@/lib/list-poll'
import { ownerListRead } from '@/lib/live/list-read-server'
import { withDevicePresence } from '@/lib/live/presence-read'
import { beginWorkspaceListRead } from '@/lib/live/revision-read'
import { runAgentName, runBotId, runBotName, runTaskPrompt } from '@/lib/run-bot-name'
import { readCompactRunFailure, runFailureBrief, type CompactRunFailure } from '@/lib/run-failure-projection'
import { headers } from '@/lib/server-runtime/headers'
import { threadTitle } from '@/lib/short-title'
import { singleFlight } from '@/lib/single-flight'
import { runAwaitingApproval, runHistoryWindow } from '@/lib/task-state-query'
import { replyLine } from '@/lib/thread-groups'
import { joinThreadRead, threadUnread } from '@/lib/thread-reads'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { loadWorkspaceContext } from '@/lib/workspace-access'

/** The newest run on each issue, for the right column's 我的任务 groups (MIK-38). */
export interface TaskRun {
  issueId: string
  /** The newest run on the issue: a notification opens it beside its task (R-82). */
  runId: string
  issueTitle: string
  /** The Agent running the newest thread (Claude Code, Codex): the desktop notification's line (R-78). */
  agentName: string
  status: RunStatus
  /** How it came out once it ended, as the decision model judged it; null while running or not judged yet (R-52). */
  outcome: RunOutcome | null
  failureDetails?: CompactRunFailure | null
  /** The Bot that owns the task's newest thread, with its own bloub look (R-25); null for the Coordinator's own work. */
  bot: { id: string; name: string; color: string; shape: string } | null
  /** The coding agents (harnesses) of the task's threads, newest first: the board card's agent marks. */
  harnesses: string[]
}

/** A thread: one run, newest first. Its name comes from its task, else its prompt. */
export interface Thread {
  unread?: boolean
  pauseReason?: 'human_control' | 'quota_exhausted' | null
  stopReason?: string | null
  awaitingApproval?: boolean
  threadReplacedBy?: string | null
  id: string
  /** The bot that started it; null when the Coordinator dispatched it to an agent. */
  botId: string | null
  /** 'mcp' when an MCP client dispatched it: not the Coordinator's, though it has no bot either. */
  source: 'mcp' | null
  /** The Bot that dispatched it; the Agent running it is `harness` (R-78). */
  agentName: string
  issueId: string | null
  prompt: string
  /** The conversation's own stored short title, once it has one (threadTitle reads it first). */
  title?: string | null
  status: RunStatus
  createdAt: string
  updatedAt: string
  /** The opening of the agent's last reply on one plain line; null before it says anything (and for runs from before it was stored). */
  lastReply: string | null
  /** When that reply was last written; with updatedAt, the row's last activity. */
  lastReplyAt: string | null
  /** How it came out once it ended, as the decision model judged it; null while running or not judged yet (R-52). */
  outcome: RunOutcome | null
  failureDetails?: CompactRunFailure | null
  pullState?: IssuePullRequest['state'] | null
  /** The coding agent running it (claude_code, codex…); its mark is the thread's icon (R-78). */
  harness: string | null
  waitingFor?: { deviceId: string; deviceName: string; deviceType: 'laptop' | 'server'; harness: string }
}

export async function readTaskRunsImpl() {
  const session = await auth.api.getSession({ headers: await headers() })
  if (!session?.user) throw new ActionFailureError('authRequired')
  const context = await loadWorkspaceContext(undefined, session.user)
  const visibility = await issueVisibility(session.user, false, context.workspace.id, db, { withTeamLinks: false })
  const observedAt = Date.now()
  const begun = await beginWorkspaceListRead(session.user.id, context.workspace.id, ['task_run_list'])
  // A run whose device went offline is retried (or lands in 等你) by the minute
  // run-recovery cron (sweepExpiredRunLeases), not by this poll.
  const latest = db.selectDistinctOn([agentRuns.issueId], {
    // A thread's name: its task's short title while the task keeps the title it was written from (lib/short-title.ts).
    issueId: agentRuns.issueId, runId: agentRuns.id, issueTitle: sql<string>`${issues.title}`.as('issueTitle'),
    // The conversation's own stored title and the opening of what it was asked: the run is named by threadTitle below.
    conversationTitle: agentRuns.title, asked: sql<string>`left(${runTaskPrompt}, 200)`.as('asked'), agentName: runAgentName.as('agentName'),
    status: agentRuns.status, outcome: agentRuns.outcome, failureDetails: runFailureBrief.as('failureDetails'),
    botId: runBotId.as('botId'),
    expiresAt: sql<Date | null>`(select min(r."createdAt")+${runHistoryWindow} from agent_runs r where r."issueId"=${agentRuns.issueId} and r."userId"=${agentRuns.userId} and r."workspaceId"=${agentRuns.workspaceId} and r."createdAt">now()-${runHistoryWindow})`.as('expiresAt'),
    harnesses: sql<string[]>`array(select a.harness from agent_runs r join agents a on a.id=r."agentId" where r."issueId"=${agentRuns.issueId} and r."userId"=${agentRuns.userId} and r."workspaceId"=${agentRuns.workspaceId} and r."createdAt" > now() - ${runHistoryWindow} group by a.harness order by max(r."createdAt") desc)`.as('harnesses'),
  }).from(agentRuns).innerJoin(agents, eq(agents.id, agentRuns.agentId)).innerJoin(issues, eq(issues.id, agentRuns.issueId))
    .where(and(eq(agentRuns.userId, session.user.id), eq(agentRuns.workspaceId, context.workspace.id), visibility.predicate, isNotNull(agentRuns.issueId), isNull(agentRuns.deletedAt), sql`${agentRuns.createdAt} > now() - ${runHistoryWindow}`))
    .orderBy(agentRuns.issueId, desc(agentRuns.createdAt), desc(agentRuns.id)).limit(200).as('latest_task_runs')
  // Select the same 200 issues first. Bot decoration is a one-to-one join in
  // this database; a missing or foreign bot cannot remove or duplicate a task.
  const rows = await db.select({
    issueId: latest.issueId, runId: latest.runId, issueTitle: latest.issueTitle, conversationTitle: latest.conversationTitle, asked: latest.asked, agentName: latest.agentName,
    status: latest.status, outcome: latest.outcome, failureDetails: latest.failureDetails, expiresAt: latest.expiresAt, harnesses: latest.harnesses,
    bot: { id: bots.id, name: bots.name, color: bots.color, shape: bots.shape },
  }).from(latest).leftJoin(bots, and(eq(bots.id, latest.botId), eq(bots.ownerId, session.user.id), eq(bots.workspaceId, context.workspace.id))).orderBy(latest.issueId)
  const live = await ownerListRead(session.user.id, rows.map(row => row.expiresAt), observedAt, begun)
  // `issueTitle` names the run where a list or a notification names it: the conversation's one short title (decision
  // 2026-11-13-1405), its stored one first, never the task's full title. The field keeps its name for released clients.
  const items: TaskRun[] = rows.map(({ expiresAt: _expiresAt, conversationTitle: stored, asked, ...row }) => ({ ...row,
    issueTitle: threadTitle({ title: stored, name: threadName(asked ?? '', ''), issue: { title: row.issueTitle } }),
    failureDetails: readCompactRunFailure(row.failureDetails), issueId: row.issueId! }))
  // Delayed notification clicks need the workspace that authorized these rows.
  return { items, workspaceId: context.workspace.id, live }
}

export async function readThreadsImpl(known?: string, previous?: ListPosition[]) {
  return withDatabaseOperation('/actions/threads/poll', async () => {
    const session = await auth.api.getSession({ headers: await headers() })
    if (!session?.user) throw new ActionFailureError('authRequired')
    const context = await loadWorkspaceContext(undefined, session.user)
    const observedAt = Date.now()
    const begun = await beginWorkspaceListRead(session.user.id, context.workspace.id, ['thread_list'])
    // Only queued local work can show "waiting for device". Presence is the
    // device session (lib/device-session.ts); the live channel watches it.
    const queuedDevices = gatewayConfig()
      ? await db.selectDistinct({ id: devices.id, sessionOpenedAt: devices.sessionOpenedAt, sessionClosedAt: devices.sessionClosedAt }).from(devices)
        .innerJoin(agentRuns, eq(agentRuns.deviceId, devices.id))
        .where(and(eq(agentRuns.userId, session.user.id), eq(agentRuns.workspaceId, context.workspace.id), eq(devices.ownerId, session.user.id),
          eq(devices.kind, 'local'), eq(devices.enabled, true), eq(agentRuns.status, 'queued'),
          sql`${agentRuns.createdAt} > now() - ${runHistoryWindow}`))
      : []
    const presence = deviceOnlineStates(queuedDevices)
    const presenceDevices = queuedDevices.map((device): PresenceDevice => [device.id, presence.get(device.id) ?? false, 0])
    // Hash the visible waiting state, so only a session change invalidates it.
    const waitingForDevice = sql<boolean>`${devices.kind}='local' and ${agentRuns.status}='queued' and
      (${devices.enabled} is false or not ${deviceSessionOpen})`
    const snapshot = db.select({
      unread: threadUnread.as('unread'),
      id: agentRuns.id, botId: agentRuns.botId, agentName: runBotName.as('agentName'), issueId: agentRuns.issueId, prompt: sql<string>`left(${runTaskPrompt}, 200)`.as('prompt'), title: agentRuns.title,
      status: agentRuns.status, createdAt: agentRuns.createdAt, updatedAt: agentRuns.updatedAt,
      lastReply: agentRuns.lastReply, lastReplyAt: agentRuns.lastReplyAt, source: agentRuns.source,
      deviceId: sql<string | null>`case when ${waitingForDevice} then ${devices.id} end`.as('deviceId'),
      deviceName: sql<string | null>`case when ${waitingForDevice} then ${devices.name} end`.as('deviceName'),
      deviceType: sql<'laptop' | 'server' | null>`case when ${waitingForDevice} then ${devices.deviceType} end`.as('deviceType'),
      waitingForDevice: waitingForDevice.as('waitingForDevice'),
      pullState: sql<IssuePullRequest['state'] | null>`(select p."pullRequest"->>'state' from run_publications p
        join issues i on i.id=p."issueId" and i."workspaceId"=${agentRuns.workspaceId} and i."ownershipState"='bound'
        where p."runId"=${agentRuns.id} and p."userId"=${agentRuns.userId} and p."issueId"=${agentRuns.issueId}
          and p.status='published' and p."pullRequest"->>'state' in ('open','draft','merged','closed')
          and coalesce(i.content->'attrs'->'mikka',i.content->'attrs'->'orvilo')->>'deletedAt' is null
          and mikka_resource_acl_allowed('account',${session.user.id},i."workspaceId",'task',i.id,'canReadContent'))`.as('pullState'),
      harness: sql<string>`coalesce(${agentRuns.agentDefinition}->>'harness', ${agents.harness})`.as('harness'),
      outcome: agentRuns.outcome, failureDetails: runFailureBrief.as('failureDetails'),
      pauseReason: agentRuns.pauseReason, stopReason: agentRuns.stopReason, awaitingApproval: runAwaitingApproval.as('awaitingApproval'), threadReplacedBy: agentRuns.threadReplacedBy,
    }).from(agentRuns).innerJoin(agents, eq(agents.id, agentRuns.agentId)).leftJoin(devices, eq(devices.id, agentRuns.deviceId))
      .leftJoin(conversationReads, joinThreadRead(session.user.id))
      .where(and(eq(agentRuns.userId, session.user.id), eq(agentRuns.workspaceId, context.workspace.id), isNull(agentRuns.deletedAt), sql`${agentRuns.createdAt} > now() - ${runHistoryWindow}`))
      .orderBy(desc(sql`greatest(${agentRuns.lastReplyAt}, ${agentRuns.updatedAt})`), desc(agentRuns.createdAt), desc(agentRuns.id)).limit(200)
    const signature = await queryVersionWithExpiry(snapshot, sql`min(snapshot."createdAt")+${runHistoryWindow}`)
    const version = createHash('sha256').update(JSON.stringify([session.user.id, context.workspace.id, signature.version])).digest('hex').slice(0, 32)
    const visible = snapshot.as('thread_list_expiry')
    const live = withDevicePresence(await ownerListRead(session.user.id, [signature.expiresAt], observedAt, begun), presenceDevices, runtimeEnv(), observedAt)
    const presenceFallback = false
    if (known === version) return { ...unchangedList(version), live, presenceFallback }
    const manifest = await db.select({ id: visible.id, version: sql<string>`md5(to_jsonb(thread_list_expiry)::text)` }).from(visible)
      .orderBy(desc(sql`greatest(${visible.lastReplyAt}, ${visible.updatedAt})`), desc(visible.createdAt), desc(visible.id))
    const positions = manifest.map(row => ({ id: row.id, version: createHash('sha256').update(`${session.user.id}:${row.version}`).digest('hex').slice(0, 32) }))
    return singleFlight(['/actions/threads/poll', session.user.id, context.workspace.id, version, known ?? null, listPositionKey(previous), JSON.stringify(positions)], async () => {
      const changedIds = changedListIds(positions, previous)
      const rows = changedIds.length ? await db.select().from(visible).where(inArray(visible.id, changedIds))
        .orderBy(desc(sql`greatest(${visible.lastReplyAt}, ${visible.updatedAt})`), desc(visible.createdAt), desc(visible.id)) : []
      const items: Thread[] = rows.map(({ deviceId, deviceName, deviceType, waitingForDevice, harness, ...row }) => ({
        ...(waitingForDevice && deviceId && deviceName !== null && deviceType
          ? { waitingFor: { deviceId, deviceName, deviceType, harness } } : {}),
        ...row, failureDetails: readCompactRunFailure(row.failureDetails), harness: harness ?? null, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
        lastReply: replyLine(row.lastReply), lastReplyAt: row.lastReplyAt?.toISOString() ?? null,
      }))
      return { version, items, positions, ...(previous ? { delta: true as const } : {}), live, presenceFallback }
    })
  })
}

export async function conversationActor() {
  const session = await auth.api.getSession({ headers: await headers() })
  if (!session?.user) throw new ActionFailureError('authRequired')
  const context = await loadWorkspaceContext(undefined, session.user)
  const principal = (session.user as { [enterprisePrincipal]?: EnterprisePrincipal })[enterprisePrincipal]
  const reader = {
    ...session.user,
    [tokenWorkspace]: context.workspace.id,
    ...(principal ? { [enterprisePrincipal]: principal } : {}),
  }
  return { ownerId: session.user.id, reader, workspaceId: context.workspace.id }
}

export async function organizeTarget(target: ConversationTarget, { ownerId, workspaceId }: Awaited<ReturnType<typeof conversationActor>>, change?: ConversationOrganizationChange) {
  const { pool } = await import('@/lib/db')
  const { resolveConversationTarget, standaloneOrganization } = await import('@/lib/standalone-chat-controls')
  const resolved = await resolveConversationTarget(pool, target, ownerId, workspaceId)
  if (!resolved) return null
  if (resolved.kind === 'chat') {
    const state = await standaloneOrganization(pool, resolved.id, ownerId, workspaceId, change)
    if (change && state) await (await import('@/lib/live/lists')).groupListChanged(pool, resolved.id)
    return state
  }
  const { conversationOrganization } = await import('@/lib/conversation-organization')
  const state = await conversationOrganization(pool, ownerId, workspaceId, resolved.id, change)
  if (change && state) await (await import('@/lib/live/lists')).runListChanged(pool, resolved.id)
  return state
}

/** Every run of the thread's chain, so each list that shows one of them reads again. */
export async function threadListsChanged(runIds: readonly string[]) {
  const { pool } = await import('@/lib/db')
  const { runListChanged } = await import('@/lib/live/lists')
  for (const id of runIds) await runListChanged(pool, id)
}

export async function chainRunIds(ownerId: string, workspaceId: string, runId: string) {
  const { pool } = await import('@/lib/db')
  const chain = await (await import('@/lib/thread-lifecycle-owner')).readOwnedThread(pool, { ownerId, workspaceId, runId })
  return chain?.attempts.map(attempt => attempt.runId) ?? []
}
