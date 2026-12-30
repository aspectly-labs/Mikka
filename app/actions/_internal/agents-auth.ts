import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm'
import type { SelectResult } from 'drizzle-orm/query-builders/select.types'
import { z } from 'zod'
import type { HarnessInfo } from '@mikka/protocol/harness'
import type { PresenceDevice } from '@mikka/protocol/live-presence'
import type { RunFailure } from '@mikka/protocol/run-failure'
import type { SystemEventData } from '@mikka/protocol/slash-commands'
import { localCliModels } from '@/lib/model-order-plan'
import { readThreadRunIds } from '@/lib/threads/read'
import { ActionFailureError } from '@/lib/action-error'
import { actingContext } from '@/lib/activity-actor'
import { actAs, requireUser } from '@/lib/acting-user'
import { auth } from '@/lib/auth'
import { db, pool } from '@/lib/db'
import { agents, agentRuns, deviceRepos, devices, users, type SupportedHarness } from '@/lib/db/schema'
import { workspaceMembers } from '@/lib/db/workspace-schema'
import { desktopHumanSessionId } from '@/lib/desktop-rpc/session'
import { deviceOnlineStates } from '@/lib/device-presence'
import { devicePresenceView, type PresenceReason } from '@/lib/device-scheduling'
import { enterprisePrincipal } from '@/lib/enterprise/principal'
import { requireIssueAccessWithoutBody } from '@/lib/issue-access'
import type { ThreadQuestionAnswer } from '@/lib/issue-run-conversation'
import type { ThreadQuestionDeadline } from '@/lib/issue-thread-questions'
import { canReadThread, type IssueThread } from '@/lib/issue-threads'
import { runAgentName, runBotId, runBotName, threadNameLines } from '@/lib/run-bot-name'
import { headers } from '@/lib/server-runtime/headers'
import { ownerThreadTitle } from '@/lib/tenant-data/work-thread-state'
import type { ThreadChunkCursor } from '@/lib/thread-chunks'
import type { ThreadHistoryPage } from '@/lib/thread-history'
import type { ThreadModelChoice } from '@/lib/thread-model-choice'
import type { threadReadReceipts } from '@/lib/thread-reads'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { loadWorkspaceContext } from '@/lib/workspace-access'
import { workspaceDb } from '@/lib/workspace-db'

interface DeviceRepoView {
  id: string
  repoPath: string
  baseBranch: string | null
  verifyCommand: string | null
}

export interface DeviceView {
  id: string
  name: string
  description?: string | null
  deviceType: 'laptop' | 'server'
  hostname: string | null
  platform: string | null
  arch: string | null
  harnesses: (HarnessInfo & { localModels?: ReturnType<typeof localCliModels> })[]
  online: boolean
  presenceReason?: PresenceReason
  offlineDays?: number | null
  /** 参与调度 (decision 2026-11-02-1400): off, Mikka never sends this device a run. */
  enabled: boolean
  lastSeenAt: Date | null
  repos: DeviceRepoView[]
}

export interface AgentView {
  id: string
  name: string
  description: string
  instructions: string
  harness: SupportedHarness
  deviceId: string | null
  deviceName: string | null
}

