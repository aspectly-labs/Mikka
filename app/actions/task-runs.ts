'use server'

import type { ConversationTarget, DirectoryInput } from '@/lib/conversation-directory-input'
import type { ConversationOrganizationChange } from '@/lib/conversation-organization'
import { readEnv } from '@/lib/env/server'
import { ActionFailureError } from '@/lib/action-error'
import type { ActionResult } from '@/lib/action-result'
import { withDatabaseOperation } from '@/lib/db/egress-sample'
import { readListPositions, type ListPosition } from '@/lib/list-poll'
import { cacheReadAction } from '@/lib/cache-read-action'
import {
  chainRunIds, conversationActor, organizeTarget, readTaskRunsImpl, readThreadsImpl, threadListsChanged,
  type TaskRun, type Thread,
} from './_internal/task-runs-reads'

export type { TaskRun, Thread }

export async function listTaskRuns(): Promise<TaskRun[]> {
  return (await pollTaskRuns()).items
}

/** Same owner-wide reader, with server-observed scope and window expiry. */
export async function pollTaskRuns() {
  return withDatabaseOperation('/actions/task-runs/read', readTaskRunsImpl)
}

/** The right column's threads: every run the Coordinator or a bot started in the last 30 days, latest activity first. */
export async function listThreads(): Promise<Thread[]> {
  return (await readThreadsImpl()).items!
}

/** Authorization is checked even when an existing snapshot has not changed. */
export async function pollThreads(known?: string, positions?: readonly ListPosition[]) {
  const previous = readListPositions(positions, 200)
  const valid = positions === undefined || previous !== undefined
  return readThreadsImpl(valid && known && /^[0-9a-f]{32}$/.test(known) ? known : undefined, previous)
}

export async function syncThreadList(known?: string, positions?: readonly ListPosition[]) {
  return cacheReadAction(async () => ({ snapshot: await pollThreads(known, positions) }))
}

/**
 * Renames a conversation (a thread and the runs that continue it): the person's title is held to the short-title
 * bound, written on every run of the conversation, and never replaced by a generated one (decision 2026-11-13-1405).
 * Only the conversation's owner renames it.
 */
export async function renameConversation(target: ConversationTarget, title: string): Promise<ActionResult<{ title: string }, 'issueTitleInvalid' | 'runNotFound'>> {
  const { ownerId, workspaceId } = await conversationActor()
  const { manualThreadTitle } = await import('@/lib/thread-title')
  const normalized = typeof title === 'string' && title.length <= 400 ? manualThreadTitle(title) : null
  if (!normalized) return { error: 'issueTitleInvalid' }
  const { pool } = await import('@/lib/db')
  const { resolveConversationTarget, renameStandalone } = await import('@/lib/standalone-chat-controls')
  const resolved = await resolveConversationTarget(pool, target, ownerId, workspaceId)
  if (!resolved) return { error: 'runNotFound' }
  if (resolved.kind === 'chat') {
    const renamed = await renameStandalone(pool, resolved.id, ownerId, workspaceId, normalized)
    if (!renamed) return { error: 'runNotFound' }
    await (await import('@/lib/live/lists')).groupListChanged(pool, resolved.id)
    return { title: renamed }
  }
  const { renameThreadTitle } = await import('@/lib/thread-title-server')
  const saved = await renameThreadTitle(pool, resolved.id, ownerId, title, workspaceId)
  if (!saved) return { error: 'runNotFound' }
  await (await import('@/lib/live/lists')).runListChanged(pool, resolved.id)
  return { title: saved }
}

/**
 * Asks the small model for a new title now, replacing even a manual one, because the person asked. `regenerated` is
 * false when the model was unavailable or gave nothing usable: the conversation keeps the title it had.
 */
