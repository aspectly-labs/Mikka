'use server'

import { and, desc, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { actAs } from '@/lib/acting-user'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { THREAD_PULL_PAGE_SIZE } from '@/lib/thread-pull-limits'
import { ActionFailureError, runAction } from '@/lib/action-error'
import type { ActionResult } from '@/lib/action-result'
import { requestRunStop } from '@/lib/agent-runs'
import { cacheReadAction } from '@/lib/cache-read-action'
import { db, pool } from '@/lib/db'
import { withDatabaseOperation } from '@/lib/db/egress-sample'
import { agents, agentRuns, users } from '@/lib/db/schema'
import { issueDeviceToken } from '@/lib/device-link'
import { enqueueDeviceCommand, type DeviceCommandKind } from '@/lib/device-management'
import { removeOwnedDevice, renameOwnedDevice, setOwnedDeviceDescription, setOwnedDeviceEnabled } from '@/lib/device-removal'
import { runtimeEnv } from '@/lib/env/server'
import { factoryEventId } from '@/lib/factory/event-id'
import { withFreshSession } from '@/lib/fresh-session'
import { issueThreadListText } from '@/lib/issue-thread-list-projection'
import { ISSUE_THREAD_LIMIT, projectIssueThreads, withRunChain, type IssueThread } from '@/lib/issue-threads'
import { withDevicePresence } from '@/lib/live/presence-read'
import { listIssueRunChains, readRunChain, readRunChainCheckpoint } from '@/lib/threads/read'
import { listSshHosts } from '@/lib/ssh'
import type { ThreadChangesResult } from '@/lib/thread-changes'
import type { ThreadChunkCursor } from '@/lib/thread-chunks'
import type { ThreadHistoryInput, ThreadHistoryPosition } from '@/lib/thread-history'
import {
  getUserId, getWorkspaceReader, linkedThread, requireThreadHumanSession, isReadOnlyForHuman, issueThreadAccess, readAgents, readDevices,
  readHumanControlTarget, readableThread, threadColumns, threadIdentityColumns, threadListColumns,
  threadReviewActor, withOwnWorkspaceRun,
  type AgentView, type DeviceRepoView, type DeviceView, type GoalActionTarget, type IssueThreadDetail,
  type SendIssueThreadMessageInput, type SendIssueThreadMessageResult, type SshHostView,
} from './_internal/agents-auth'
import {
  decodeCheckpointDiff, readContextUsage, readIssueThreadImpl, readOlderIssueThreadImpl,
  readThreadIssueImpl, readThreadSummaryImpl, threadQuestions,
} from './_internal/agents-thread-read'
import {
  executeBtwThreadMessage, executeChangeQueuedThreadReply, executeClearThreadGoal, executeCompactThread,
  executeCreateThreadReplyVersion, executePauseThreadGoal, executeResumeThreadGoal,
  executeSendIssueThreadMessage, executeSetThreadCodexPlan, type OriginalSessionQuestion,
} from './_internal/agents-thread-write'
import {
  closeThreadBrowserImpl, closeThreadTerminalImpl, deleteThreadEnvVarImpl, getReferencePreviewImpl,
  getThreadCommandsImpl, getThreadContinuationModelsImpl, getThreadGitHistoryImpl, getThreadGitStatusImpl,
  getThreadGitTurnDiffImpl, getThreadGitTurnsImpl, getThreadNameImpl, getThreadReplyVersionsImpl,
  listThreadEnvVarsImpl, listThreadGitCheckpointsImpl, listThreadReviewSessionsImpl, openThreadBrowserImpl,
  openThreadTerminalImpl, retryAllQuotaPausedRunsImpl, setThreadEnvVarImpl, withOwnerThreadMachine,
} from './_internal/agents-workspace'

export type { AgentView, DeviceRepoView, DeviceView, IssueThreadDetail, SshHostView }

const readChain = (userId: string, runId: string) => readRunChain(pool, userId, runId)

async function readRootOrg(rootRunId: string, userId: string) {
  const { rows: [rootOrg] } = await pool.query<{ tags: string[] | null; folder: string | null }>(
    `SELECT tags, folder FROM agent_runs WHERE id=$1 AND "userId"=$2`,
    [rootRunId, userId],
  )
  return rootOrg
}

async function isSubagentRoot(rootRunId: string, userId: string): Promise<boolean> {
  const { rows: [root] } = await pool.query<{ subagent: boolean }>(
    `SELECT ("threadRelation"='subagent') AS subagent FROM agent_runs WHERE id=$1 AND "userId"=$2`,
    [rootRunId, userId],
  )
  return Boolean(root?.subagent)
}

async function assertHumanWritableThread(userId: string, row: { id: string; issueId: string | null; kind?: string | null; threadRelation?: string | null }) {
  if (isReadOnlyForHuman(null, row)) throw new ActionFailureError('threadCannotContinue')
  const chain = await readRunChain(pool, userId, row.id)
  if (chain && chain.rootRunId !== row.id && await isSubagentRoot(chain.rootRunId, userId)) throw new ActionFailureError('threadCannotContinue')
  const targetRunId = chain?.latestRunId ?? row.id
  const target = await readHumanControlTarget(targetRunId, userId, row.issueId)
  if (isReadOnlyForHuman(target, row)) throw new ActionFailureError('threadCannotContinue')
  return chain?.attempts.find(attempt => attempt.runId === targetRunId)
}

async function originalSessionRetry(userId: string, runId: string, issueId: string) {
  const requestId = factoryEventId('question-owner-retry', runId)
  const eventId = factoryEventId('question-recover', requestId)
  const { rows: [question] } = await pool.query<OriginalSessionQuestion>(`SELECT q.id AS "questionId",q.revision AS "questionRevision",
    q.status AS "questionStatus",q."continuationRunId",q."originRunId",q."originSessionId",t."botId",t.status AS "taskStatus",r.status AS "runStatus",
    jsonb_build_object('taskId',t.id,'issueId',t."issueId",'attemptId',t."attemptId",'candidateId',t."candidateId",'revision',t.revision) AS binding,
    e.request AS "recoveryRequest"
    FROM factory_questions q JOIN factory_tasks t ON t.id=q."taskId" AND t."userId"=$1
    JOIN agent_runs r ON r.id=$2 AND r."userId"=$1 AND r."issueId"=$3
    LEFT JOIN factory_events e ON e."taskId"=t.id AND e."eventId"=$4 AND e.request->>'kind'='question_recover'
      AND e.request->>'userId'=$1 AND e.request->'input'->>'expectedFailedRunId'=r.id::text
      AND e.request->'input'->'reference'->>'questionId'=q.id::text
    WHERE q."userId"=$1 AND q."issueId"=$3 AND t."issueId"=$3
      AND r."questionContinuation"->>'requireSessionResume'='true'
      AND (q."continuationRunId"=r.id OR e."eventId" IS NOT NULL OR q.id::text=r."questionContinuation"->>'questionId')`, [userId, runId, issueId, eventId])
  return { requestId, question }
}

async function refuseUnavailableReferences(userId: string, runId: string, text: string) {
  const { messageReferences } = await import('@/lib/composer-references')
  if (!messageReferences(text).length) return
  const { rows: [run] } = await pool.query<{ workspaceId: string | null }>('SELECT "workspaceId" FROM agent_runs WHERE id=$1 AND "userId"=$2', [runId, userId])
  if (!run?.workspaceId) throw new ActionFailureError('runNotFound')
  const { unavailableReferences } = await import('@/lib/message-references')
  if ((await unavailableReferences({ userId, workspaceId: run.workspaceId }, text)).length) throw new ActionFailureError('referenceBroken')
}

async function threadGitScope(issueId: string | null, runId: string) {
  const { row, user } = await readableThread(issueId, runId, threadIdentityColumns)
  if (row.userId !== user.id) return null
  const { rows: [meta] } = await pool.query<{ deviceRepoId: string | null }>('SELECT "deviceRepoId" FROM agent_runs WHERE id=$1', [row.id])
  if (!meta?.deviceRepoId) return null
  return { actor: await threadReviewActor(), runId: row.id, repoId: meta.deviceRepoId }
}

async function readOwnerChainRunIds(issueId: string | null, runId: string) {
  const { row, user } = await readableThread(issueId, runId, threadIdentityColumns)
  if (row.userId !== user.id) return null
  const chain = await readRunChain(pool, row.userId, row.id)
  return { row, user, runIds: chain ? chain.attempts.map(attempt => attempt.runId) : [row.id] }
}

async function readIssueThreads(issueId: string) {
  const { issue, user, teamId, memberIds } = await issueThreadAccess(issueId)
  const result = (threads: IssueThread[]) => ({ threads, issue, user, teamId })
  if (!memberIds.has(user.id)) return result([])
  const chains = await listIssueRunChains(pool, issue.id, [...memberIds], ISSUE_THREAD_LIMIT)
  if (!chains.length) return result([])
  const rows = await db.select({ ...threadListColumns, ...issueThreadListText(user.id) }).from(agentRuns).innerJoin(agents, eq(agents.id, agentRuns.agentId)).leftJoin(users, eq(users.id, agentRuns.userId))
    .where(and(eq(agentRuns.issueId, issue.id), eq(agentRuns.workspaceId, issue.workspaceId!), inArray(agentRuns.userId, [...memberIds]), inArray(agentRuns.id, chains.map(chain => chain.rootRunId))))
    .orderBy(desc(agentRuns.createdAt), desc(agentRuns.id)).limit(ISSUE_THREAD_LIMIT)
  const byRoot = new Map(chains.map(chain => [chain.rootRunId, chain]))
  return result((await threadQuestions(projectIssueThreads(rows, issue.id, user.id, memberIds).map(thread => withRunChain(thread, byRoot.get(thread.id))), user.id)).threads)
}

export async function listDevices(): Promise<DeviceView[]> { return (await readDevices(await getUserId())).devices }

export async function pollDevices() {
  const userId = await getUserId()
  const { devices: items, observedAt, presenceDevices } = await readDevices(userId)
  const { ownerListRead } = await import('@/lib/live/list-read-server')
  return { devices: items, live: withDevicePresence(await ownerListRead(userId, [], observedAt), presenceDevices, runtimeEnv(), observedAt), presenceFallback: false }
}

async function createDeviceTokenBody(input: { name: string }): Promise<ActionResult<{ token: string }>> {
  return runAction(async () => {
    const userId = await getUserId()
    const parsed = z.object({ name: z.string().trim().max(60) }).safeParse(input)
    return parsed.success ? { token: await issueDeviceToken(userId, parsed.data.name) } : { error: 'deviceNameTooLong' }
  })
}
export async function createDeviceToken(...args: Parameters<typeof createDeviceTokenBody>) { return withFreshSession(() => createDeviceTokenBody(...args)) }

export async function setDeviceEnabled(input: { deviceId: string; enabled: boolean }): Promise<ActionResult<{ success: true }>> {
  return runAction(async () => {
    const userId = await getUserId()
    const parsed = z.object({ deviceId: z.uuid(), enabled: z.boolean() }).safeParse(input)
    return parsed.success ? setOwnedDeviceEnabled(userId, parsed.data.deviceId, parsed.data.enabled) : { error: 'deviceNotFound' }
  })
}
export async function renameDevice(id: string, name: string): Promise<ActionResult<{ id: string; name: string }>> { return runAction(async () => renameOwnedDevice(await getUserId(), id, name)) }
export async function setDeviceDescription(id: string, description: string): Promise<ActionResult<{ id: string; description: string | null }>> { return runAction(async () => setOwnedDeviceDescription(await getUserId(), id, description)) }
export async function removeDevice(id: string): Promise<ActionResult<{ id: string; revokedTokens: number; uninstall: 'queued' | 'not_possible' }>> { return runAction(async () => removeOwnedDevice(await getUserId(), id)) }
export async function listLocalSshHosts(): Promise<SshHostView[]> { await getUserId(); return listSshHosts() }
export async function listAgents(): Promise<AgentView[]> { return readAgents(await getUserId()) }
export async function listIssueThreads(issueId: string): Promise<IssueThread[]> { return withDatabaseOperation('/actions/threads/issue-list', async () => (await readIssueThreads(issueId)).threads) }

export async function pollIssueThreads(issueId: string, includeTaskWork = false, activityCursor?: { version?: string; positions?: import('@/lib/list-poll').ListPosition[]; paged?: boolean }) {
  return withDatabaseOperation('/actions/threads/issue-list', async () => {
    const { threads, issue, user, teamId } = await readIssueThreads(issueId)
    const [{ documentLiveWorkspace }, { workspacePool }] = await Promise.all([import('@/lib/live/panels'), import('@/lib/workspace-db')])
    const workspaceId = await documentLiveWorkspace(pool, workspacePool, issue.id, user.id)
    const work = includeTaskWork && issue.workspaceId ? await (await import('@/lib/task-work-read')).readTaskWork(user, issue.workspaceId, issue.id) : null
    const snapshot = { threads, live: { workspaceId }, work }
    if (!includeTaskWork) return snapshot
    const { listIssueConnections } = await import('@/app/actions/issue-operations')
    const connections = await listIssueConnections(issue.id)
    const { pollIssueVersionSummaries, pollIssueActivityPage } = await import('@/app/actions/issues')
    const activity = activityCursor?.paged ? await pollIssueActivityPage(issue.id, activityCursor.version) : await pollIssueVersionSummaries(issue.id, activityCursor?.version, activityCursor?.positions)
    if (activity.error) throw new ActionFailureError(activity.error)
    if (activity.viewerId !== user.id) throw new ActionFailureError('issueNotFound')
    return { ...snapshot, teamId, connections, activity: activity.snapshot, viewerId: user.id }
  })
}
export type IssueWorkSnapshot = Extract<Awaited<ReturnType<typeof pollIssueThreads>>, { viewerId: string }>

export async function pollTaskDetail(issueId: string, known?: string, activityCursor?: { version?: string; positions?: import('@/lib/list-poll').ListPosition[]; paged?: boolean }) {
  return cacheReadAction(async () => {
    const { pollIssue } = await import('@/app/actions/issues')
    const document = await pollIssue(issueId, known)
    if (document.error) throw new ActionFailureError(document.error)
    const work = await pollIssueThreads(issueId, true, activityCursor)
    if (!('activity' in work) || work.viewerId !== document.viewerId) throw new ActionFailureError('issueNotFound')
    return { ...document, taskWork: work }
  })
}

export async function findThreadIssue(runId: string): Promise<{ issueId: string | null } | null> { return withDatabaseOperation('/actions/threads/find-issue', () => readThreadIssueImpl(runId)) }
export async function getThreadMachine(issueId: string | null, runId: string): Promise<import('@/lib/thread-machine').ThreadMachine | null> {
  return withDatabaseOperation('/actions/threads/machine', async () => {
    const owned = await readOwnerChainRunIds(issueId, runId)
    return owned ? (await import('@/lib/thread-machine-view')).readThreadMachine(pool, owned.user.id, owned.runIds.slice(-THREAD_PULL_PAGE_SIZE)) : null
  })
}
export async function getThreadSummary(issueId: string | null, runId: string) { return withDatabaseOperation('/actions/threads/summary', () => readThreadSummaryImpl(issueId, runId, readChain)) }
export async function getIssueThreadContext(issueId: string | null, runId: string) {
  return withDatabaseOperation('/actions/threads/context', async () => {
    const { row } = await readableThread(issueId, runId, threadIdentityColumns)
    const chain = await readRunChain(pool, row.userId, row.id)
    return readContextUsage(chain?.attempts.map(attempt => attempt.runId) ?? [row.id], row.id, chain?.latestRunId ?? row.id)
  })
}
export async function getOlderIssueThread(issueId: string | null, runId: string, before: ThreadHistoryPosition) { return withDatabaseOperation('/actions/threads/history', () => readOlderIssueThreadImpl(issueId, runId, before, readChain)) }
export async function getIssueThread(issueId: string | null, runId: string, after?: ThreadChunkCursor | ThreadHistoryInput | null): Promise<IssueThreadDetail> {
  return withDatabaseOperation('/actions/threads/detail', () => readIssueThreadImpl({ readChain, readRootOrg, isSubagentRoot }, issueId, runId, after))
}
export async function getThreadInstructions(issueId: string | null, runId: string): Promise<string> {
  return withDatabaseOperation('/actions/threads/instructions', async () => {
    const { row } = await readableThread(issueId, runId, threadIdentityColumns)
    return (await db.select({ prompt: agentRuns.prompt }).from(agentRuns).where(eq(agentRuns.id, row.id)).limit(1))[0]?.prompt ?? ''
  })
}
export async function getThreadChanges(issueId: string | null, runId: string): Promise<ThreadChangesResult> {
  return withDatabaseOperation('/actions/threads/changes', async () => {
    const { row } = await readableThread(issueId, runId, threadIdentityColumns)
    const { runIds, checkpoint } = await readRunChainCheckpoint(pool, row.userId, row.id)
    return decodeCheckpointDiff(checkpoint, async () => (await pool.query<{ url: string }>(
      `SELECT "pullRequest"->>'url' AS url FROM run_publications WHERE "runId"=ANY($1::uuid[]) AND "pullRequest"->>'url' IS NOT NULL ORDER BY "updatedAt" DESC LIMIT 1`, [runIds])).rows[0])
  })
}
export async function getThreadTurnChanges(issueId: string | null, runId: string, turnRunId: string): Promise<ThreadChangesResult> {
  return withDatabaseOperation('/actions/threads/turn-changes', async () => {
    const { row } = await readableThread(issueId, runId, threadIdentityColumns)
    const chain = await readRunChain(pool, row.userId, row.id)
    if (!chain || !chain.attempts.some(attempt => attempt.runId === turnRunId)) return { state: 'none' }
    const { rows: [checkpoint] } = await pool.query<{ patch: Buffer | null; unavailableReason: string | null }>(
      'SELECT patch,"unavailableReason" FROM run_checkpoints WHERE "runId"=$1 AND "userId"=$2', [turnRunId, row.userId])
    return decodeCheckpointDiff(checkpoint, async () => (await pool.query<{ url: string }>(
      `SELECT "pullRequest"->>'url' AS url FROM run_publications WHERE "runId"=$1 AND "pullRequest"->>'url' IS NOT NULL ORDER BY "updatedAt" DESC LIMIT 1`, [turnRunId])).rows[0])
  })
}

export async function sendIssueThreadMessage(input: SendIssueThreadMessageInput): Promise<SendIssueThreadMessageResult> {
  return executeSendIssueThreadMessage({ assertWritable: assertHumanWritableThread, readOriginalSessionRetry: originalSessionRetry, refuseUnavailableReferences }, input)
}
export async function getReferencePreview(input: { issueId: string | null; runId: string; references: import('@/lib/thread-references-server').ThreadReference[] }) { return getReferencePreviewImpl(input) }
export async function btwIssueThreadMessage(input: { issueId: string | null; runId: string; text: string; fromMessageId?: string | null }) { return executeBtwThreadMessage(assertHumanWritableThread, readChain, input) }
export async function getThreadContextStats(input: { issueId: string | null; runId: string }) {
  const { row, user } = await readableThread(input.issueId, input.runId, threadColumns)
  if (row.userId !== user.id) throw new ActionFailureError('runNotFound')
  const chain = await readRunChain(pool, user.id, row.id)
  return { usage: await readContextUsage(chain?.attempts.map(a => a.runId) ?? [row.id], chain?.rootRunId ?? row.id, chain?.latestRunId ?? row.id) }
}
export async function compactThread(input: { issueId: string | null; runId: string; instructions?: string }) { return executeCompactThread(assertHumanWritableThread, input) }
export async function getThreadCommands(input: { issueId: string | null; runId: string }) { return getThreadCommandsImpl(input) }
export async function getThreadMachineOptions(input: { issueId: string | null; runId: string }) {
  const { row, user } = await readableThread(input.issueId, input.runId, threadColumns)
  if (row.userId !== user.id) throw new ActionFailureError('runNotFound')
  const [{ DEFAULT_MACHINE_SIZE, filterMachineSizeOptionsByPlan, selectableMachineSizeOptions, isMachineSize }, { taskMachinePlanLimit }] = await Promise.all([
    import('@/lib/cloud-computer/machine-pricing'), import('@/lib/cloud-computer/task-provider-admission')])
  const options = filterMachineSizeOptionsByPlan(selectableMachineSizeOptions(), row.workspaceId ? await taskMachinePlanLimit(row.workspaceId) : undefined)
  const chain = await readRunChain(pool, user.id, row.id)
  const rootId = chain?.rootRunId ?? row.id, latestId = chain?.latestRunId ?? row.id
  const { rows } = await pool.query<{ id: string; preferred: string | null }>(
    `SELECT id, "agentDefinition"->>'preferredMachineSize' AS preferred FROM agent_runs WHERE id = ANY($1::uuid[]) AND "userId"=$2`,
    [[...new Set([latestId, rootId])], user.id])
  const chosen = rows.find(r => r.id === latestId)?.preferred ?? rows.find(r => r.id === rootId)?.preferred
  const preferred = chosen && isMachineSize(chosen) ? chosen : DEFAULT_MACHINE_SIZE
  return { current: options.length > 0 && !options.some(option => option.id === preferred) ? options[options.length - 1]!.id : preferred, options }
}
export async function setThreadMachineSize(input: { issueId: string | null; runId: string; machineSize: string }) {
  const { SELECTABLE_MACHINE_SIZES, filterMachineSizeOptionsByPlan, selectableMachineSizeOptions } = await import('@/lib/cloud-computer/machine-pricing')
  if (!(SELECTABLE_MACHINE_SIZES as readonly string[]).includes(input.machineSize)) throw new ActionFailureError('validationGeneric')
  const { row, user } = await readableThread(input.issueId, input.runId, threadColumns)
  if (row.userId !== user.id) throw new ActionFailureError('runNotFound')
  await assertHumanWritableThread(user.id, row)
  if (row.workspaceId) {
    const allowed = filterMachineSizeOptionsByPlan(selectableMachineSizeOptions(), await (await import('@/lib/cloud-computer/task-provider-admission')).taskMachinePlanLimit(row.workspaceId))
    if (!allowed.some(option => option.id === input.machineSize)) throw new ActionFailureError('validationGeneric')
  }
  const chain = await readRunChain(pool, user.id, row.id)
  const rootId = chain?.rootRunId ?? row.id, latestId = chain?.latestRunId ?? row.id
  await pool.query(
    `UPDATE agent_runs SET "agentDefinition" = jsonb_set(coalesce("agentDefinition", '{}'::jsonb), '{preferredMachineSize}', to_jsonb($2::text), true), "updatedAt"=now()
     WHERE id = ANY($1::uuid[]) AND "userId"=$3`, [[...new Set([rootId, latestId])], input.machineSize, user.id])
  const { runChanged } = await import('@/lib/live/panels')
  await runChanged(pool, rootId)
  if (latestId !== rootId) await runChanged(pool, latestId)
  return { machineSize: input.machineSize }
}
export async function setThreadCodexPlan(input: { issueId: string | null; runId: string; enabled: boolean }) { return executeSetThreadCodexPlan(assertHumanWritableThread, input) }
export async function listThreadEnvVars(input: { issueId: string | null; runId: string }) { return listThreadEnvVarsImpl(readChain, input) }
export async function setThreadEnvVar(input: { issueId: string | null; runId: string; name: string; value: string }) { return setThreadEnvVarImpl(readChain, input) }
export async function deleteThreadEnvVar(input: { issueId: string | null; runId: string; name: string }) { return deleteThreadEnvVarImpl(readChain, input) }
export async function mentionThreadBot(input: { issueId: string | null; runId: string; botId: string; text: string }) {
  const text = z.string().trim().min(1).max(10_000).safeParse(input.text), botId = z.uuid().safeParse(input.botId)
  if (!text.success || !botId.success) throw new ActionFailureError('validationGeneric')
  const { row, user } = await readableThread(input.issueId, input.runId, threadColumns)
  if (row.userId !== user.id || !row.workspaceId) throw new ActionFailureError('runNotFound')
  const { rows: [bot] } = await pool.query<{ id: string; ownerId: string }>(`SELECT id,"ownerId" FROM bots WHERE id=$1 AND "workspaceId"=$2`, [botId.data, row.workspaceId])
  if (!bot || !await (await import('@/lib/resource-access/store')).resourceActionAllowed(db, user.id, { kind: 'bot', id: bot.id, workspaceId: row.workspaceId }, 'canSteer'))
    throw new ActionFailureError('botNotFound')
  const { rows: [inserted] } = await pool.query<{ id: string }>(
    `INSERT INTO coordinator_events (id,"userId","botId",kind,"dedupeKey",payload,tier)
     VALUES ($1,$2,$3,'run_report',$4,$5,'result') ON CONFLICT ("dedupeKey") DO NOTHING RETURNING id`,
    [crypto.randomUUID(), bot.ownerId, bot.id, `mention:${user.id}:${bot.id}:${row.id}:${crypto.randomUUID()}`,
      JSON.stringify({ text: text.data, source: 'peer', from: { kind: 'user', id: user.id }, threadRunId: row.id })])
  if (inserted) await (await import('@/lib/coordinator/wake')).wakeCoordinator(bot.ownerId)
  return { dispatched: true, eventId: inserted?.id ?? null }
}

export async function pauseThreadGoal(input: GoalActionTarget) { return executePauseThreadGoal(assertHumanWritableThread, input) }
export async function resumeThreadGoal(input: GoalActionTarget & { requestId: string }) { return executeResumeThreadGoal(assertHumanWritableThread, input) }
export async function clearThreadGoal(input: GoalActionTarget) { return executeClearThreadGoal(assertHumanWritableThread, input) }
export async function sendIssueThreadReply(input: SendIssueThreadMessageInput): Promise<ActionResult<{ sent: true } & SendIssueThreadMessageResult>> {
  return runAction(async () => ({ sent: true as const, ...await sendIssueThreadMessage(input) }))
}
export async function createThreadReplyVersion(input: { issueId: string | null; runId: string; change: import('@/lib/thread-reply-versions').ReplyVersionInput }) {
  return executeCreateThreadReplyVersion(assertHumanWritableThread, input)
}
export async function getThreadReplyVersions(issueId: string | null, runId: string) { return getThreadReplyVersionsImpl(issueId, runId) }
export async function changeQueuedThreadReply(input: { issueId: string | null; runId: string; messageId: string; action: 'cancel' | 'sendNow' | 'edit'; text?: string }) { return executeChangeQueuedThreadReply(input) }
export async function getThreadContinuationModels(issueId: string, runId: string) { return getThreadContinuationModelsImpl(issueId, runId) }
export async function listSubagentRuns(runId: string) { return (await import('@/lib/subagent-runs')).listSubagentRuns(await getWorkspaceReader(), runId) }
export async function getThreadName(runId: string): Promise<string | null> { return getThreadNameImpl(runId) }

export async function listThreadReviewSessions(issueId: string | null, runId: string) { return withDatabaseOperation('/actions/threads/review-sessions', () => listThreadReviewSessionsImpl(issueId, runId)) }
export async function openThreadTerminal(issueId: string | null, runId: string, input?: { name?: string }) { return withDatabaseOperation('/actions/threads/terminal/open', () => openThreadTerminalImpl(issueId, runId, input)) }
export async function closeThreadTerminal(issueId: string | null, runId: string, input: { id: string; name?: string }) { return withDatabaseOperation('/actions/threads/terminal/close', () => closeThreadTerminalImpl(issueId, runId, input)) }
export async function openThreadBrowser(issueId: string | null, runId: string, input?: { port?: number }) { return withDatabaseOperation('/actions/threads/browser/open', () => openThreadBrowserImpl(issueId, runId, input)) }
export async function closeThreadBrowser(issueId: string | null, runId: string, input: { id: string }) { return withDatabaseOperation('/actions/threads/browser/close', () => closeThreadBrowserImpl(issueId, runId, input)) }

export async function listThreadUploads(issueId: string | null, runId: string) {
  return withDatabaseOperation('/actions/threads/uploads', async () => { const owned = await readOwnerChainRunIds(issueId, runId); return owned ? (await import('@/lib/thread-workspace')).listThreadUploads(pool, owned.user.id, owned.runIds.slice(-THREAD_PULL_PAGE_SIZE)) : null })
}
export async function getThreadUploadDownloadUrl(issueId: string | null, runId: string, fileId: string) {
  return withDatabaseOperation('/actions/threads/uploads/download', async () => { const owned = await readOwnerChainRunIds(issueId, runId); return owned ? (await import('@/lib/thread-workspace')).threadUploadDownloadUrl(pool, owned.user.id, owned.runIds, fileId) : null })
}
export async function listThreadChangedFiles(issueId: string | null, runId: string) {
  return withDatabaseOperation('/actions/threads/changed-files', async () => { const owned = await readOwnerChainRunIds(issueId, runId); return owned ? (await import('@/lib/thread-workspace')).listThreadChangedFiles(pool, owned.user.id, owned.row.workspaceId ?? null, owned.runIds) : null })
}
export async function getThreadMachineDetail(issueId: string | null, runId: string) {
  return withDatabaseOperation('/actions/threads/machine-detail', () => withOwnerThreadMachine(issueId, runId, async (user, row) => (await import('@/lib/thread-workspace')).getThreadMachineDetail(pool, user.id, row.workspaceId ?? null, row.id)))
}
export async function rerunThreadMachineSetup(issueId: string | null, runId: string) {
  return withDatabaseOperation('/actions/threads/machine-setup', () => withOwnerThreadMachine(issueId, runId, async (user, row) => (await import('@/lib/thread-workspace')).rerunThreadMachineSetup(pool, user.id, row.workspaceId ?? null, row.id)))
}
export async function pauseOrResumeThreadMachine(issueId: string | null, runId: string, action: 'pause' | 'resume') {
  return withDatabaseOperation('/actions/threads/machine-state', () => withOwnerThreadMachine(issueId, runId, async (user, row) => (await import('@/lib/cloud-computer/thread-machines')).threadMachineAction(pool, { userId: user.id, workspaceId: row.workspaceId ?? '' } as never, row.id, action)))
}
export async function setThreadMachineKeepAwake(issueId: string | null, runId: string, keepAwake: boolean) {
  return withDatabaseOperation('/actions/threads/machine-keep-awake', () => withOwnerThreadMachine(issueId, runId, async (user, row) => (await import('@/lib/thread-workspace')).setThreadMachineKeepAwake(pool, user.id, row.workspaceId ?? null, row.id, keepAwake)))
}
export async function moveThreadToTarget(issueId: string | null, runId: string, target: { deviceId: string | 'cloud' }) {
  return withDatabaseOperation('/actions/threads/move', () => withOwnerThreadMachine(issueId, runId, async (user, row) => (await import('@/lib/thread-lifecycle')).moveThread(user, row.id, target)))
}
export async function retryAllQuotaPausedRuns(): Promise<{ runId: string; retried: boolean }[]> { return retryAllQuotaPausedRunsImpl() }
export async function listThreadPulls(issueId: string | null, runId: string) {
  return withDatabaseOperation('/actions/threads/pulls', async () => {
    const owned = await readOwnerChainRunIds(issueId, runId)
    if (!owned) return null
    const pulls = await import('@/lib/thread-pulls')
    await pulls.drainThreadPullMergeIntents(pool, owned.user.id, owned.runIds)
    return pulls.listThreadPulls(pool, owned.user.id, owned.runIds)
  })
}
export async function setThreadPullMergeWhenReady(issueId: string | null, runId: string, input: { repo: string; number: number; headSha: string; enabled: boolean; confirmFailedChecks?: boolean }) {
  return withDatabaseOperation('/actions/threads/pulls/merge-intent', async () => {
    const { row, user } = await readableThread(issueId, runId, threadIdentityColumns)
    if (row.userId !== user.id) return null
    const { rows: [meta] } = await pool.query<{ issueId: string | null; workspaceId: string | null }>('SELECT "issueId","workspaceId" FROM agent_runs WHERE id=$1', [row.id])
    const pulls = await import('@/lib/thread-pulls')
    const state = await pulls.setThreadPullMergeIntent(pool, user.id, meta?.workspaceId ?? null, meta?.issueId ?? null, row.id, input)
    let outcome: { outcome: string; code: string | null } | null = null
    if (state === 'armed') {
      const chain = await readRunChain(pool, row.userId, row.id)
      const runIds = chain ? chain.attempts.map(attempt => attempt.runId) : [row.id]
      outcome = (await pulls.drainThreadPullMergeIntents(pool, user.id, runIds)).findLast(entry => entry.repo === input.repo && entry.number === input.number) ?? null
    }
    return { state, outcome }
  })
}
export async function syncThreadPullMerges(issueId: string | null, runId: string) {
  return withDatabaseOperation('/actions/threads/pulls/merge-sync', async () => { const owned = await readOwnerChainRunIds(issueId, runId); return owned ? (await import('@/lib/thread-pulls')).drainThreadPullMergeIntents(pool, owned.user.id, owned.runIds.slice(-THREAD_PULL_PAGE_SIZE)) : null })
}

export async function getThreadGitStatus(issueId: string | null, runId: string) { return withDatabaseOperation('/actions/threads/git-status', async () => getThreadGitStatusImpl(await threadGitScope(issueId, runId))) }
export async function getThreadGitHistory(issueId: string | null, runId: string, input?: { cursor?: string; limit?: number }) { return withDatabaseOperation('/actions/threads/git-history', async () => getThreadGitHistoryImpl(await threadGitScope(issueId, runId), input)) }
export async function getThreadGitTurns(issueId: string | null, runId: string) { return withDatabaseOperation('/actions/threads/git-turns', async () => getThreadGitTurnsImpl(await threadGitScope(issueId, runId))) }
export async function getThreadGitTurnDiff(issueId: string | null, runId: string, input: { turnRunId?: string; live?: boolean; cursor?: string; limit?: number }) { return withDatabaseOperation('/actions/threads/git-turn-diff', async () => getThreadGitTurnDiffImpl(await threadGitScope(issueId, runId), readChain, input)) }
export async function listThreadGitCheckpoints(issueId: string | null, runId: string) { return withDatabaseOperation('/actions/threads/git-checkpoints', async () => listThreadGitCheckpointsImpl(await threadGitScope(issueId, runId))) }

export async function startThread(input: import('@/lib/threads/standalone-input').StartThreadInput) {
  const reader = await getWorkspaceReader()
  await requireThreadHumanSession(reader.id)
  const { startStandaloneThread } = await import('@/lib/threads/standalone')
  return actAs(reader, () => startStandaloneThread(reader, reader[tokenWorkspace], input))
}

type ThreadReplyInput = Omit<SendIssueThreadMessageInput, 'issueId' | 'runId'> & { threadId: string }

export async function replyToThread({ threadId, ...reply }: ThreadReplyInput) {
  return runAction(async () => {
    const reader = await getWorkspaceReader()
    const chain = await linkedThread(reader.id, reader[tokenWorkspace], threadId)
    if (!chain) throw new ActionFailureError('runNotFound')
    const { threadReplyTarget } = await import('@/lib/thread-submission')
    const runId = await threadReplyTarget(pool, reader.id, chain, reply.requestId)
    const result = await sendIssueThreadMessage({ ...reply, issueId: null, runId })
    return { sent: true as const, ...result }
  })
}

export async function stopThread({ threadId, expectedLatestRunId }: { threadId: string; expectedLatestRunId: string }) {
  const reader = await getWorkspaceReader()
  const chain = await linkedThread(reader.id, reader[tokenWorkspace], threadId)
  if (!chain) throw new ActionFailureError('runNotFound')
  if (chain.latestRunId !== expectedLatestRunId.toLowerCase()) throw new ActionFailureError('threadReplaced')
  return actAs(reader, () => requestRunStop(reader.id, chain.latestRunId, 'exact'))
}

export async function stopRun(runId: string): Promise<{ stoppedRunIds: string[] }> { return withOwnWorkspaceRun(runId, requestRunStop) }
export async function resumeQuotaPausedRunOnApiKey(runId: string): Promise<{ runId: string }> { return withOwnWorkspaceRun(runId, async (userId, target) => (await import('@/lib/run-quota')).resumeQuotaPausedRunOnApiKey(userId, target)) }
export async function retryQuotaPausedRun(runId: string): Promise<{ runId: string }> { return withOwnWorkspaceRun(runId, async (userId, target) => (await import('@/lib/run-quota')).retryQuotaPausedRun(userId, target)) }
export async function resumeQuotaPausedRunOnCredits(runId: string, model: string): Promise<{ runId: string }> { return withOwnWorkspaceRun(runId, async (userId, target) => (await import('@/lib/run-quota')).resumeQuotaPausedRunOnCredits(userId, target, model)) }
export async function resumeAllQuotaPausedOnCredits(model: string): Promise<{ runId: string; continued: string | null }[]> { return (await import('@/lib/run-quota')).resumeAllQuotaPausedOnCredits(await getUserId(), model) }
export async function sendDeviceCommand(input: { deviceId: string; kind: DeviceCommandKind }): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const userId = await getUserId()
    const parsed = z.object({ deviceId: z.uuid(), kind: z.enum(['redetect', 'restart', 'update']) }).safeParse(input)
    if (!parsed.success) return { error: 'deviceNotFound' }
    const id = await enqueueDeviceCommand(userId, parsed.data.deviceId, parsed.data.kind)
    return id ? { id } : { error: 'deviceNotFound' }
  })
}