export interface IssueThreadDetail {
  readReceipts?: Awaited<ReturnType<typeof threadReadReceipts>>
  delivery?: import('@/lib/thread-delivery').ThreadDeliveryView
  /** Authorized scopes for every attempt; browser state never guesses them. */
  live?: { viewerId?: string; runs: import('@/lib/live/panels').ThreadLiveReference[]; issueWorkspaceId: string | null; questionDeadline: ThreadQuestionDeadline | null; revisions?: Record<string, number> }
  /** The owner sees the stop deadline too, so a reload does not reset the timeout. */
  thread: IssueThread & { inputRequests?: import('@mikka/protocol/device').NativeQuestion[]; issueId: string | null; factoryTaskId: string | null; factoryFlow?: import('@/lib/factory/thread-turn').ThreadFactoryFlow; failureDetails: RunFailure | null; prompt: string; hasInstructions?: true; stopRequestedAt: Date | null; replyAvailable: boolean; retryAvailable: boolean; feedbackEligible: boolean; error: string | null; quota: import('@/lib/run-quota-view').ThreadQuotaView | null }
  historyPage?: ThreadHistoryPage
  messageUpdates?: IssueThreadDetail['messages']
  chunks: import('@/lib/thread-history-read').HistoryChunk[]
  messages: { id: string; sourceRunId?: string | null; editable?: boolean; submissionId?: string; systemEvent?: SystemEventData; text: string; at: Date; author: string; image: string | null; mine: boolean; answer?: ThreadQuestionAnswer }[]
  chunkCursor: ThreadChunkCursor | null
  chunksAppend: boolean
  promptOmitted?: true
  context?: import('@/lib/context-usage').ContextUsage
  composerModel?: import('@/lib/context-usage').ContextUsage['composerModel']
  plan?: import('@/lib/thread-plan').ThreadPlanItem[] | null
  goal?: import('@/lib/thread-goal-view').ThreadGoalView
  goalActions?: { start: boolean; resume: boolean; claude?: true }
  runtimeCommands?: import('@mikka/protocol/slash-commands').AvailableCommandsChunkData | null
  planAvailable?: boolean
  codexPlanEnabled?: boolean
}

export type GoalActionTarget = { issueId: string | null; runId: string; goalId: string; expectedOwnerId: string; expectedWorkspaceId: string }

export type ThreadMessageInput = {
  expectedLatestRunId?: string
  runId: string
  text: string
  requestId?: string
  modelChoice?: ThreadModelChoice
  delivery?: import('@/lib/thread-delivery').ThreadDeliveryMode
  expectedOwnerId?: string
  expectedWorkspaceId?: string
  expectedCodexPlan?: boolean
  sendAsText?: boolean
  goal?: { tokenBudget: number | null }
}

export type ThreadMessageResult = {
  runId: string
  continued: boolean
  blocked?: {
    command: string
    originalText: string
    validCommands: string[]
    reason: 'dangerous_passthrough' | 'terminal_only' | 'host_owned'
  }
}

export async function requireThreadMembers(userId: string, runId: string) {
  const chain = await readThreadRunIds(pool, userId, runId)
  if (!chain) throw new ActionFailureError('runNotFound')
  return { ...chain, latestRunId: chain.runIds.at(-1)! }
}

export const getUserId = async () => (await requireUser()).id

export async function getWorkspaceReader(verified?: Awaited<ReturnType<typeof requireThreadHumanSession>>) {
  const session = verified ?? await auth.api.getSession({ headers: await headers() })
  if (!session?.user) throw new ActionFailureError('authRequired')
  const context = await loadWorkspaceContext(undefined, session.user)
  return { id: session.user.id, [tokenWorkspace]: context.workspace.id, [enterprisePrincipal]: { kind: 'session' as const, sessionId: session.session.id } }
}

export async function linkedThread(ownerId: string, workspaceId: string, threadId: string) {
  const { readOwnedThread } = await import('@/lib/thread-lifecycle-owner')
  return readOwnedThread(pool, { ownerId, workspaceId, threadId })
}

export async function withOwnWorkspaceRun<T>(runId: string, work: (userId: string, target: string) => Promise<T>): Promise<T> {
  const reader = await getWorkspaceReader()
  if (!z.uuid().safeParse(runId).success) throw new ActionFailureError('runNotFound')
  const [run] = await db.select({ id: agentRuns.id }).from(agentRuns).where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, reader.id), eq(agentRuns.workspaceId, reader[tokenWorkspace]))).limit(1)
  const target = run?.id ?? (await linkedThread(reader.id, reader[tokenWorkspace], runId))?.latestRunId
  if (!target) throw new ActionFailureError('runNotFound')
  return actAs(reader, () => work(reader.id, target))
}