export async function regenerateConversationTitle(target: ConversationTarget): Promise<ActionResult<{ title: string | null; regenerated: boolean }, 'runNotFound'>> {
  const { reader, ownerId, workspaceId } = await conversationActor()
  const { pool } = await import('@/lib/db')
  const { resolveConversationTarget, regenerateStandalone } = await import('@/lib/standalone-chat-controls')
  const resolved = await resolveConversationTarget(pool, target, ownerId, workspaceId)
  if (!resolved) return { error: 'runNotFound' }
  if (resolved.kind === 'chat') {
    const response = await regenerateStandalone(pool, resolved.id, ownerId, workspaceId, async (owner, content, workspace) => {
      const { defaultModelAvailable } = await import('@/lib/default-model')
      if (!await defaultModelAvailable(owner)) return null
      const { generateShortTitle } = await import('@/lib/short-title-server')
      try { return await generateShortTitle(owner, content, workspace) } catch (error) {
        console.error('Conversation title regenerate failed', error instanceof Error ? error.name : 'unknown')
        return null
      }
    })
    if (!response) return { error: 'runNotFound' }
    if (response.regenerated) await (await import('@/lib/live/lists')).groupListChanged(pool, resolved.id)
    return response
  }
  const { withConversationWorkspace } = await import('@/lib/conversation-workspace')
  const read = () => withConversationWorkspace(reader, workspaceId, async () => {
    const result = await pool.query('SELECT title FROM agent_runs WHERE id=$1 AND "userId"=$2 AND "workspaceId"=$3', [resolved.id, ownerId, workspaceId])
    return result.rows[0] as { title: string | null } | undefined
  })
  if (!await read()) return { error: 'runNotFound' }
  const { defaultModelAvailable } = await import('@/lib/default-model')
  if (!await defaultModelAvailable(ownerId)) {
    const current = await read()
    return current ? { title: current.title, regenerated: false } : { error: 'runNotFound' }
  }
  const { nameThread } = await import('@/lib/thread-title-server')
  const { generateShortTitle } = await import('@/lib/short-title-server')
  let title: string | null = null
  try { title = await nameThread(pool, resolved.id, ownerId, 'regenerate', generateShortTitle) } catch (error) {
    console.error('Conversation title regenerate failed', error instanceof Error ? error.name : 'unknown')
  }
  if (title) await (await import('@/lib/live/lists')).runListChanged(pool, resolved.id)
  const current = await read()
  if (!current) return { error: 'runNotFound' }
  return { title: current.title, regenerated: !!title }
}

/**
 * A thread's cost for its ⋯ menu and cost popover (#2934, #2931): model receipts and machine time of every run in
 * the thread's chain, split into Mikka 额度 and usage included in the person's own subscription or key.
 * Only the thread's owner reads it; any other reader gets runNotFound.
 */
export async function readThreadCost(runId: string, groupBy: import('@/lib/thread-cost').ThreadCostGrouping = 'thread'): Promise<ActionResult<import('@/lib/thread-cost').ThreadCost, 'runNotFound'>> {
  const { ownerId, workspaceId } = await conversationActor()
  const { pool } = await import('@/lib/db')
  const cost = await (await import('@/lib/thread-cost')).readThreadCost(pool, { ownerId, workspaceId, runId, groupBy })
  return cost ?? { error: 'runNotFound' }
}

/**
 * A thread's summary for its header and right column (#2935): cost totals, machine, repository, branch and context
 * in one read (lib/thread-summary.ts). Only the thread's owner in its workspace reads it; any other reader gets runNotFound.
 */
export async function readThreadSummary(runId: string): Promise<ActionResult<import('@/lib/thread-summary-read').ThreadSummary, 'runNotFound'>> {
  const { ownerId, workspaceId } = await conversationActor()
  const { pool } = await import('@/lib/db')
  const catalogue = await (await import('@/lib/model-catalog-server')).modelCatalog()
  const summary = await (await import('@/lib/thread-summary-read')).readThreadSummary(pool, { ownerId, workspaceId, runId, catalogue })
  return summary ?? { error: 'runNotFound' }
}

/**
 * A thread's machine workspace for the right column's Files and Setup tabs (#2928, #2940): its checkout, machine,
 * frozen Environment and uploads (lib/thread-workspace.ts). Only the thread's owner reads it; anyone else gets runNotFound.
 */
export async function readThreadWorkspace(runId: string): Promise<ActionResult<import('@/lib/thread-workspace-read').ThreadWorkspace, 'runNotFound'>> {
  const { ownerId, workspaceId } = await conversationActor()
  const { pool } = await import('@/lib/db')
  const read = await (await import('@/lib/thread-workspace-read')).readThreadWorkspace(pool, { ownerId, workspaceId, runId })
  return read ?? { error: 'runNotFound' }
}

/**
 * The live sandbox's latest recorded load (CPU, memory, disk) for the Setup tab, read from the provider without waking
 * it; null for a thread that runs elsewhere or is not running. Only the thread's owner reads it.
 */
export async function readThreadMachineMetrics(runId: string): Promise<import('@/lib/thread-workspace-read').ThreadMachineMetrics | null> {
  const { ownerId, workspaceId } = await conversationActor()
  const { pool } = await import('@/lib/db')
  const { readComputerMetrics } = await import('@/lib/computer/e2b-provider')
  try {
    return await (await import('@/lib/thread-workspace-read')).readThreadMachineMetrics(pool, { ownerId, workspaceId, runId },
      (owner, sandboxId, start, end) => readComputerMetrics(owner, sandboxId, start, end, AbortSignal.timeout(12_000)))
  } catch (failure) {
    // The provider is unreachable or the sandbox is gone: the tab shows no numbers, never stale or made-up ones.
    console.warn('[thread-workspace] machine metrics unavailable', failure instanceof Error ? failure.message : failure)
    return null
  }
}

/** The files the person sent in their chat with a Bot, for the Files tab's Uploads view; null when the Bot is not in this workspace. */
export async function readBotChatUploads(botId: string): Promise<ActionResult<import('@/lib/thread-workspace-read').ThreadWorkspace['uploads'], 'botNotFound'>> {
  const { ownerId, workspaceId } = await conversationActor()
  const { pool } = await import('@/lib/db')
  const uploads = await (await import('@/lib/thread-workspace-read')).readBotChatUploads(pool, { ownerId, workspaceId, botId })
  return uploads ?? { error: 'botNotFound' }
}

/**
 * The sub-agents a thread dispatched (#2939): its child runs, oldest first, each with what its card shows. Only the
 * thread's owner reads them; any other reader gets runNotFound. A child's change reaches the parent's `run` live key.
 */
export async function readSubagentRuns(runId: string): Promise<ActionResult<import('@/lib/subagent-run-read').SubagentRun[], 'runNotFound'>> {
  const { ownerId, workspaceId } = await conversationActor()
  const { pool } = await import('@/lib/db')
  const runs = await (await import('@/lib/subagent-run-read')).readSubagentRuns(pool, { ownerId, workspaceId, runId })
  return runs ?? { error: 'runNotFound' }
}

/**
 * Deletes a thread (#2936, ⋯ 删除): it leaves every list at once and can be restored for 30 days
 * (lib/thread-lifecycle.ts). A thread that is still working is not deleted. Only its owner, in its Workspace.
 */
export async function removeThread(runId: string): Promise<ActionResult<import('@/lib/thread-lifecycle-owner').ThreadDeletion, 'runNotFound' | 'threadWorking'>> {
  const { ownerId, workspaceId } = await conversationActor()
  const { pool } = await import('@/lib/db')
  const result = await (await import('@/lib/thread-lifecycle-owner')).deleteThread(pool, { ownerId, workspaceId, runId })
  if (result === 'working') return { error: 'threadWorking' }
  if (!result) return { error: 'runNotFound' }
  await threadListsChanged(await chainRunIds(ownerId, workspaceId, runId))
  return result
}

/** Restores a thread deleted less than 30 days ago (#2936). Only its owner, in its Workspace. */
export async function undoRemoveThread(runId: string): Promise<ActionResult<import('@/lib/thread-lifecycle-owner').ThreadDeletion, 'runNotFound'>> {
  const { ownerId, workspaceId } = await conversationActor()
  const { pool } = await import('@/lib/db')
  const result = await (await import('@/lib/thread-lifecycle-owner')).restoreThread(pool, { ownerId, workspaceId, runId })
  if (!result) return { error: 'runNotFound' }
  await threadListsChanged(await chainRunIds(ownerId, workspaceId, runId))
  return result
}