export async function readDevices(userId: string) {
  const rows = await db.select({
    id: devices.id, name: devices.name, description: devices.description, deviceType: devices.deviceType, hostname: devices.hostname, platform: devices.platform, arch: devices.arch,
    harnesses: devices.harnesses, lastSeenAt: devices.lastSeenAt, enabled: devices.enabled,
    sessionOpenedAt: devices.sessionOpenedAt, sessionClosedAt: devices.sessionClosedAt,
  }).from(devices).where(and(eq(devices.ownerId, userId), eq(devices.kind, 'local'), isNull(devices.removedAt))).orderBy(desc(devices.lastSeenAt))
  const repos = rows.length
    ? await db.select({
      id: deviceRepos.id, deviceId: deviceRepos.deviceId, repoPath: deviceRepos.repoPath, baseBranch: deviceRepos.baseBranch, verifyCommand: deviceRepos.verifyCommand,
    }).from(deviceRepos).where(inArray(deviceRepos.deviceId, rows.map(row => row.id)))
    : []
  const observedAt = Date.now()
  const presence = deviceOnlineStates(rows)
  const views: DeviceView[] = rows.map(device => ({
    id: device.id, name: device.name, description: device.description, deviceType: device.deviceType, hostname: device.hostname, platform: device.platform, arch: device.arch,
    harnesses: device.harnesses.map(info => info.localCli
      ? { ...info, localModels: localCliModels([info], info.harness) }
      : info),
    lastSeenAt: device.lastSeenAt, enabled: device.enabled,
    online: presence.get(device.id) ?? false,
    ...devicePresenceView(device.lastSeenAt, presence.get(device.id) ?? false, observedAt),
    repos: repos.filter(repo => repo.deviceId === device.id).map(repo => ({
      id: repo.id, repoPath: repo.repoPath, baseBranch: repo.baseBranch, verifyCommand: repo.verifyCommand,
    })),
  }))
  const presenceDevices = rows.map((device): PresenceDevice => [device.id, presence.get(device.id) ?? false, 0])
  return { devices: views, observedAt, presenceDevices }
}

export async function readAgents(userId: string): Promise<AgentView[]> {
  return db.select({
    id: agents.id, name: runAgentName, description: agents.description, instructions: agents.instructions,
    harness: agents.harness, deviceId: agents.deviceId, deviceName: devices.name,
  }).from(agents).leftJoin(devices, eq(devices.id, agents.deviceId))
    .where(and(eq(agents.userId, userId), sql`not exists (select 1 from bot_cloud_runtimes bcr where bcr."agentId" = ${agents.id})`)).orderBy(asc(agents.name))
}

/** Who currently collaborates on the issue (R-26): they see that its threads exist. */
export async function issueThreadAccess(issueId: string) {
  const { issue, user } = await requireIssueAccessWithoutBody(issueId)
  if (!issue.workspaceId) throw new ActionFailureError('issueNotFound')
  const members = await workspaceDb.select({ id: workspaceMembers.userId }).from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, issue.workspaceId), eq(workspaceMembers.status, 'active')))
  return { issue, user, memberIds: new Set(members.map(member => member.id)) }
}