/** A thread's tags (#2936, ⋯ 标签); with `tags`, replaces them (lib/thread-lifecycle.ts normalizeThreadTags). Owner only. */
export async function threadTags(runId: string, tags?: string[]): Promise<ActionResult<{ threadId: string; tags: string[] }, 'runNotFound' | 'validationGeneric'>> {
  const { ownerId, workspaceId } = await conversationActor()
  const lifecycle = await import('@/lib/thread-lifecycle-owner')
  const normalized = tags === undefined ? undefined : lifecycle.normalizeThreadTags(tags)
  if (normalized === null) return { error: 'validationGeneric' }
  const { pool } = await import('@/lib/db')
  const result = await lifecycle.threadTags(pool, { ownerId, workspaceId, runId }, normalized)
  if (!result) return { error: 'runNotFound' }
  if (normalized) await threadListsChanged(await chainRunIds(ownerId, workspaceId, runId))
  return result
}

/**
 * What ⋯ 做成自动化 opens the automation editor with (#2936): every run sent to this thread. The editor saves it through
 * createAutomation, which checks the thread again. Owner only; a thread with no task cannot run again.
 */
export async function threadAutomationSeed(runId: string): Promise<ActionResult<{ singleThreadId: string; title: string; prompt: string }, 'runNotFound' | 'threadCannotContinue'>> {
  const { ownerId, workspaceId } = await conversationActor()
  const { pool } = await import('@/lib/db')
  const seed = await (await import('@/lib/thread-lifecycle-owner')).threadAutomationSeed(pool, { ownerId, workspaceId, runId })
  if (seed === 'noTask') return { error: 'threadCannotContinue' }
  return seed ?? { error: 'runNotFound' }
}

type ForkError = 'runNotFound' | 'messageRequired' | 'validationGeneric' | 'threadCannotContinue' | 'threadReplaced' | 'threadModelUnavailable' | 'agentRepoMissing' | 'runInvalid'
/**
 * Fork from a message (#2936, #4073, ⋯ 分叉 and the message's More menu): a new independent sibling thread that starts
 * from this thread up to the message, with the person's instruction (lib/thread-continue.ts forkThread). The source
 * thread is preserved running/active (`replacedThreadId: null`). Owner only.
 */
export async function forkThreadFrom(input: { runId: string; itemId?: string | null; mode: 'full' | 'summary'; text: string; requestId: string }): Promise<ActionResult<{ runId: string; threadId: string; replacedThreadId: string | null }, ForkError | import('@/lib/action-result').ActionErrorCode>> {
  const { ownerId, workspaceId } = await conversationActor()
  try {
    return await (await import('@/lib/thread-continue')).forkThread(ownerId, workspaceId, input)
  } catch (error) {
    if (error instanceof ActionFailureError) return { error: error.code as import('@/lib/action-result').ActionErrorCode }
    throw error
  }
}

export async function readConversationOrganization(target: ConversationTarget) {
  return organizeTarget(target, await conversationActor())
}

export async function setConversationOrganization(target: ConversationTarget, change: ConversationOrganizationChange) {
  const actor = await conversationActor()
  if (!change || !['archived', 'pinned'].includes(change.field) || typeof change.value !== 'boolean') {
    throw new ActionFailureError('validationGeneric')
  }
  return organizeTarget(target, actor, change)
}

/** ⋯ menu thread actions (#2931) — same lifecycle functions the /api/threads routes call; only the owner succeeds. */
export async function shareThread(runId: string): Promise<ActionResult<{ shareId: string; url: string }, 'runNotFound'>> {
  const { reader } = await conversationActor()
  const lc = await import('@/lib/thread-lifecycle')
  if (!lc.isRunId(runId)) return { error: 'runNotFound' }
  const share = await lc.createThreadShare(reader, runId)
  return share ? { shareId: share.shareId, url: `/threads/shared/${share.token}` } : { error: 'runNotFound' }
}

export async function revokeThreadShare(runId: string): Promise<ActionResult<{ revoked: number }, 'runNotFound'>> {
  const { reader } = await conversationActor()
  const lc = await import('@/lib/thread-lifecycle')
  if (!lc.isRunId(runId)) return { error: 'runNotFound' }
  const revoked = await lc.revokeThreadShares(reader, runId)
  return revoked === null ? { error: 'runNotFound' } : { revoked }
}

export async function forkThread(runId: string, mode?: 'full' | 'summary'): Promise<ActionResult<{ runId: string; threadId?: string }, 'runNotFound'>> {
  const { reader } = await conversationActor()
  const lc = await import('@/lib/thread-lifecycle')
  if (!lc.isRunId(runId) || (mode !== undefined && mode !== 'full' && mode !== 'summary')) return { error: 'runNotFound' }
  const run = await lc.spawnThread(reader, runId, { relation: 'fork', mode: mode ?? 'full' })
  return run ? { runId: run.id, ...(run.thread_id ? { threadId: run.thread_id } : {}) } : { error: 'runNotFound' }
}

export async function updateThread(runId: string, input: { taskId?: string | null; tags?: string[]; folder?: string | null }): Promise<ActionResult<{ updated: true }, 'runNotFound' | 'taskNotFound' | 'validationGeneric'>> {
  const { reader } = await conversationActor()
  const lc = await import('@/lib/thread-lifecycle')
  const taskId = input?.taskId === undefined ? undefined : input.taskId === null ? null : typeof input.taskId === 'string' && lc.isRunId(input.taskId) ? input.taskId : undefined
  const tags = input?.tags === undefined ? undefined : Array.isArray(input.tags) ? input.tags.filter((tag): tag is string => typeof tag === 'string' && tag.trim().length > 0 && tag.trim().length <= 60).slice(0, 20).map(tag => tag.trim()) : undefined
  const ownerLc = await import('@/lib/thread-lifecycle-owner')
  const folder = input?.folder === undefined ? undefined : ownerLc.normalizeThreadFolder(input.folder)
  if (!lc.isRunId(runId) || (input?.taskId !== undefined && taskId === undefined) || (input?.tags !== undefined && tags === undefined) || (input?.folder !== undefined && folder === undefined) || (taskId === undefined && tags === undefined && folder === undefined))
    return { error: 'validationGeneric' }
  const run = await lc.patchThread(reader, runId, { ...(taskId !== undefined ? { taskId } : {}), ...(tags ? { tags } : {}), ...(folder !== undefined ? { folder } : {}) })
  return run === 'forbidden' ? { error: 'taskNotFound' } : run ? { updated: true } : { error: 'runNotFound' }
}

/** Read or update a thread's folder (#3333 `/folder`). Owner only. */
export async function threadFolder(runId: string, folder?: string | null): Promise<ActionResult<{ threadId: string; folder: string | null }, 'runNotFound' | 'validationGeneric'>> {
  const { ownerId, workspaceId } = await conversationActor()
  const lifecycle = await import('@/lib/thread-lifecycle-owner')
  const normalized = folder === undefined ? undefined : lifecycle.normalizeThreadFolder(folder)
  if (folder !== undefined && normalized === undefined) return { error: 'validationGeneric' }
  const { pool } = await import('@/lib/db')
  const result = await lifecycle.threadFolder(pool, { ownerId, workspaceId, runId }, normalized)
  if (!result) return { error: 'runNotFound' }
  if (folder !== undefined) await threadListsChanged(await chainRunIds(ownerId, workspaceId, runId))
  return result
}

/** Distinct thread folders for the owner in the active workspace (#3333 `/folder`). */
export async function listThreadFolders(): Promise<{ folders: string[] }> {
  const { ownerId, workspaceId } = await conversationActor()
  const { pool } = await import('@/lib/db')
  const { listWorkspaceThreadFolders } = await import('@/lib/thread-lifecycle-owner')
  return { folders: await listWorkspaceThreadFolders(pool, ownerId, workspaceId) }
}

/** Connected Slack channels for composer `#` mentions (#3333); returns `{ connected: false, channels: [] }` when Slack is not connected. */
export async function listComposerSlackChannels(expectedWorkspaceId?: string): Promise<{ connected: boolean; channels: { id: string; name: string; private: boolean }[] }> {
  const { ownerId, workspaceId } = await conversationActor()
  if (expectedWorkspaceId && expectedWorkspaceId !== workspaceId) throw new ActionFailureError('validationGeneric')
  const app = readEnv('SLACK_APP_ID')
  if (!app) return { connected: false, channels: [] }
  const { slackInstallationChannels } = await import('@/lib/slack/automation-channels')
  try {
    const channels = await slackInstallationChannels(app, ownerId, workspaceId)
    if (channels === null) return { connected: false, channels: [] }
    return { connected: true, channels }
  } catch {
    return { connected: false, channels: [] }
  }
}