export const threadColumns = {
  id: agentRuns.id, issueId: agentRuns.issueId, userId: agentRuns.userId, workspaceId: agentRuns.workspaceId, agentId: agentRuns.agentId, status: agentRuns.status, title: ownerThreadTitle, prompt: agentRuns.prompt, promptTaskStart: agentRuns.promptTaskStart, promptTaskLength: agentRuns.promptTaskLength,
  // Only the report's summary: runSummaryText reads nothing else of it.
  sessionId: agentRuns.sessionId, deviceRepoId: agentRuns.deviceRepoId, failureDetails: agentRuns.failureDetails, report: sql<Record<string, unknown> | null>`case when jsonb_typeof(${agentRuns.report}) = 'object' then jsonb_build_object('summary', ${agentRuns.report}->'summary') end`, error: agentRuns.error, createdAt: agentRuns.createdAt, finishedAt: agentRuns.finishedAt,
  agentName: runBotName, harness: agents.harness, ownerName: users.name, stopRequestedAt: agentRuns.stopRequestedAt, pauseReason: agentRuns.pauseReason, outcome: agentRuns.outcome, kind: agentRuns.kind, threadRelation: agentRuns.threadRelation, tags: agentRuns.tags, folder: agentRuns.folder,
  botId: sql<string | null>`(select b.id from bots b where b.id = ${runBotId})`, startedAt: agentRuns.startedAt,
  botColor: sql<string | null>`(select b.color from bots b where b.id = ${runBotId})`, botShape: sql<string | null>`(select b.shape from bots b where b.id = ${runBotId})`,
  // Who did the stretch (lib/issue-threads.ts threadProfile): the frozen Profile's public summary and its current mark.
  profile: sql<unknown>`case when ${agentRuns.agentDefinition}->'agentProfile' is null then null else jsonb_build_object(
    'profileId',${agentRuns.agentDefinition}->'agentProfile'->'profileId','name',${agentRuns.agentDefinition}->'agentProfile'->'name',
    'roles',${agentRuns.agentDefinition}->'agentProfile'->'definition'->'roles','description',${agentRuns.agentDefinition}->'agentProfile'->'definition'->'description',
    'icon',(select p.icon from factory_agent_profiles p where p.id::text=${agentRuns.agentDefinition}->'agentProfile'->>'profileId' and p."ownerId"=${agentRuns.userId}),
    'color',(select p.color from factory_agent_profiles p where p.id::text=${agentRuns.agentDefinition}->'agentProfile'->>'profileId' and p."ownerId"=${agentRuns.userId})) end`,
}

// A read after a cursor: the client holds the run's prompt (immutable), so only what names the thread is read.
export const threadCursorColumns = { ...threadColumns, prompt: sql<string>`coalesce(${threadNameLines}, '')` }

// Read-only location and changes need authority, not conversation content.
// Group turns publish execution status without creating a work conversation.
export const workThreadRun = and(isNotNull(agentRuns.threadId), ne(agentRuns.kind, 'group_chat'))
export const threadIdentityColumns = { id: agentRuns.id, userId: agentRuns.userId, workspaceId: agentRuns.workspaceId }

const { title: _title, prompt: _prompt, promptTaskStart: _promptTaskStart, promptTaskLength: _promptTaskLength, sessionId: _sessionId, deviceRepoId: _deviceRepoId, report: _report, error: _error, ...restThreadListColumns } = threadColumns
export const threadListColumns = restThreadListColumns

type ThreadColumns = typeof threadColumns | typeof threadCursorColumns | typeof threadIdentityColumns
type ReadableThreadResult<T extends ThreadColumns> = {
  row: SelectResult<T, 'partial', { agent_runs: 'not-null'; agents: 'not-null'; user: 'nullable' }>
  user: { id: string }
  issue: Awaited<ReturnType<typeof issueThreadAccess>>['issue'] | null
}
export type ThreadFullRow = ReadableThreadResult<typeof threadColumns>['row']

async function readableThreadSelect(issueId: string, runId: string, columns: ThreadColumns): Promise<ReadableThreadResult<ThreadColumns>> {
  const access = await issueThreadAccess(issueId)
  if (!z.uuid().safeParse(runId).success) throw new ActionFailureError('runNotFound')
  const select = (id: string) => db.select(columns).from(agentRuns).innerJoin(agents, eq(agents.id, agentRuns.agentId)).leftJoin(users, eq(users.id, agentRuns.userId))
    .where(and(workThreadRun, eq(agentRuns.id, id), eq(agentRuns.issueId, access.issue.id), eq(agentRuns.workspaceId, access.issue.workspaceId!))).limit(1)
  let [row] = await select(runId)
  if (!row) {
    const chain = await linkedThread(access.user.id, access.issue.workspaceId!, runId)
    if (chain) [row] = await select(chain.rootRunId)
  }
  if (!row || !canReadThread(row.userId, access.user.id, access.memberIds)) throw new ActionFailureError('runNotFound')
  return { row, user: access.user, issue: access.issue }
}

/** Issue reads require current membership and ownership. Standalone reads bind the
 * same owner and workspace in the query, including when resolving a linked run. */
export function readableThread<T extends ThreadColumns>(issueId: string | null, runId: string, columns: T, reader?: Awaited<ReturnType<typeof getWorkspaceReader>>): Promise<ReadableThreadResult<T>>
export async function readableThread(issueId: string | null, runId: string, columns: ThreadColumns, reader?: Awaited<ReturnType<typeof getWorkspaceReader>>): Promise<ReadableThreadResult<ThreadColumns>> {
  if (issueId !== null) return readableThreadSelect(issueId, runId, columns)
  const user = reader ?? await getWorkspaceReader()
  if (!z.uuid().safeParse(runId).success) throw new ActionFailureError('runNotFound')
  const lookup = (id: string) => db.select({ id: agentRuns.id, issueId: agentRuns.issueId }).from(agentRuns).where(and(workThreadRun, eq(agentRuns.id, id))).limit(1)
  let [binding] = await lookup(runId)
  if (!binding) {
    const chain = await linkedThread(user.id, user[tokenWorkspace], runId)
    if (chain) [binding] = await lookup(chain.rootRunId)
  }
  if (!binding) throw new ActionFailureError('runNotFound')
  if (binding.issueId) {
    try {
      return await readableThreadSelect(binding.issueId, binding.id, columns)
    } catch (error) {
      if (error instanceof ActionFailureError && error.code === 'issueNotFound') throw new ActionFailureError('runNotFound', undefined, undefined, { cause: error })
      throw error
    }
  }
  const [row] = await db.select(columns)
    .from(agentRuns).innerJoin(agents, eq(agents.id, agentRuns.agentId)).leftJoin(users, eq(users.id, agentRuns.userId))
    .where(and(workThreadRun, eq(agentRuns.id, binding.id), eq(agentRuns.userId, user.id), eq(agentRuns.workspaceId, user[tokenWorkspace]), isNull(agentRuns.issueId))).limit(1)
  if (!row) throw new ActionFailureError('runNotFound')
  return { row, user, issue: null }
}

/** Something a person says in a running thread; the daemon delivers it to the agent. */
export async function requireThreadHumanSession(userId = actingContext.getStore()?.userId, mismatch: 'authRequired' | 'runNotFound' = 'authRequired') {
  const requestHeaders = await headers()
  if (!desktopHumanSessionId() && (requestHeaders.has('authorization') || !requestHeaders.get('cookie')))
    throw new ActionFailureError('authRequired')
  const session = await auth.api.getSession({ headers: requestHeaders, query: { disableCookieCache: true } })
  if (!session?.user || !session.session?.id || (userId !== undefined && session.user.id !== userId)) throw new ActionFailureError(mismatch)
  return session
}

/** #2940 item 6: the review actor for this session — the same shape the git HTTP routes build. */
export async function threadReviewActor() {
  const { getApiSession } = await import('@/lib/api-auth')
  const session = await getApiSession({ headers: await headers(), query: { disableCookieCache: true } })
  if (!session?.user) throw new ActionFailureError('authRequired')
  const context = await loadWorkspaceContext(undefined, session.user)
  return { userId: session.user.id, workspaceId: context.workspace.id, credential: session.tokenId
    ? { kind: 'pat' as const, id: session.tokenId }
    : { kind: 'session' as const, id: session.session.id } }
}