export async function deleteAllThreads(input: { workspaceId: string; confirm: true }) {
  if (input?.confirm !== true || !input.workspaceId) return { error: 'validationGeneric' } as const
  const { currentWorkspaceActor } = await import('@/lib/workspace-admin/current')
  const { userId: ownerId, workspaceId } = await currentWorkspaceActor(input.workspaceId)
  const { deleteOwnedWorkspaceThreads } = await import('@/lib/settings/delete-threads')
  return deleteOwnedWorkspaceThreads(ownerId, workspaceId)
}

export async function deleteThread(runId: string): Promise<ActionResult<{ recoveryDays: number }, 'runNotFound'>> {
  const { reader } = await conversationActor()
  const lc = await import('@/lib/thread-lifecycle')
  if (!lc.isRunId(runId)) return { error: 'runNotFound' }
  const deleted = await lc.deleteThread(reader, runId)
  return deleted === null ? { error: 'runNotFound' } : { recoveryDays: 30 }
}

export async function restoreThread(runId: string): Promise<ActionResult<{ restored: true }, 'runNotFound' | 'restoreExpired'>> {
  const { reader } = await conversationActor()
  const lc = await import('@/lib/thread-lifecycle')
  if (!lc.isRunId(runId)) return { error: 'runNotFound' }
  const restored = await lc.restoreThread(reader, runId)
  return restored === null ? { error: 'runNotFound' } : restored ? { restored: true } : { error: 'restoreExpired' }
}

export async function threadAutomation(runId: string, definition: Record<string, unknown>): Promise<ActionResult<Record<string, unknown>, 'runNotFound' | 'scheduleRejected' | 'validationGeneric'>> {
  const { reader } = await conversationActor()
  const lc = await import('@/lib/thread-lifecycle')
  if (!lc.isRunId(runId) || !definition || typeof definition !== 'object' || Array.isArray(definition)) return { error: 'validationGeneric' }
  const result = await lc.threadToAutomation(reader, runId, definition)
  return result === 'forbidden' ? { error: 'scheduleRejected' } : result ? result as Record<string, unknown> : { error: 'runNotFound' }
}

export async function listConversations(input: DirectoryInput) {
  const { reader, workspaceId } = await conversationActor()
  const { conversationDirectory } = await import('@/lib/conversation-directory')
  const { pool } = await import('@/lib/db')
  const projectId = typeof input?.projectId === 'string' ? input.projectId : undefined
  if (!projectId) return conversationDirectory(pool, reader, workspaceId, input)
  // Projects and their task links live in the workspace database; the reader's own project ACL picks the tasks.
  const [{ accessibleProjects }, { projectDb }] = await Promise.all([import('@/lib/project-access'), import('@/lib/db/projects')])
  const [project] = await accessibleProjects(reader, projectDb, workspaceId, projectId)
  if (!project) throw new ActionFailureError('projectNotFound')
  return conversationDirectory(pool, reader, workspaceId, input, { projectIssueIds: project.issueIds })
}

export async function listConversationSidebar() {
  const { reader, workspaceId } = await conversationActor()
  const { conversationSidebar } = await import('@/lib/conversation-directory')
  const { pool } = await import('@/lib/db')
  return conversationSidebar(pool, reader, workspaceId, undefined, { nestChecks: true })
}

/** A workspace switch between composing and searching invalidates the old picker. */
export async function findThreadReferences(
  expectedWorkspaceId: string,
  query: string,
  kind?: 'task' | 'thread' | 'pr' | 'bot' | 'device' | 'subagent' | 'plugin',
  runId?: string,
) {
  const { reader, workspaceId } = await conversationActor()
  const { isRunId } = await import('@/lib/thread-lifecycle')
  if (expectedWorkspaceId !== workspaceId || typeof query !== 'string' || query.length > 120 ||
    (kind !== undefined && !['task', 'thread', 'pr', 'bot', 'device', 'subagent', 'plugin'].includes(kind)) ||
    (runId !== undefined && !isRunId(runId))) throw new ActionFailureError('validationGeneric')
  const { searchThreadReferences } = await import('@/lib/thread-reference-search')
  return searchThreadReferences(reader, workspaceId, query.trim(), kind, runId ? { runId } : undefined)
}
