import { AgentProfileError, builtinAgentProfileSelection } from '@/lib/factory/agent-profile-definition'
import { AgentProfileAdmissionError } from '@/lib/factory/profile-admission'
import { queueTaskRun } from '@/lib/factory/queue-local'
import { deploymentSwitch } from '@/lib/deployment-switches'
import { cloudComputerRunsEnabled } from '@/lib/cloud-computer-flag'
import { runInvalidDetail } from '@/lib/run-invalid-reason'
import { taskDestinationSchema } from '@/lib/task-destination'
import type { TaskRunSettings } from '@/lib/task-run-settings-schema'
import { FatalError } from 'workflow'
import { issueMutationsEnabled } from '@/lib/coordinator/issue-tools-enabled'
import { FactoryError } from '@/lib/factory/contract'
import { publicFactoryReceipt } from '@/lib/factory/public-receipt'
import { personalMailboxEnabled } from '@/lib/personal-mailbox-config'
import type { MailboxToolRequest } from '@/lib/mailbox-tools'
import type { AgentExecution } from '@/lib/agent-kit/store'
import { workerModelDispatchFromTarget, type WorkerDefinitionSnapshot, type WorkerModelDispatch } from '@/lib/agent-kit/worker'
import { issueVisibility } from '@/lib/issue-visibility'
import { createHash } from 'node:crypto'
import { assertNativeToolScope, type NativeToolScope } from './tool-scope'
import { and, asc, desc, eq } from 'drizzle-orm'
import { ActionFailureError } from '@/lib/action-error'
import type { ThreadReplacement } from '@/lib/thread-dispatch'
import { actAs } from '@/lib/acting-user'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { coordinatorTaskWorkspace } from '@/lib/coordinator/issue-team'
import { directoryThreadReferences } from '@/lib/conversation-directory'
import { addRunMessage, readRun, requestRunStop, visibleRuns } from '@/lib/agent-runs'
import { forgetNotes, rememberNote } from '@/lib/coordinator/context'
import * as store from '@/lib/coordinator/store'
import { db, pool } from '@/lib/db'
import { webSearch } from '@/lib/search'
import { withCoordinatorWebSearchTiming } from '@/lib/coordinator/tool-boundary-timing'
import { issueMembers, issues } from '@/lib/db/schema'
import { type ApprovalActionName, type ComposioActionName } from '@/lib/composio-actions'
import { runComposioAction } from '@/lib/composio'
import { writeAccountAction } from '@/lib/pending-action-store'
import { issueForUser } from '@/lib/issue-access'
import { readIssueMetadata } from '@/lib/issue-metadata'
import { issueAttrsContent } from '@/lib/issue-summary-columns'
import { tiptapToText } from '@/lib/tiptap-text'
import type { RunOrigin, RunOriginRef } from '@/lib/run-origin'
import { queueFactoryCloudRun as queueCloudRun } from '@/lib/factory/queue-cloud'
import { ComputerStore } from '@/lib/computer/store'
import { bindBotSubscription } from '@/lib/computer/bot-subscription'
import { recordDecision } from '@/lib/attention/store'
import type { CreateIssueInput, UpdateIssueInput } from '@/lib/coordinator/issue-input'
import { systemActor } from '@/lib/activity-actor'
import { timedPhase, withDispatchTiming } from '@/lib/dispatch-timing'
import { withRunSpan } from '@/lib/tracing/context'

// Every function here is a durable step: it runs with full Node access, its
// result is recorded, and a failure is retried. Tools return `{ error }` for
// expected failures instead of throwing, so a bad id is not retried.

type ToolResult<T> = T | { error: string; reason?: string; detail?: string }

export async function computerToolsEnabled() {
  'use step'
  return cloudComputerRunsEnabled()
}

async function asToolResult<T>(fn: () => Promise<T>): Promise<ToolResult<T>> {
  try {
    return await withRunSpan('coordinator.tool', {}, fn)
  } catch (error) {
    if (error instanceof ActionFailureError) {
      // A refused run says why, so the Coordinator acts on the cause instead of guessing one.
      const detail = error.code === 'runInvalid' ? runInvalidDetail(error.params?.reason) : undefined
      return detail ? { error: error.code, reason: String(error.params!.reason), detail } : { error: error.code }
    }
    if (error instanceof FactoryError) return { error: error.code }
    if (error instanceof AgentProfileError) return { error: error.code, detail: 'No run was dispatched. The selected Factory profile is unavailable or no eligible profile fits this request.' }
    if (error instanceof AgentProfileAdmissionError) return { error: 'agentProfileUnavailable', detail: 'The profile or its authorized execution source changed before admission. Select an available profile again.' }
    throw error
  }
}

// `botId` picks the chat: one of the person's bots, their Coordinator included.

export async function recordAttention(userId: string, input: { matterId: string; decision: 'notify' | 'quiet' | 'snooze' | 'handled'; reason?: string; runAt?: string; personAsked?: boolean }, scope?: NativeToolScope) {
  'use step'
  await assertNativeToolScope(userId,scope)
  const reason = input.reason?.trim()
  switch (input.decision) {
    case 'quiet':
      return reason ? recordDecision(userId, { matterId: input.matterId, decision: 'quiet', reason }) : { error: 'reasonRequired' }
    case 'snooze':
      if (!reason) return { error: 'reasonRequired' }
      if (!input.runAt) return { error: 'runAtRequired' }
      return recordDecision(userId, { matterId: input.matterId, decision: 'snooze', reason, runAt: new Date(input.runAt), personAsked: input.personAsked })
    default:
      return recordDecision(userId, { matterId: input.matterId, decision: input.decision, reason })
  }
}

/** Product context only: eve supplies history and owns pruning and compaction. */
export async function personalWriteToolsEnabled() { 'use step'; const { personalWritesEnabled } = await import('@/lib/operations/write-feature'); return personalWritesEnabled() }

export async function mailboxToolsEnabled() { 'use step'; return personalMailboxEnabled() }
export async function mailboxCatalogue(userId: string, botId: string, executionId?: string) {
  'use step'
  if (!personalMailboxEnabled()) return []
  const { personalConversationMailboxAdvertised } = await import('@/lib/personal-mailbox-runtime')
  return personalConversationMailboxAdvertised(userId, botId, executionId)
}
export async function personalMailbox(userId: string, botId: string, request: MailboxToolRequest, scope?: NativeToolScope, executionId?: string) {
  'use step'
  if(scope?.scheduledRead)throw new FatalError('scheduleToolNotAllowed')
  await assertNativeToolScope(userId, scope)
  if (!personalMailboxEnabled()) return { error: 'personal_mailbox_unavailable' }
  const { personalConversationMailbox } = await import('@/lib/personal-mailbox-runtime')
  const result = await personalConversationMailbox(userId, botId, request, scope?.holder!==undefined?scope:undefined, executionId)
  return result.body
}

/** Records only under the host's current Bot and frozen execution authority. */
export async function recordProjectDecisionStep(userId: string, botId: string, executionId: string | undefined, input: import('@/lib/project-map/contracts').RecordDecisionInput, scope?: NativeToolScope) {
  'use step'
  await assertNativeToolScope(userId, scope)
  if (scope?.scheduledRead) return { error: 'scheduleToolNotAllowed' }
  const { agentScope, agentKitStore } = await import('@/lib/agent-kit/service')
  const { ProjectMapError } = await import('@/lib/project-map/contracts')
  const { recordProjectDecision } = await import('@/lib/project-map/decisions')
  const ownerScope = await agentScope(userId, botId)
  if (!ownerScope.workspaceId) return { error: 'WORKSPACE_REQUIRED' }
  const execution = executionId ? await agentKitStore.readExecution(ownerScope, executionId) : null
  if ((executionId && !execution) || execution && (execution.status !== 'running' || !execution.snapshot.effectiveTools.includes('record_decision'))) return { error: 'agentExecutionClosed' }
  await assertNativeToolScope(userId, scope)
  try {
    return await recordProjectDecision({ kind: 'bot', userId, workspaceId: ownerScope.workspaceId, botId: ownerScope.botId, sessionId: executionId ?? null, modelId: execution?.snapshot.runtime.model ?? null, harness: execution?.snapshot.runtime.harness ?? null }, input)
  } catch (error) {
    if (error instanceof ProjectMapError) return { error: error.code }
    throw error
  }
}

export async function remember(userId: string, input: { note: string }, scope: NativeToolScope | undefined, botId: string) {
  'use step'
  await assertNativeToolScope(userId,scope)
  return store.editMemory(userId, memory => {
    const next = rememberNote(memory, input.note)
    return next === null ? { error: 'memoryFull: forget something first' } : { memory: next, result: { remembered: true } }
  }, botId)
}

export async function forget(userId: string, input: { text: string }, scope: NativeToolScope | undefined, botId: string) {
  'use step'
  await assertNativeToolScope(userId,scope)
  return store.editMemory(userId, memory => {
    const { memory: next, removed } = forgetNotes(memory, input.text)
    return { memory: next, result: { removed } }
  }, botId)
}

/** 团队权限 › 允许使用的应用: a workspace can block an app for its bots. The person's Coordinator is not governed (lib/app-policy/store.ts). */
async function appBlockedForBot(botId: string | undefined, action: ComposioActionName, ownerId: string) {
  if (!botId) return false
  const { botMayUseApp } = await import('@/lib/app-policy/store')
  // Loaded here, not at module top: steps.ts is imported by suites that stub 'ai', which composio-actions needs.
  const { COMPOSIO_ACTIONS } = await import('@/lib/composio-actions')
  const toolkit = COMPOSIO_ACTIONS[action]?.toolkit
  return Boolean(toolkit && !(await botMayUseApp(botId, toolkit, ownerId)))
}

export async function composioAction(userId: string, action: ComposioActionName, input: unknown, scope?: NativeToolScope, accountId?: string, botId?: string) {
  'use step'
  await assertNativeToolScope(userId,scope)
  if (await appBlockedForBot(botId, action, userId)) return { error: 'integrationBlockedByWorkspace' }
  return accountId ? runComposioAction(userId, action, input, accountId) : runComposioAction(userId, action, input)
}

export async function personalMcp(userId: string, botId: string, executionId: string | undefined, input: import('@/lib/plugins/mcp').PersonalMcpCommand, scope?: NativeToolScope) {
  'use step'
  await assertNativeToolScope(userId, scope)
  // Scheduled read grants never authorize arbitrary remote MCP tools.
  if (scope?.scheduledRead) return { error: 'mcpNotAllowedForScheduledRead' }
  const { agentScope, agentKitStore } = await import('@/lib/agent-kit/service')
  const ownerScope = await agentScope(userId, botId)
  const execution = executionId ? await agentKitStore.readExecution(ownerScope, executionId) : null
  if (execution && execution.status !== 'running') return { error: 'agentExecutionClosed' }
  if (execution?.snapshot.personalPlugins?.mcpAuthority?.workspaceId !== undefined && execution.snapshot.personalPlugins.mcpAuthority.workspaceId !== ownerScope.workspaceId) return { error: 'mcpUnavailable' }
  const { runPersonalMcp } = await import('@/lib/plugins/runtime')
  return runPersonalMcp(userId, execution ? execution.snapshot.personalPlugins ?? { servers: [], skills: [] } : undefined, input, async () => {
    await assertNativeToolScope(userId, scope)
    const currentScope = await agentScope(userId, botId)
    if (currentScope.workspaceId !== ownerScope.workspaceId || executionId && await agentKitStore.executionStatus(currentScope, executionId) !== 'running') throw new (await import('@/lib/plugins/contracts')).PluginError('agentExecutionClosed', 403)
  })
}
// Remote tools may have side effects and no idempotency key. The workflow must
// preserve the first uncertain outcome rather than replaying this step.
personalMcp.maxRetries = 0

/** GitHub's hosted MCP server as the caller, with the caller's own token only (decision 2026-11-02-1730). */
export async function githubMcp(userId: string, input: import('@/lib/github/mcp').GitHubMcpCommand, scope?: NativeToolScope, request?: { botId: string; sourceEventId: string }) {
  'use step'
  await assertNativeToolScope(userId, scope)
  if (scope?.scheduledRead) return { error: 'mcpNotAllowedForScheduledRead' }
  const { createGitHubMcpRuntime, GITHUB_MCP_MIN_VALIDITY_MS } = await import('@/lib/github/mcp')
  const { githubTokenForUser } = await import('@/lib/github/user-access')
  const execute = (guard?: import('@/lib/github/mcp').GitHubMcpGuard) => createGitHubMcpRuntime(owner => githubTokenForUser(owner, { minValidityMs: GITHUB_MCP_MIN_VALIDITY_MS }), {}, guard)(userId, input)
  return request ? (await import('@/lib/code-review/github-call')).reviewGitHubCall(userId, request, input, execute) : execute()
}
// A GitHub write has no idempotency key; never replay an uncertain call.
githubMcp.maxRetries = 0

/** Apps connected from the 插件 store, through the tools Composio lists for them (lib/app-tools.ts). */
export async function appTools(userId: string, botId: string, operation: 'list' | 'call', input: unknown, scope?: NativeToolScope) {
  'use step'
  await assertNativeToolScope(userId, scope)
  if (scope?.scheduledRead && operation === 'call') return { error: 'integrationActionNotAllowed' }
  const { runAppTools } = await import('@/lib/app-tools-server')
  return runAppTools(userId, botId, operation, input)
}
// A write may have happened even when its step fails; never replay it.
appTools.maxRetries = 0

export async function accountWrite(userId: string, action: ApprovalActionName, input: unknown, scope?: NativeToolScope, accountId?: string, botId?: string) {
  'use step'
  await assertNativeToolScope(userId,scope)
  // Workspace app availability applies before resolving the connected account.
  if (await appBlockedForBot(botId, action, userId)) return { error: 'integrationBlockedByWorkspace' }
  return writeAccountAction(userId, action, input, accountId, botId ?? null)
}
// A send has no idempotency key: a replayed step could send it twice.
accountWrite.maxRetries = 0

export async function listIssues(userId: string, input: { status?: string }, scope?: NativeToolScope, botId?: string) {
  'use step'
  await assertNativeToolScope(userId,scope)
  if (!botId) throw new ActionFailureError('workspaceAccessDenied')
  const workspace = await coordinatorTaskWorkspace(userId, botId)
  const rows = await db.selectDistinct({ id: issues.id, title: issues.title, status: issues.status, priority: issues.priority, content: issueAttrsContent, updatedAt: issues.updatedAt })
    .from(issues).leftJoin(issueMembers, and(eq(issueMembers.issueId, issues.id), eq(issueMembers.memberId, userId)))
    .where(and((await issueVisibility(userId, false, workspace.id)).predicate, input.status ? eq(issues.status, input.status) : undefined))
    .orderBy(desc(issues.updatedAt)).limit(100)
  return rows.filter(row => !readIssueMetadata(row.content).deletedAt).slice(0, 50).map(({ content, updatedAt, ...row }) => ({
    ...row, number: readIssueMetadata(content).number ?? null, updatedAt: updatedAt.toISOString(),
  }))
}

export async function getIssue(userId: string, input: { issueId: string }, scope: NativeToolScope | undefined, botId: string) {
  'use step'
  await assertNativeToolScope(userId,scope)
  const workspace = await coordinatorTaskWorkspace(userId, botId)
  return actAs({ id: userId, [tokenWorkspace]: workspace.id }, async () => {
  const issue = await issueForUser(userId, input.issueId)
  if (!issue) return { error: 'issueNotFound' }
  const runs = await visibleRuns(userId, { issueId: issue.id, limit: 5 })
  // The task's one thread, so more work goes to it (decision 2026-11-01-1330): its repository is already known.
  const latest = await (await import('@/lib/thread-dispatch')).latestTaskRun(pool, userId, issue.id)
  return {
    id: issue.id, number: readIssueMetadata(issue.content).number ?? null, title: issue.title,
    status: issue.status, priority: issue.priority, body: tiptapToText(issue.content).slice(0, 8000),
    runs: runs.map(run => ({ id: run.id, agent: run.agentName, status: run.status, createdAt: run.createdAt.toISOString() })),
    thread: latest ? { runId: latest.id, status: latest.status, repository: latest.remoteUrl, agent: latest.harness } : null,
    ...(deploymentSwitch('factoryRouting') ? { factory: await (await import('@/lib/factory/server')).factoryForBot(botId).listPublicForIssue(userId,issue.id) } : {}),
  }
  })
}

export async function createIssue(userId: string, input: CreateIssueInput, toolCallId: string, scope: NativeToolScope | undefined, botId: string, taskEventId?: string, sourceEventId?: string) {
  'use step'
  await assertNativeToolScope(userId, scope)
  if (!toolCallId || toolCallId.length > 200) return { error: 'issueToolCallConflict' }
  if (taskEventId) {
    const explicit = await pool.query(`SELECT c."taskId" FROM coordinator_events e JOIN task_creation_receipts c ON c."taskId"=e."issueId"
      AND c."userId"=e."userId" AND c."requestId"::text=e.payload->>'taskCreationRequestId'
      WHERE e.id=$1 AND e."userId"=$2 AND e."botId"=$3 AND e."deliveredAt" IS NOT NULL
      AND e.payload#>>'{taskCommand,intent}'='create_and_dispatch'`, [taskEventId, userId, botId])
    if (explicit.rowCount) {
      // This is the Task the person created in the form. A model's team guess
      // cannot promote it. Its original relationship survives repeated tool calls.
      return (await import('@/lib/mcp/actions')).createIssue(userId, input, systemActor(botId), toolCallId, { eventId: taskEventId, botId })
    }
  }
  // A team workspace's bot creates the task in that workspace's team, not as its owner's personal task.
  const team = await (await import('@/lib/coordinator/issue-team')).coordinatorIssueTeam(userId, botId, input.teamId)
  if ('error' in team) return team
  return (await import('@/lib/mcp/actions')).createIssue(userId, input, systemActor(botId), toolCallId, taskEventId ? { eventId: taskEventId, botId } : undefined, team.teamId ?? undefined, !taskEventId && sourceEventId ? { eventId: sourceEventId, botId } : undefined)
}

export async function updateIssue(userId: string, input: UpdateIssueInput, toolCallId: string, scope: NativeToolScope | undefined, botId: string) {
  'use step'
  await assertNativeToolScope(userId, scope)
  if (!toolCallId || toolCallId.length > 200) return { error: 'issueToolCallConflict' }
  return (await import('@/lib/mcp/actions')).updateIssue(userId, input, systemActor(botId), toolCallId)
}

export async function listAgents(userId: string, scope?: NativeToolScope) {
  'use step'
  await assertNativeToolScope(userId,scope)
  return (await import('@/lib/mcp/actions')).listAgents(userId)
}

/** The host's user only: their own GitHub token's authorized repositories, never another person's. */
export async function findRepository(userId: string, input: { name?: string }, scope?: NativeToolScope, botId?: string) {
  'use step'
  await assertNativeToolScope(userId,scope)
  const context = botId ? async () => ({ used: await (await import('@/lib/coordinator/github-context')).usedRepositoriesForBot(userId, botId) }) : undefined
  return (await import('@/lib/coordinator/repository-resolution')).findRepository(userId, input.name, undefined, context)
}

/**
 * The run belongs to the bot that dispatched it, the Coordinator included, so its events come back to that bot's chat.
 * One task, one thread (lib/thread-dispatch.ts): a task with a thread gets the dispatch as that thread's work; only
 * `newThread`, when the person's own message (`sourceEventId`, host-supplied) explicitly asked for it, starts another.
 */
export async function listFactoryAgentProfiles(userId: string, botId: string, scope?: NativeToolScope) {
  'use step'
  await assertNativeToolScope(userId, scope)
  const workspaceId = await (await import('@/lib/execution-settings')).executionWorkspace(userId, botId)
  return (await import('@/lib/factory/agent-profile')).listPublicAgentProfiles(pool, { ownerId: userId, workspaceId, botId })
}

/** Repeating the exact legacy choice must not add Profile metadata and lose
 * that native session. A different admitted target gets the default receipt. */
function namedThreadProfile(previous: import('@/lib/computer/run-model').RunModel | null,
  selected: import('@/lib/computer/run-model').RunModel, harness: string | null,
  scope: { ownerId: string; workspaceId: string }) {
  const entry = selected.modelDispatch?.entry
  if (!entry) return undefined
  if (previous && !previous.agentProfile && entry.harness === harness && previous.model === selected.model &&
    previous.subscriptionBindingId === selected.subscriptionBindingId && previous.apiKeyId === selected.apiKeyId) return undefined
  return builtinAgentProfileSelection(scope, entry)
}

export async function dispatchRun(userId: string, input: { brief?: string; issueId: string; profileId?: string; agentId?: string; repo?: string; note?: string; requestKey?:string; readOnly?: boolean; needsSpec?: boolean; newThread?: boolean; sourceEventId?: string; origin?: RunOrigin; originRef?: RunOriginRef | null; target?: import('@/lib/dispatch-target').DispatchTarget; model?: { harness: 'claude_code' | 'codex'; model?: string } }, scope: NativeToolScope | undefined, botId: string, execution?: AgentExecution, requestEventId?: string) {
  'use step'
  // The performance boundary includes initial scope and Profile admission.
  const { brief, ...request } = input
  return withDispatchBrief(userId, brief, await withDispatchTiming(() => dispatchRunBody(userId, request, scope, botId, execution, requestEventId)))
}

/**
 * The one line the Bot wrote about the work it handed over (#2939), kept on the run its dispatch returned when that run
 * has none yet: the sub-agent card's second line. A failed dispatch, or one with no run, is returned unchanged.
 */
async function withDispatchBrief<T>(userId: string, brief: string | undefined, result: T): Promise<T> {
  if (!brief || !result || typeof result !== 'object' || !('runId' in result) || typeof result.runId !== 'string' || 'error' in result) return result
  if ('thread' in result && result.thread === 'existing') return result
  await (await import('@/lib/subagent-run-read')).recordDispatchBrief(pool, userId, result.runId, brief)
  return result
}

async function dispatchRunBody(userId: string, input: { issueId: string; profileId?: string; agentId?: string; repo?: string; note?: string; requestKey?:string; readOnly?: boolean; needsSpec?: boolean; newThread?: boolean; sourceEventId?: string; origin?: RunOrigin; originRef?: RunOriginRef | null; target?: import('@/lib/dispatch-target').DispatchTarget; model?: { harness: 'claude_code' | 'codex'; model?: string } }, scope: NativeToolScope | undefined, botId: string, execution?: AgentExecution, requestEventId?: string) {
  await timedPhase('authorizeDispatch', () => assertNativeToolScope(userId,scope))
  if (!(await import('@/lib/factory/runtime')).factoryLifecycleEnabled()) return { error: 'factoryLifecycleUnavailable' as const }
  const { newThread, sourceEventId, target: offeredTarget, ...request } = input
  let target = offeredTarget
  let creation: { eventId: string; botId: string; workspaceId: string } | undefined
  let botDefaults: import('@/lib/bot-settings').BotDispatchDefaults | null = null
  let requestedModel: TaskRunSettings['model']
  requestEventId ??= sourceEventId
  const workspaceId = await timedPhase('executionWorkspace', async () => (await import('@/lib/execution-settings')).executionWorkspace(userId, botId))
  try {
    const selection = await timedPhase('requestedAgentProfile', async () => (await import('@/lib/factory/profile-request')).requestedTaskSelection(pool, { ownerId: userId, botId, workspaceId, issueId: request.issueId }, requestEventId, request.profileId))
    if (selection.commandIssueId && requestEventId) {
      if (selection.commandIssueId !== request.issueId || !await (await import('@/lib/issue-access')).issueForUser(userId, request.issueId, false, undefined, { withoutBody: true })) return { error: 'issueNotFound' as const }
      if (!selection.agent) return { error: 'agentRequired' as const, issueId: request.issueId }
      if (request.model?.harness !== selection.agent) request.model = { harness: selection.agent }
      creation = { eventId: requestEventId, botId, workspaceId }
      request.requestKey = `task-command:${requestEventId}`
    }
    request.profileId = selection.profileId
    requestedModel = selection.model
    botDefaults = await timedPhase('botDispatchDefaults', async () => (await import('@/lib/bot-settings-store')).botDispatchDefaults(pool, botId))
    if (selection.taskDestination?.kind === 'cloud') target = 'cloud'
    // The computer the person named, when the model left the place out, and
    // its Agent whatever the model passed. A different place stays refused.
    if (selection.taskDestination?.kind === 'device') {
      if (target === undefined) target = { deviceId: selection.taskDestination.deviceId }
      if (selection.taskDestination.agentId) request.agentId = selection.taskDestination.agentId
    }
  } catch (error) { if (error instanceof AgentProfileError) return { error: error.code }; throw error }
  const { withBotDispatchDefaults } = await import('@/lib/bot-settings')
  const initial = withBotDispatchDefaults({ place: target, model: request.model, profileId: request.profileId, agentId: request.agentId }, botDefaults)
  const ownedAgent = async (id: string) => (await pool.query<{ deviceId: string | null; harness: 'codex' | 'claude_code' }>(
    'SELECT a."deviceId",a.harness FROM agents a WHERE a.id=$1 AND a."userId"=$2', [id, userId])).rows[0]
  const { modelNotAllowed } = await import('@/lib/model-dispatch')
  const { dispatchToTask, explicitNewThread } = await import('@/lib/thread-dispatch')
  const { movesThread, runPlacement } = await import('@/lib/dispatch-target')
  // The result says where the work actually runs, so the reply names that place and no other (decision 2026-11-01-1330).
  const placed = async <T,>(result: T): Promise<T> => {
    if (!result || typeof result !== 'object' || !('runId' in result) || typeof result.runId !== 'string') return result
    const { timedPhase } = await import('@/lib/dispatch-timing')
    return { ...result, placement: await timedPhase('runPlacement', () => runPlacement(pool, userId, result.runId as string)) }
  }
  // A bare name ("Mikka_test") becomes the one repository this user authorized by that name, or a card; only a new run needs it.
  const { withResolvedRepository } = await import('@/lib/coordinator/repository-resolution')
  // A new thread runs in the repository named; the thread's next run only ever in the thread's own (never the one the model passed).
  // A new thread runs on the Agent the dispatch names; nothing picks one (decision 2026-11-17-1800).
  // The thread's next run keeps the thread's own Agent, never the other one.
  const byRules = (note: string | undefined, place: import('@/lib/dispatch-target').DispatchTarget | undefined, named: string | null | undefined,
    { previous, recovery, replacement }: { previous?: import('@/lib/thread-dispatch').TaskThreadRun; recovery?: BillingLocalRecovery; replacement?: ThreadReplacement }) => {
    if (!named?.trim()) return Promise.resolve({ error: 'repositoryRequired' as const, issueId: request.issueId })
    const own: { harness: 'claude_code' | 'codex' } | undefined = previous?.harness === 'claude_code' || previous?.harness === 'codex' ? { harness: previous.harness } : undefined
    // A new thread falls back on the Bot's defaults for what the task left open; a thread's next run keeps its own (never a move).
    const asked = previous
      ? { place, model: recovery && own ? { ...own, model: recovery.model } : request.model ?? own, profileId: request.profileId, agentId: request.agentId }
      : initial
    if (previous && !asked.model && !asked.agentId) return Promise.resolve({ error: 'agentRequired' as const, issueId: request.issueId })
    const sponsoredDefault = 'sponsored' in asked && asked.sponsored === true
    return withResolvedRepository(userId, request.issueId, named, repo => dispatchByRules(userId, { ...request, ...(asked.model ? { model: asked.model } : {}), ...(asked.profileId ? { profileId: asked.profileId } : {}), ...(asked.agentId ? { agentId: asked.agentId } : {}), repo, note, threadRunId: previous?.id, replacement, recovery, requestedModel: previous ? undefined : requestedModel, readOnly: Boolean(request.readOnly || previous?.readOnly),
      ...(sponsoredDefault ? { sponsoredDefault: true as const } : {}) }, scope, botId, execution, requestEventId, asked.place))
  }
  // The thread's repository is not the one named: a different one, or a name that is not one repository yet (its card comes from the new thread's lookup).
  let repositoryMove = false
  const movesRepository = async (previous: import('@/lib/thread-dispatch').TaskThreadRun) => {
    if (!request.repo?.trim() || !previous.remoteUrl) return false
    const { sameRepository } = await import('@/lib/coordinator/repository-resolution')
    repositoryMove = (await sameRepository(userId, request.repo, previous.remoteUrl).catch(() => null)) !== true
    return repositoryMove
  }
  return asToolResult(async () => placed(await dispatchToTask(userId, request.issueId, {
    note: request.note, newThread, sourceEventId: requestEventId, creation,
    // A named place other than the thread's own is a move, which only the person's explicit request grants. So is a
    // repository the person named that is not the thread's ("It's in the mikka-web repo"): the work goes there, in a new thread.
    moves: async previous => movesThread(target, await runPlacement(pool, userId, previous.id)) || await movesRepository(previous),
    explicit: !sourceEventId ? undefined : async () => (repositoryMove && await personNamed(userId, botId, sourceEventId, request.repo!)) || explicitNewThread(userId, botId, sourceEventId),
    start: async (previous, note, replaces) => {
      if (!previous && !initial.model && !initial.agentId) return { error: 'agentRequired' as const, issueId: request.issueId }
      const selected = previous ? undefined : requestedModel
      const harness = initial.model?.harness ?? (selected && initial.agentId ? (await ownedAgent(initial.agentId))?.harness : undefined)
      if (selected && !harness) return { error: 'agentProfileUnavailable' as const }
      const asked = selected && harness ? { harness, model: selected.id } : previous ? request.model : initial.model
      const refusal = await modelNotAllowed(pool, { ownerId: userId, workspaceId: previous?.cloud?.workspaceId ?? workspaceId }, asked)
      if (refusal) return { ...refusal, issueId: request.issueId }
      if (!previous) return byRules(note, target, request.repo?.trim() || replaces?.remoteUrl || botDefaults?.repository, { replacement: replaces?.primary })
      // The thread's next run goes where the thread ran, so its session can be resumed; elsewhere it starts fresh with the note's context.
      // It keeps the thread's own model and account, or the one the person just named; never another one silently.
      const { latestThreadRunModel, chooseCloudRunModel, chooseLocalRunModel } = await import('@/lib/computer/run-model')
      const threadModel = await latestThreadRunModel(pool, userId, request.issueId, previous.agentId)
      if (request.profileId && request.profileId !== threadModel?.agentProfile?.profileId) return { error: 'threadProfileMismatch' as const, issueId: request.issueId, threadRunId: previous.id }
      const customProfile = threadModel?.agentProfile && threadModel.agentProfile.source !== 'default'
      if (request.model && (request.model.harness !== previous.harness || (customProfile && request.model.model && request.model.model !== threadModel?.model))) return { error: 'threadProfileMismatch' as const, issueId: request.issueId, threadRunId: previous.id }
      const replacement = customProfile ? undefined : request.model?.model
      const unavailable = { error: 'threadModelUnavailable' as const, issueId: request.issueId, threadRunId: previous.id }
      if (previous?.cloud && (previous.harness === 'codex' || previous.harness === 'claude_code')) {
        const named = replacement ? await chooseCloudRunModel(pool, { ownerId: userId, workspaceId: previous.cloud.workspaceId, botId: previous.cloud.botId }, previous.agentId, previous.harness, replacement, previous.remoteUrl ? 'repository_admission' : 'desktop') : null
        const runModel = named && !('error' in named) && named.modelDispatch?.entry
          ? { ...named, agentProfile: namedThreadProfile(threadModel, named, previous.harness, { ownerId: userId, workspaceId: previous.cloud.workspaceId }) }
          : named ?? threadModel
        if (!runModel || 'error' in runModel) return unavailable
        const cloud = await dispatchComputerTask(userId, { botId: previous.cloud.botId, factoryBotId: botId, sourceEventId: requestEventId, issueId: request.issueId, harness: previous.harness, note, ...runModel, threadRunId: previous.id, ...(previous.remoteUrl ? { repo: previous.remoteUrl } : {}), ...(request.readOnly || previous.readOnly ? { readOnly: true } : {}), ...(request.origin ? { origin: request.origin } : {}), ...(request.originRef ? { originRef: request.originRef } : {}) }, `thread:${previous.id}:${request.requestKey ?? requestEventId ?? crypto.randomUUID()}`, scope, execution, target === undefined && previous.allowLocalRecovery === true ? true : undefined)
        if (!('error' in cloud)) return cloud
        if (cloud.error !== 'cloudComputerUnavailable') return { ...cloud, issueId: request.issueId }
        if ('billingRefusal' in cloud && cloud.billingRefusal && cloud.failedRunId) {
          const receipt = { billingRefusal: cloud.billingRefusal, failedRunId: cloud.failedRunId, model: runModel.model }
          if (customProfile || target !== undefined) return { error: receipt.billingRefusal, issueId: request.issueId, failedRunId: receipt.failedRunId }
          return byRules(note, undefined, previous.remoteUrl, { previous, recovery: receipt })
        }
      } else if (previous?.remoteUrl) {
        let localModel = threadModel
        if (replacement) {
          const device = await ownedAgent(previous.agentId)
          if (!device?.deviceId) return unavailable
          const named = await chooseLocalRunModel(pool, { ownerId: userId, workspaceId, botId }, { id: previous.agentId, deviceId: device.deviceId, harness: device.harness }, replacement)
          if ('error' in named || !named.modelDispatch?.entry) return unavailable
          localModel = { ...named, agentProfile: namedThreadProfile(threadModel, named, previous.harness, { ownerId: userId, workspaceId }) }
        }
        if (!localModel) return unavailable
        // Read-only sticks: a read-only request, or a thread that runs read-only, gives a read-only next run.
        const result = await queueTaskRun(userId, { issueId: request.issueId, agentId: previous.agentId, repo: previous.remoteUrl, note, readOnly: Boolean(request.readOnly || previous.readOnly), requestKey: `thread:${previous.id}:${request.requestKey ?? crypto.randomUUID()}`.slice(0, 200), ...localModel, threadRunId: previous.id }, botId, execution, requestEventId, { origin: request.origin ?? 'web', originRef: request.originRef ?? null }).catch(error => { if (error instanceof FactoryError) throw error; return null })
        if (result) return { ...result, status: 'queued' as const }
      }
      // Where the thread ran could not take it: placed by the rules, in the thread's repository and at the place the person named, if any.
      if (customProfile) return unavailable
      return byRules(note, target, previous.remoteUrl, { previous })
    },
  })))
}

/** Whether the person's own message (host-supplied event) names this repository: their words, not the model's, grant a move. */
async function personNamed(userId: string, botId: string, sourceEventId: string | undefined, repo: string) {
  if (!sourceEventId) return false
  const { rows: [event] } = await pool.query(`SELECT payload->>'text' AS text FROM coordinator_events WHERE id=$1 AND "userId"=$2 AND kind='user_message' AND "botId" IS NOT DISTINCT FROM $3::uuid`, [sourceEventId, userId, botId])
  const loose = (value: string) => value.toLowerCase().replace(/[-_. ]+/g, '')
  const name = repo.trim().replace(/^(?:https:\/\/|git@)github\.com[/:]/i, '').replace(/\.git$/i, '').split('/').pop() ?? ''
  return typeof event?.text === 'string' && name.length > 0 && loose(event.text).includes(loose(name))
}

/** Where a new run goes and on which model (decision 2026-11-02-1400): a named computer, else 运行位置; the model by the same rule either way. */
/**
 * The Agent a run on a named computer uses. A computer registers one Agent per
 * installed CLI, so the choice is explicit or unambiguous, never a default:
 * agentRequired when several remain, agentHarnessMissing when the named Agent
 * (or the model's harness) is not one of this computer's installed Agents.
 */
async function namedDeviceAgent(userId: string, deviceId: string, agentId: string | undefined, harness: string | undefined): Promise<{ id: string } | { error: 'agentRequired' | 'agentHarnessMissing' }> {
  const { rows: [device] } = await pool.query<{ harnesses: { harness: string; installed?: boolean }[] | null }>('SELECT harnesses FROM devices WHERE id=$1 AND "ownerId"=$2', [deviceId, userId])
  const installed = new Set((device?.harnesses ?? []).filter(item => item.installed).map(item => item.harness))
  const { rows } = await pool.query<{ id: string; harness: string }>('SELECT id,harness FROM agents WHERE "userId"=$1 AND "deviceId"=$2 ORDER BY "createdAt",id', [userId, deviceId])
  return (await import('@/lib/dispatch-target')).chooseDeviceAgent(rows, installed, agentId, harness)
}

type BillingLocalRecovery = { billingRefusal: import('@/lib/abuse/policy').PaidResourceCode; failedRunId: string; model: string }

async function dispatchByRules(userId: string, { followed, sponsoredDefault, recovery, requestedModel, ...input }: { replacement?: ThreadReplacement; recovery?: BillingLocalRecovery; requestedModel?: TaskRunSettings['model']; threadRunId?: string; issueId: string; profileId?: string; agentId?: string; repo: string; note?: string; requestKey?:string; readOnly?: boolean; needsSpec?: boolean; origin?: RunOrigin; originRef?: RunOriginRef | null; model?: { harness: 'claude_code' | 'codex'; model?: string }; followed?: true; /** The Bot's default is the Cloudflare coding machine and the task named no place. */ sponsoredDefault?: true }, scope: NativeToolScope | undefined, botId: string, execution?: AgentExecution, requestEventId?: string, place?: import('@/lib/dispatch-target').DispatchTarget) {
  if (!input.threadRunId) input = { ...input, needsSpec: await (await import('@/lib/factory/task-dispatch')).factoryTaskNeedsSpec(pool, userId, { issueId: input.issueId, botId, needsSpec: input.needsSpec, replacement: input.replacement }) }
  const stage = input.needsSpec ? 'spec' : 'execute'
  // A computer the person named: theirs, not removed, online; otherwise refused or the card at once, never another computer.
  if (place && place !== 'cloud') {
    const { targetDevice } = await import('@/lib/dispatch-target')
    const device = await targetDevice(pool, userId, place.deviceId)
    if ('error' in device) return device.error === 'notFound'
      ? { error: 'deviceNotFound' as const }
      : { error: 'machineUnavailable' as const, issueId: input.issueId, card: (await import('@/lib/rule-dispatch')).machineUnavailableCard() }
    // The named computer fixes where; the model is chosen as for any run (the thread's own, else 优先使用的模型 in order), among what this computer runs.
    const { issueForUser } = await import('@/lib/issue-access')
    if (!await issueForUser(userId, input.issueId)) throw new ActionFailureError('issueNotFound')
    // Which of the computer's Agents runs it is decided here, never by a default:
    // the named Agent, the model's own Agent, or the computer's only one. A
    // computer with several Agents and nothing naming one refuses at once.
    const agentId = await namedDeviceAgent(userId, device.deviceId, input.agentId, input.model?.harness)
    // A computer that lacks the asked harness keeps its own card (这台电脑没装 …) from the planner below.
    if ('error' in agentId && (agentId.error === 'agentRequired' || input.agentId)) return { error: agentId.error, issueId: input.issueId }
    if (!('error' in agentId)) input = { ...input, agentId: agentId.id }
    const { executionWorkspace } = await import('@/lib/execution-settings')
    const { resolveAgentProfileDispatch } = await import('@/lib/factory/agent-profile')
    const { target, agentProfile, selectionMode } = await resolveAgentProfileDispatch(pool, { ownerId: userId, workspaceId: await executionWorkspace(userId, botId), botId }, { issueId: input.issueId, stage, note: input.note, profileId: input.profileId, asked: input.model, requestedModel, location: 'local', deviceId: device.deviceId, agentId: input.agentId, defaultOnly: Boolean(input.threadRunId) })
    if (target.kind !== 'device') return { error: 'machineUnavailable' as const, issueId: input.issueId, ...(target.kind === 'none' ? { reason: target.reason, card: target.card } : {}) }
    const modelDispatch: WorkerModelDispatch = workerModelDispatchFromTarget(target, { mode: selectionMode ?? (input.model ? 'picked' : 'preference'), location: 'local', followed })
    const result = await queueTaskRun(userId, { ...input, agentId: target.agentId, model: target.model, modelDispatch, agentProfile, pinnedDeviceId: target.deviceId, ...(target.subscriptionBindingId ? { subscriptionBindingId: target.subscriptionBindingId } : {}), ...(target.entry.source.kind === 'api_key' ? { apiKeyId: target.entry.source.keyId } : {}) }, botId, execution, requestEventId, { origin: input.origin ?? 'web', originRef: input.originRef ?? null })
    return { ...result, status: 'queued' as const }
  }
  {
    // 模型与订阅 (decision 2026-11-02-1400): the thread's own model, else 优先使用的模型 in order; 运行位置 says where
    // (decision 2026-11-02-2330: 云端 the cloud, then a server, then a computer; 本地 a server, then a computer).
    // The person asking for the cloud runs it there whatever 运行位置 says, and nowhere else.
    const { timedPhase } = await import('@/lib/dispatch-timing')
    const { issueForUser } = await import('@/lib/issue-access')
    if (!await timedPhase('issueForUser', () => issueForUser(userId, input.issueId))) throw new ActionFailureError('issueNotFound')
    const { executionWorkspace } = await import('@/lib/execution-settings')
    const workspaceId = await timedPhase('executionWorkspace', () => executionWorkspace(userId, botId))
    const { resolveModelDispatch } = await import('@/lib/model-dispatch')
    const { resolveAgentProfileDispatch } = await import('@/lib/factory/agent-profile')
    let sponsored = place === 'cloud' && sponsoredDefault === true
    if (requestEventId) {
      const event=(await pool.query(`SELECT "userId","botId","issueId",kind,"deliveredAt",
        payload ? 'taskDestination' AS "hasTaskDestination",payload->'taskDestination' AS "taskDestination"
        FROM coordinator_events WHERE id=$1`,[requestEventId])).rows[0]
      if (!event || event.userId!==userId || event.botId!==botId) throw new ActionFailureError('runInvalid', { reason: 'taskDestinationMismatch' })
      if (event.hasTaskDestination) {
        const destination = taskDestinationSchema.safeParse(event.taskDestination)
        // create_issue binds a task-form event to the created issue. A chat
        // request has no destination and retains ordinary placement behavior.
        if (!destination.success || destination.data.kind !== 'cloud' || event.issueId !== input.issueId ||
          event.kind !== 'user_message' || !event.deliveredAt) throw new ActionFailureError('runInvalid', { reason: 'taskDestinationMismatch' })
        // The person's fixed cloud choice also applies when the model omitted
        // target; startup failure cannot turn it into local placement recovery.
        place = 'cloud'
        sponsored = destination.data.provider === 'cloudflare'
      }
    }
    const { taskProviderSelectionConfigured } = await import('@/lib/cloud-computer/task-provider-admission')
    const cloudPurpose = sponsored || taskProviderSelectionConfigured(workspaceId) ? 'repository_admission' as const : undefined
    const { target, agentProfile, selectionMode } = await timedPhase('resolveModelDispatch', () => resolveAgentProfileDispatch(pool, { ownerId: userId, workspaceId, botId }, { issueId: input.issueId, stage, note: input.note, profileId: input.profileId, asked: input.model, requestedModel, location: place === 'cloud' ? 'cloud' : undefined, cloudPurpose, withoutCloud: recovery ? true : undefined, agentId: input.agentId, defaultOnly: Boolean(input.threadRunId) }))
    if (target.kind === 'none') {
      if (recovery) return { error: recovery.billingRefusal, issueId: input.issueId, failedRunId: recovery.failedRunId }
      if (target.reason === 'cloudNotConfigured' && !sponsored) {
        const { cloudDispatchFailureReason } = await import('@/lib/cloud-dispatch-failure')
        const { modelUnavailableCard } = await import('@/lib/model-dispatch')
        const reason = await cloudDispatchFailureReason(pool, userId)
        return { error: 'machineUnavailable' as const, issueId: input.issueId, reason, card: modelUnavailableCard(reason) }
      }
      return { error: 'machineUnavailable' as const, issueId: input.issueId, reason: target.reason, card: target.card }
    }
    const onDevice = async (device: Extract<typeof target, { kind: 'device' }>, threadRunId = input.threadRunId) => {
      // Automatic placement selects the initial worker, not an owner-pinned
      // destination. Only the named-device branch above freezes that constraint.
      const modelDispatch: WorkerModelDispatch = workerModelDispatchFromTarget(device, { mode: selectionMode ?? (input.model ? 'picked' : 'preference'), followed })
      const selectedProfile = agentProfile?.source === 'default' ? builtinAgentProfileSelection(agentProfile.scope, device.entry)
        : agentProfile ? { ...structuredClone(agentProfile), targetEntry: structuredClone(device.entry) } : undefined
      const result = await queueTaskRun(userId, { ...input, threadRunId, replacement: threadRunId ? undefined : input.replacement, agentId: device.agentId, model: device.model, modelDispatch, agentProfile: selectedProfile, ...(device.subscriptionBindingId ? { subscriptionBindingId: device.subscriptionBindingId } : {}), ...(device.entry.source.kind === 'api_key' ? { apiKeyId: device.entry.source.keyId } : {}) }, botId, execution, requestEventId, { origin: input.origin ?? 'web', originRef: input.originRef ?? null })
      return { ...result, status: 'queued' as const }
    }
    if (target.kind === 'device') return recovery
      ? { ...await onDevice(target, recovery.failedRunId), fallback: 'cloudUnavailable' as const }
      : onDevice(target)
    if (recovery) return { error: recovery.billingRefusal, issueId: input.issueId, failedRunId: recovery.failedRunId }
    // The bot's own runtime, created on first use; the Coordinator's is its bot row's like any bot's.
    // An API-key model binds no subscription to it; a subscription model binds the entry's own account.
    const autoRuntime=await import('@/lib/computer/auto-runtime')
    const actor={userId,workspaceId}
    const runtime=await timedPhase('ensureBotCloudRuntime', () => autoRuntime.ensureBotCloudRuntime(pool,actor,botId,{harness:target.harness}))
    const { bindAgentToConnection } = await import('@/lib/model-dispatch')
    const source = target.entry.source
    const subscriptionBindingId = runtime && source.kind === 'subscription' ? await timedPhase('bindAgentToConnection', () => bindAgentToConnection(pool, { ownerId: userId, workspaceId }, runtime.agentId, target.harness, source.connectionId, target.model)) : undefined
    const modelDispatch: WorkerModelDispatch = workerModelDispatchFromTarget(target, { mode: selectionMode ?? (input.model ? 'picked' : 'preference'), ...(place === 'cloud' ? { location: 'cloud' as const } : {}), followed })
    const cloud = runtime ? await dispatchComputerTask(userId,{botId:runtime.botId,issueId:input.issueId,harness:runtime.harness,note:input.note,model:target.model,modelDispatch,agentProfile,repo:input.repo,threadRunId:input.threadRunId,replacement:input.replacement,sourceEventId:requestEventId,factoryBotId:botId,needsSpec:input.needsSpec,...(subscriptionBindingId ? {subscriptionBindingId} : {}),...(target.entry.source.kind === 'api_key' ? {apiKeyId:target.entry.source.keyId} : {}),...(input.readOnly ? {readOnly:true} : {}),origin: input.origin ?? 'web', originRef: input.originRef ?? null},`rule:${input.requestKey ?? requestEventId ?? crypto.randomUUID()}`,scope,execution,place !== 'cloud' ? true : undefined) : { error: 'cloudComputerUnavailable' as const }
    if (!('error' in cloud) || cloud.error !== 'cloudComputerUnavailable') return cloud
    // 云端 could not start it (the key refused, a limit, the template, E2B down, the worker never came up;
    // the queued cloud run is already ended): a server, else a computer, unless the person asked for the cloud.
    if (place !== 'cloud' && !('recoveryBlocked' in cloud && cloud.recoveryBlocked)) {
      // Retry a pick under its admitted provider ID, even when the request used a qualified catalogue ID.
      const exactEntry = selectionMode === 'picked' ? target.entry : undefined
      const effort = requestedModel?.id === (target.matchedCatalogId ?? target.model) ? requestedModel.effort : target.effort
      const fallback = await resolveModelDispatch(pool, { ownerId: userId, workspaceId, botId }, exactEntry ?? input.model, undefined, undefined, {
        withoutCloud: true, agentId: input.agentId, harness: target.harness, exactEntry,
        requestedModel: exactEntry ? { id: target.model, effort } : 'failedRunId' in cloud ? undefined : requestedModel,
      })
      // An unclaimed startup failure keeps its server-confirmed Factory ancestry.
      if (fallback.kind === 'device') return { ...await onDevice(fallback, 'failedRunId' in cloud ? cloud.failedRunId : input.threadRunId), fallback: 'cloudUnavailable' as const }
    }
    if ('billingRefusal' in cloud && cloud.billingRefusal)
      return { error: cloud.billingRefusal, issueId: input.issueId, failedRunId: cloud.failedRunId }
    if (sponsored) {
      const { modelUnavailableCard } = await import('@/lib/model-dispatch')
      return { error:'machineUnavailable' as const, issueId:input.issueId, reason:'cloudTemporarilyUnavailable' as const,
        card:modelUnavailableCard('cloudTemporarilyUnavailable') }
    }
    // A startup failure can be capacity, quota, template or service availability. Only a confirmed
    // missing key offers 填入 E2B Key; an existing key must never be described as absent.
    const { modelUnavailableCard } = await import('@/lib/model-dispatch')
    const { cloudDispatchFailureReason } = await import('@/lib/cloud-dispatch-failure')
    const reason = await cloudDispatchFailureReason(pool, userId)
    return { error: 'machineUnavailable' as const, issueId: input.issueId, reason, card: modelUnavailableCard(reason) }
  }
}

/** Only the person's own Bots in workspaces they still belong to are listed. */
export async function listComputerWorkspaces(userId: string, scope?: NativeToolScope) {
  'use step'
  await assertNativeToolScope(userId, scope)
  if (!cloudComputerRunsEnabled()) return { error: 'cloudComputerUnavailable' }
  const [{ workspaceDb }, { workspaces, workspaceMembers }] = await Promise.all([import('@/lib/workspace-db'), import('@/lib/db/workspace-schema')])
  return workspaceDb.select({ id: workspaces.id, name: workspaces.name }).from(workspaces)
    .innerJoin(workspaceMembers, eq(workspaceMembers.workspaceId, workspaces.id))
    .where(and(eq(workspaceMembers.userId, userId), eq(workspaceMembers.status, 'active'))).orderBy(asc(workspaces.createdAt)).limit(50)
}

/** The tool call id makes a retried Bot creation idempotent. */
export async function createComputerBot(userId: string, input: { workspaceId: string; name: string }, toolCallId: string, scope?: NativeToolScope) {
  'use step'
  await assertNativeToolScope(userId, scope)
  if (!cloudComputerRunsEnabled() || !toolCallId || toolCallId.length > 200) return { error: 'cloudComputerUnavailable' }
  try {
    await (await import('@/lib/subscription-runtime')).authorizeSubscriptionWorkspace(userId, input.workspaceId)
    const hash = createHash('sha256').update(JSON.stringify(['create-bot', userId, toolCallId])).digest('hex')
    const botId = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`
    const { ComputerStore } = await import('@/lib/computer/store')
    const bot = await new ComputerStore(pool).createBot({ userId, workspaceId: input.workspaceId }, input.name, { id: botId })
    return { id: bot.id, name: bot.name }
  } catch { return { error: 'cloudComputerUnavailable' } }
}

export async function listComputerBots(userId: string, scope?: NativeToolScope) {
  'use step'
  await assertNativeToolScope(userId, scope)
  if (!cloudComputerRunsEnabled()) return { error: 'cloudComputerUnavailable' }
  const { authorizeSubscriptionWorkspace } = await import('@/lib/subscription-runtime')
  const { rows } = await pool.query(`SELECT b.id,b.name,b."workspaceId",coalesce(array_agg(r.harness) FILTER (WHERE r.harness IS NOT NULL),'{}') AS harnesses
    FROM bots b LEFT JOIN bot_cloud_runtimes r ON r."botId"=b.id AND r."ownerId"=b."ownerId" AND r."workspaceId"=b."workspaceId"
    WHERE b."ownerId"=$1 GROUP BY b.id ORDER BY b."createdAt",b.id LIMIT 50`, [userId])
  const visible = await Promise.all(rows.map(async row => {
    try { await authorizeSubscriptionWorkspace(userId, row.workspaceId); return { id: row.id, name: row.name, harnesses: row.harnesses } }
    catch { return null }
  }))
  return visible.filter(item => item !== null)
}

/** `dispatch_bot_computer`: on a task that has a thread, that thread's next work (lib/thread-dispatch.ts), on this Bot's computer. */
export async function dispatchComputerThread(userId: string, input: { brief?: string; botId: string; issueId: string; profileId?: string; harness?: 'codex' | 'claude_code'; model?: string; note?: string; suggestionId?: string; readOnly?: boolean; needsSpec?: boolean; newThread?: boolean; sourceEventId?: string; origin?: RunOrigin; originRef?: RunOriginRef | null }, toolCallId: string, scope?: NativeToolScope, execution?: AgentExecution, chatBotId?: string) {
  'use step'
  await assertNativeToolScope(userId, scope)
  if (!(await import('@/lib/factory/runtime')).factoryLifecycleEnabled()) return { error: 'factoryLifecycleUnavailable' as const }
  if (!cloudComputerRunsEnabled() || !toolCallId || toolCallId.length > 200) return { error: 'cloudComputerUnavailable' as const }
  const { newThread, sourceEventId, model: offered, brief, ...request } = input
  // Access precedes model catalogue/credential selection as well as the later
  // provider preparation. dispatchComputerTask rechecks it before waking.
  const bot = (await pool.query<{ workspaceId: string }>('SELECT "workspaceId" FROM bots WHERE id=$1 AND "ownerId"=$2 AND "archivedAt" IS NULL', [request.botId, userId])).rows[0]
  if (!bot) return { error: 'cloudComputerUnavailable' as const }
  try { await (await import('@/lib/subscription-runtime')).authorizeSubscriptionWorkspace(userId, bot.workspaceId) } catch { return { error: 'cloudComputerUnavailable' as const } }
  if (!await issueForUser(userId, request.issueId)) return { error: 'issueNotFound' as const }
  let creation: { eventId: string; botId: string; workspaceId: string } | undefined
  let requestedModel: TaskRunSettings['model']
  let initialAgent = request.harness
  try {
    const selection = await (await import('@/lib/factory/profile-request')).requestedTaskSelection(pool, { ownerId: userId, workspaceId: bot.workspaceId, botId: chatBotId ?? request.botId, issueId: request.issueId }, sourceEventId, request.profileId)
    if (selection.commandIssueId && sourceEventId) {
      if (selection.commandIssueId !== request.issueId) return { error: 'issueNotFound' as const }
      initialAgent = selection.agent
      creation = { eventId: sourceEventId, botId: chatBotId ?? request.botId, workspaceId: bot.workspaceId }
    }
    request.profileId = selection.profileId
    requestedModel = selection.model
  } catch (error) { if (error instanceof AgentProfileError) return { error: error.code }; throw error }
  const initial = initialAgent && { harness: initialAgent, model: requestedModel?.id ?? (initialAgent === request.harness ? offered : undefined) }
  const proposal = request.harness && { harness: request.harness, model: offered }
  const { modelNotAllowed, bindAgentToConnection } = await import('@/lib/model-dispatch')
  const { dispatchToTask, explicitNewThread } = await import('@/lib/thread-dispatch')
  return withDispatchBrief(userId, brief, await asToolResult(() => dispatchToTask(userId, request.issueId, {
    note: request.note, newThread, sourceEventId, creation,
    explicit: !sourceEventId ? undefined : () => explicitNewThread(userId, chatBotId ?? request.botId, sourceEventId),
    // Read-only sticks across the thread's runs, as on a computer.
    start: async (previous, note, replaces) => {
      const choice = previous ? proposal : initial
      if (!choice && offered && !request.harness) return { error: 'modelNotAllowed' as const, issueId: request.issueId }
      if (!previous && !initial) return { error: 'agentRequired' as const, issueId: request.issueId }
      const refusal = await modelNotAllowed(pool, { ownerId: userId, workspaceId: bot.workspaceId }, choice)
      if (refusal) return { ...refusal, issueId: request.issueId }
      const { latestThreadRunModel, chooseCloudRunModel } = await import('@/lib/computer/run-model')
      let harness: 'claude_code' | 'codex'
      let runModel: import('@/lib/computer/run-model').RunModel
      if (previous) {
        if (previous.harness !== 'claude_code' && previous.harness !== 'codex') return { error: 'threadModelUnavailable' as const }
        const kept = await latestThreadRunModel(pool, userId, request.issueId, previous.agentId)
        const customProfile = kept?.agentProfile && kept.agentProfile.source !== 'default'
        if ((request.harness && request.harness !== previous.harness) || (customProfile && offered && offered !== kept?.model) ||
          (request.profileId && request.profileId !== kept?.agentProfile?.profileId)) return { error: 'threadProfileMismatch' as const, issueId: request.issueId, threadRunId: previous.id }
        harness = previous.harness
        if (offered && !customProfile) {
          const runtime = (await pool.query<{ agentId: string }>(`SELECT "agentId" FROM bot_cloud_runtimes
            WHERE "botId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND harness=$4`, [request.botId, userId, bot.workspaceId, harness])).rows[0]
          if (!runtime) return { error: 'cloudComputerUnavailable' as const }
          const selected = await chooseCloudRunModel(pool, { ownerId: userId, workspaceId: bot.workspaceId, botId: request.botId }, runtime.agentId, harness, offered, previous.remoteUrl ? 'repository_admission' : 'desktop')
          if ('error' in selected) return { ...selected, issueId: request.issueId }
          runModel = { ...selected, ...(selected.modelDispatch?.entry ? { agentProfile: namedThreadProfile(kept, selected, previous.harness, { ownerId: userId, workspaceId: bot.workspaceId }) } : {}) }
        } else {
          if (!kept) return { error: 'threadModelUnavailable' as const, issueId: request.issueId, threadRunId: previous.id }
          runModel = kept
        }
      } else {
        request.needsSpec = await (await import('@/lib/factory/task-dispatch')).factoryTaskNeedsSpec(pool, userId, { issueId: request.issueId, botId: chatBotId ?? request.botId, needsSpec: request.needsSpec, replacement: replaces?.primary })
        const { resolveAgentProfileDispatch } = await import('@/lib/factory/agent-profile')
        const { target, agentProfile, selectionMode } = await resolveAgentProfileDispatch(pool, { ownerId: userId, workspaceId: bot.workspaceId, botId: request.botId }, {
          issueId: request.issueId, stage: request.needsSpec ? 'spec' : 'execute', note, profileId: request.profileId, location: 'cloud', cloudPurpose: 'desktop',
          asked: initial, requestedModel,
        })
        if (target.kind !== 'cloud') return { error: 'machineUnavailable' as const, ...(target.kind === 'none' ? { reason: target.reason, card: target.card } : {}) }
        const runtime = await (await import('@/lib/computer/auto-runtime')).ensureBotCloudRuntime(pool, { userId, workspaceId: bot.workspaceId }, request.botId, { harness: target.harness })
        if (!runtime) return { error: 'cloudComputerUnavailable' as const }
        const source = target.entry.source
        const subscriptionBindingId = source.kind === 'subscription' ? await bindAgentToConnection(pool,
          { ownerId: userId, workspaceId: bot.workspaceId }, runtime.agentId, target.harness, source.connectionId, target.model) : undefined
        harness = target.harness
        runModel = { model: target.model, agentProfile, modelDispatch: workerModelDispatchFromTarget(target, { mode: selectionMode ?? (initial?.model ? 'picked' : 'preference'), location: 'cloud' }),
          ...(subscriptionBindingId ? { subscriptionBindingId } : {}), ...(source.kind === 'api_key' ? { apiKeyId: source.keyId } : {}) }
      }
      // A repository thread stays on its admitted repository even when its
      // next turn arrives through the computer tool instead of dispatch_run.
      return dispatchComputerTask(userId, { ...request, harness, replacement: replaces?.primary, factoryBotId: chatBotId ?? request.botId, sourceEventId, note, ...runModel, ...(previous ? { threadRunId: previous.id } : {}), ...(previous?.remoteUrl ? { repo: previous.remoteUrl } : {}), ...(request.readOnly || previous?.readOnly ? { readOnly: true } : {}) }, previous ? `thread:${previous.id}:${toolCallId}` : toolCallId, scope, execution)
    },
  })))
}

/** Queue and bind atomically, with a stable tool-call id for workflow retries. */
export async function dispatchComputerTask(userId: string, input: { replacement?: ThreadReplacement; sourceEventId?: string; factoryBotId?: string | null; botId: string; issueId: string; harness: 'codex' | 'claude_code'; note?: string; model: string; modelDispatch?: WorkerModelDispatch; agentProfile?: WorkerDefinitionSnapshot['agentProfile']; policyCeiling?: WorkerDefinitionSnapshot['policyCeiling']; threadRunId?: string; refreshTaskEnvironment?: true; pinnedEnvironmentId?: string | null; forkParentRunId?: string; repo?:string; suggestionId?: string; readOnly?: boolean; needsSpec?: boolean; apiKeyId?: string; subscriptionBindingId?: string; followUpControl?: import('@mikka/protocol/device').RunAssignment['followUpControl']; origin?: RunOrigin; originRef?: RunOriginRef | null; /** An MCP-owned thread retains its original result destination. */ withoutBot?: boolean }, toolCallId: string, scope?: NativeToolScope, execution?: AgentExecution, allowLocalRecovery?: true) {
  'use step'
  await assertNativeToolScope(userId, scope)
  if (!(await import('@/lib/factory/runtime')).factoryLifecycleEnabled()) return { error: 'factoryLifecycleUnavailable' as const }
  if (!cloudComputerRunsEnabled() || !toolCallId || toolCallId.length > 200) return { error: 'cloudComputerUnavailable' }
  const readTarget = async () => (await pool.query<{ workspaceId: string; agentId: string; repoId: string; deviceId: string }>(`SELECT b."workspaceId",r."agentId",r."repoId",a."deviceId" FROM bots b
    JOIN bot_cloud_runtimes r ON r."botId"=b.id AND r."ownerId"=b."ownerId" AND r."workspaceId"=b."workspaceId"
    JOIN agents a ON a.id=r."agentId" AND a."userId"=b."ownerId" AND a.harness=r.harness
    JOIN devices d ON d.id=a."deviceId" AND d."ownerId"=b."ownerId" AND d.kind='cloud' AND d.enabled=true
    JOIN cloud_machines m ON m."deviceId"=d.id AND m."ownerId"=b."ownerId" AND m."workspaceId"=b."workspaceId"
    WHERE b.id=$1 AND b."ownerId"=$2 AND b."archivedAt" IS NULL AND r.harness=$3`, [input.botId, userId, input.harness])).rows[0]
  let target = await readTarget()
  if (!target) return { error: 'cloudComputerUnavailable' }
  const { timedPhase } = await import('@/lib/dispatch-timing')
  try { await timedPhase('authorizeSubscriptionWorkspace', async () => (await import('@/lib/subscription-runtime')).authorizeSubscriptionWorkspace(userId, target.workspaceId)) } catch { return { error: 'cloudComputerUnavailable' } }
  const issue = await timedPhase('issueForUser', () => issueForUser(userId, input.issueId))
  if (!issue) return { error: 'issueNotFound' }
  let queuedRunId: string | null = null
  try {
    if (input.suggestionId && !(await pool.query('SELECT 1 FROM suggestion_executions WHERE "suggestionId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND ("botId" IS NULL OR "botId"=$4)', [input.suggestionId, userId, target.workspaceId, input.botId])).rowCount) return { error: 'suggestionUnavailable' }
    const actor = { userId, workspaceId: target.workspaceId }
    const runtime = await timedPhase('ensureBotCloudRuntime', async () => (await import('@/lib/computer/dispatch-runtime')).prepareBotCloudTaskRuntime(pool, actor, { ...input, agentId: target.agentId }))
    if (!runtime || runtime.botId !== input.botId || runtime.harness !== input.harness || runtime.agentId !== target.agentId) return { error: 'cloudComputerUnavailable' }
    // A wake may move this Bot's unchanged Agent to its replacement computer.
    // Re-read its repository/device, but never borrow a different Agent or Bot.
    const prepared = await readTarget()
    if (!prepared || prepared.workspaceId !== target.workspaceId || prepared.agentId !== target.agentId) return { error: 'cloudComputerUnavailable' }
    await (await import('@/lib/subscription-runtime')).authorizeSubscriptionWorkspace(userId, target.workspaceId)
    target = prepared
    const deviceRepoId = input.repo ? (await timedPhase('ensureDeviceRepository', async () => (await import('@/lib/device-repositories')).ensureDeviceRepository(userId,target.deviceId,input.repo!))).id : target.repoId
    const result = await timedPhase('queueCloudRun', () => queueCloudRun(pool, { userId, workspaceId: target.workspaceId }, { botId: input.botId, factoryBotId: input.factoryBotId, sourceEventId: input.sourceEventId, replacement: input.replacement, issueId: issue.id, agentId: target.agentId, deviceRepoId, title: issue.title, body: tiptapToText(issue.content), note: input.note, model: input.model, needsSpec: input.needsSpec, origin: input.origin ?? 'web', originRef: input.originRef ?? null, ...(input.modelDispatch ? { modelDispatch: input.modelDispatch } : {}), ...(input.agentProfile ? { agentProfile: input.agentProfile } : {}), ...(input.policyCeiling ? { policyCeiling: input.policyCeiling } : {}), ...(input.threadRunId ? { threadRunId: input.threadRunId, refreshTaskEnvironment: input.refreshTaskEnvironment } : {}), ...(input.pinnedEnvironmentId !== undefined ? { pinnedEnvironmentId: input.pinnedEnvironmentId } : {}), ...(input.forkParentRunId ? { forkParentRunId: input.forkParentRunId } : {}), ...(input.apiKeyId ? { apiKeyId: input.apiKeyId } : {}), ...(input.subscriptionBindingId ? { subscriptionBindingId: input.subscriptionBindingId } : {}), ...(input.followUpControl ? { followUpControl: input.followUpControl } : {}), ...(input.withoutBot ? { withoutBot: true } : {}), idempotencyKey: input.suggestionId ? `suggestion:${input.suggestionId}` : `coordinator:${toolCallId}`, execution, ...(allowLocalRecovery === true ? { allowLocalRecovery } : {}), ...(input.readOnly ? { readOnly: true } : {}) }))
    if ('replayed' in result && result.replayed) return result
    if (input.suggestionId) await pool.query('UPDATE suggestion_executions SET "botId"=$4,"runId"=$5,status=\'running\' WHERE "suggestionId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND ("runId" IS NULL OR "runId"=$5)', [input.suggestionId, userId, target.workspaceId, input.botId, result.runId])
    queuedRunId = result.runId
    await timedPhase('ensureThreadMachine', async () => (await import('@/lib/cloud-computer/thread-machines')).ensureThreadMachine(pool, actor, result.runId))
    const { start } = await import('workflow/api')
    const { threadMachineLifecycle } = await import('@/workflows/thread-machine/workflow')
    await timedPhase('startLifecycle', () => start(threadMachineLifecycle, [actor, result.runId]))
    queuedRunId = null
    return { ...result, botId: input.botId, task: issue.title, status: 'queued' as const }
  } catch (error) {
    const { RunModelMissingError } = await import('@/lib/computer/run-model')
    // Nothing was queued: the run named no model, or the thread's own model and account no longer serve it.
    if (error instanceof RunModelMissingError) return { error: 'runModelMissing' as const, runId: error.runId, threadRunId: error.threadId }
    if (error instanceof AgentProfileError || error instanceof AgentProfileAdmissionError || (!queuedRunId && input.replacement && error instanceof ActionFailureError)) return asToolResult(() => Promise.reject(error))
    const { FactoryError } = await import('@/lib/factory/contract')
    if (error instanceof FactoryError) return { error: error.code }
    const { ComputerError, TaskWorkspaceArchiveUnavailable } = await import('@/lib/computer/store')
    console.warn('cloud task dispatch refused', { error: error instanceof Error ? error.constructor.name : typeof error, code: error instanceof ComputerError ? error.status : undefined })
    if (input.threadRunId && error instanceof ComputerError && error.message === 'Bot subscription unavailable') return { error: 'threadModelUnavailable' as const, threadRunId: input.threadRunId }
    const { TaskProviderAdmissionUnavailable, taskProviderUnavailableMessage } = await import('@/lib/cloud-computer/task-provider-admission')
    if (error instanceof TaskProviderAdmissionUnavailable && !error.allowLocalRecovery) {
      return { error: 'taskProviderUnavailable' as const, provider: error.provider, retryable: true as const,
        message: taskProviderUnavailableMessage(error.provider) }
    }
    // A machine startup failure is not an Owner stop. Finalize only a still
    // unclaimed run, before cleanup can reconcile it as a cancelled task.
    const occupied = (input.forkParentRunId || input.replacement) && error instanceof (await import('@/lib/cloud-computer/thread-machines')).TaskMachineOccupied
    if (!queuedRunId && occupied && input.replacement) return { error: 'threadStopping' as const }
    const forkBusy = input.forkParentRunId && occupied
    if (queuedRunId) {
      const failed = await (await import('@/lib/run-leases')).failUnclaimedCloudStart({ userId, workspaceId: target.workspaceId }, queuedRunId, error, input.forkParentRunId ? true : undefined)
      if (forkBusy) return { error: 'threadWorking' as const }
      if (failed) {
        if (error instanceof TaskWorkspaceArchiveUnavailable) return { error: TaskWorkspaceArchiveUnavailable.code, failedRunId: queuedRunId }
        const { PaidResourceError } = await import('@/lib/abuse/policy')
        const { TaskComputeUnavailable } = await import('@/lib/cloud-computer/thread-machines')
        const { rows: [receipt] } = await pool.query<{ allowLocalRecovery: boolean; provider: string | null }>(`SELECT
          "agentDefinition"->'allowLocalRecovery' = 'true'::jsonb AS "allowLocalRecovery",
          "agentDefinition"#>>'{taskCompute,provider}' AS provider FROM agent_runs
          WHERE id=$1 AND "userId"=$2 AND "workspaceId"=$3`, [queuedRunId, userId, target.workspaceId])
        if (error instanceof PaidResourceError) return receipt?.allowLocalRecovery
          ? { error: 'cloudComputerUnavailable' as const, billingRefusal: error.code, failedRunId: queuedRunId }
          : { error: error.code, failedRunId: queuedRunId }
        if (receipt?.provider && !receipt.allowLocalRecovery) {
          if (error instanceof TaskComputeUnavailable) return { error: 'taskProviderUnavailable' as const, provider: error.provider,
            retryable: true as const, message: taskProviderUnavailableMessage(error.provider), failedRunId: queuedRunId }
          return { error: 'cloudComputerUnavailable' as const, recoveryBlocked: true as const }
        }
      }
      // A claim, newer provisioning lease or Owner stop may have won. None
      // permits this failed caller to start another placement of the task.
      return failed ? { error: 'cloudComputerUnavailable' as const, failedRunId: queuedRunId }
        : { error: 'cloudComputerUnavailable' as const, recoveryBlocked: true as const }
    }
    return { error: forkBusy ? 'threadWorking' as const : 'cloudComputerUnavailable' as const }
  }
}

/** Start only an owned Bot's computer after workspace authorization. */
export async function wakeComputerBot(userId: string, input: { botId: string }, scope?: NativeToolScope) {
  'use step'
  await assertNativeToolScope(userId, scope)
  if (!cloudComputerRunsEnabled()) return { error: 'cloudComputerUnavailable' }
  const bot = (await pool.query('SELECT "workspaceId" FROM bots WHERE id=$1 AND "ownerId"=$2', [input.botId, userId])).rows[0]
  if (!bot) return { error: 'cloudComputerUnavailable' }
  try {
    await (await import('@/lib/subscription-runtime')).authorizeSubscriptionWorkspace(userId, bot.workspaceId)
    const actor = { userId, workspaceId: bot.workspaceId as string }
    await new ComputerStore(pool).operate(actor, input.botId, 'wake')
    await (await import('@/lib/computer/wake-worker')).ensureCloudBotWorker(pool, actor, input.botId)
    // Worker installation is not evidence that any model credential is bound
    // or that a hosted task can execute. Check that separately before claiming it.
    return { botId: input.botId, awake: true, taskReadiness: 'not_checked', taskRequirement: 'A connected and bound subscription is required before running a hosted task.' }
  } catch { return { error: 'cloudComputerUnavailable' } }
}

export async function listBotSubscriptions(userId: string, input: { botId: string }, scope?: NativeToolScope) {
  'use step'
  await assertNativeToolScope(userId, scope)
  if (!cloudComputerRunsEnabled()) return { error: 'cloudComputerUnavailable' }
  const bot = (await pool.query('SELECT "workspaceId" FROM bots WHERE id=$1 AND "ownerId"=$2', [input.botId, userId])).rows[0]
  if (!bot) return { error: 'cloudComputerUnavailable' }
  try { await (await import('@/lib/subscription-runtime')).authorizeSubscriptionWorkspace(userId, bot.workspaceId) } catch { return { error: 'cloudComputerUnavailable' } }
  // The owner's subscriptions from any workspace: their own always work for their own bots (decision 2026-11-01-2240).
  const rows = (await pool.query(`SELECT id,provider,epoch FROM byos_connections WHERE "ownerId"=$1 AND state='connected' AND paused=false ORDER BY "createdAt",id LIMIT 50`, [userId])).rows
  return rows.map(row => ({ connectionId: row.id, provider: row.provider, revision: Number(row.epoch) }))
}

export async function bindComputerSubscription(userId: string, input: { botId: string; connectionId: string; revision: number; harness: 'codex' | 'claude_code'; modelId: string }, toolCallId: string, scope?: NativeToolScope) {
  'use step'
  await assertNativeToolScope(userId, scope)
  if (!cloudComputerRunsEnabled() || !toolCallId || toolCallId.length > 200) return { error: 'cloudComputerUnavailable' }
  const bot = (await pool.query('SELECT "workspaceId" FROM bots WHERE id=$1 AND "ownerId"=$2', [input.botId, userId])).rows[0]
  if (!bot) return { error: 'cloudComputerUnavailable' }
  try {
    await (await import('@/lib/subscription-runtime')).authorizeSubscriptionWorkspace(userId, bot.workspaceId)
    await bindBotSubscription(pool, { userId, workspaceId: bot.workspaceId }, { ...input, idempotencyKey: `coordinator:${toolCallId}` })
    return { botId: input.botId, bound: true }
  } catch { return { error: 'subscriptionUnavailable' } }
}

export async function listRuns(userId: string, input: { issueId?: string; activeOnly?: boolean }, scope?: NativeToolScope, botId?: string) {
  'use step'
  await assertNativeToolScope(userId,scope)
  if (!botId) throw new ActionFailureError('workspaceAccessDenied')
  const workspace = await coordinatorTaskWorkspace(userId, botId)
  const rows = await actAs({ id: userId, [tokenWorkspace]: workspace.id }, () => visibleRuns(userId, input))
  return rows.map(run => ({ id: run.id, issueId: run.issueId, agent: run.agentName, status: run.status, stopReason: run.stopReason, createdAt: run.createdAt.toISOString() }))
}

export async function getRun(userId: string, input: { runId: string }, scope?: NativeToolScope, botId?: string) {
  'use step'
  await assertNativeToolScope(userId,scope)
  if (!botId) throw new ActionFailureError('workspaceAccessDenied')
  const workspace = await coordinatorTaskWorkspace(userId, botId)
  const reader = { id: userId, [tokenWorkspace]: workspace.id }
  const detail = await actAs(reader, async () => {
    // Explicit execution lookups still describe that round. A saved thread
    // mention resolves to its latest visible execution in the Bot's workspace.
    const execution = await readRun(userId, input.runId, 'latest-events')
    if (execution) return execution
    const reference = input.runId.toLowerCase()
    const targets = await directoryThreadReferences(pool, reader, workspace.id, [reference])
    const target = targets.get(reference)
    return target ? readRun(userId, target.runId, 'latest-events') : null
  })
  if (!detail) return { error: 'runNotFound' }
  const { run } = detail
  return {
    id: run.id, issueId: run.issueId, agent: run.agentName, harness: run.harness, status: run.status,
    stopReason: run.stopReason, error: run.error, summary: (run.report as { summary?: string } | null)?.summary ?? null,
    sourceCommit: run.report?.sourceCommit ?? null,
    skillMount: run.report?.skillMount ?? null,
    runtime: run.report?.runtime ?? null,
    verify: run.report?.verify ?? null,
    startedAt: run.startedAt?.toISOString() ?? null, finishedAt: run.finishedAt?.toISOString() ?? null,
    // The tail of the event stream, enough to see what the agent is doing.
    recentEvents: detail.chunks.slice(-5).map(chunk => JSON.stringify(chunk).slice(0, 1000)),
    ...(detail.decisionWarnings?.length ? { decisionWarnings: detail.decisionWarnings } : {}),
  }
}

export async function sendToRun(userId: string, input: { runId: string; text: string }, scope?: NativeToolScope, botId?: string) {
  'use step'
  await assertNativeToolScope(userId,scope)
  return asToolResult(async () => {
    if (!botId) throw new ActionFailureError('workspaceAccessDenied')
    const workspace = await coordinatorTaskWorkspace(userId, botId)
    await actAs({ id: userId, [tokenWorkspace]: workspace.id }, () => addRunMessage(userId, input, 'peer'))
    return { sent: true }
  })
}

export async function stopRun(userId: string, input: { runId: string }, scope?: NativeToolScope, botId?: string) {
  'use step'
  await assertNativeToolScope(userId,scope)
  return asToolResult(async () => {
    if (!botId) throw new ActionFailureError('workspaceAccessDenied')
    const workspace = await coordinatorTaskWorkspace(userId, botId)
    await actAs({ id: userId, [tokenWorkspace]: workspace.id }, () => requestRunStop(userId, input.runId))
    return { stopRequested: true }
  })
}

export async function webSearchStep(userId: string, input: { query: string; limit?: number }, scope?: NativeToolScope, callId?: string, chat?: {
  botId: string; executionId?: string; runtime?: import('@/lib/hosted-model-selection').HostedRuntimeSnapshot
}, signal?: AbortSignal) {
  'use step'
  return withCoordinatorWebSearchTiming(async () => {
    await assertNativeToolScope(userId,scope)
    if (chat && !scope?.scheduledRead) {
      const runtime = chat.runtime ?? await (await import('./agent-kit-steps')).botRuntime(userId, chat.botId)
      if (runtime.modelSelection?.type === 'api_key') {
        // Paid fallback requires authority tied to this execution and tool call.
        const execution = chat.executionId ?? scope?.turnId
        if (!execution || !callId) return { ok: false as const, error: 'searchUnavailable' as const, outcome: 'error' as const }
        const { managedByokSearch } = await import('@/lib/search/managed-byok')
        try { return await managedByokSearch(input, { ownerId: userId, botId: chat.botId, selection: runtime.modelSelection, execution, callId, signal }) }
        catch {
          signal?.throwIfAborted()
          return { ok: false as const, error: 'searchUnavailable' as const, outcome: 'error' as const }
        }
      }
    }
    return webSearch(input.query, { userId, caller: 'coordinator' }, { limit: input.limit, signal })
  }, callId)
}

export async function webFetchStep(userId: string, input: { url: string }, scope?: NativeToolScope, signal?: AbortSignal) {
  'use step'
  await assertNativeToolScope(userId, scope)
  const { webScrape } = await import('@/lib/search')
  const result = await webScrape(input.url, { userId, caller: 'coordinator' }, { signal })
  return result.ok ? { ...result, untrustedContent: true } : result
}

/** Web work stays in the Bot chat; it never creates an agent_runs row. */
export async function startWebSubagent(userId: string, input: { botId: string; task: string; suggestionId?: string }, toolCallId: string, scope?: NativeToolScope) {
  'use step'
  await assertNativeToolScope(userId, scope)
  if (!toolCallId || toolCallId.length > 200) return { error: 'browserUnavailable' }
  const bot = (await pool.query('SELECT "workspaceId" FROM bots WHERE id=$1 AND "ownerId"=$2', [input.botId, userId])).rows[0]
  if (!bot) return { error: 'botUnavailable' }
  await (await import('@/lib/subscription-runtime')).authorizeSubscriptionWorkspace(userId, bot.workspaceId)
  const { SubagentStore } = await import('@/lib/cloud-computer/subagents')
  const { start } = await import('workflow/api')
  const { webSubagentWorkflow } = await import('@/workflows/subagent/workflow')
  const digest = createHash('sha256').update(JSON.stringify(input.suggestionId ? ['suggestion-web', userId, input.suggestionId] : ['web-subagent', userId, input.botId, toolCallId])).digest('hex')
  const id = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`
  const actor = { userId, workspaceId: bot.workspaceId as string }
  if (input.suggestionId) {
    const suggestion = await pool.query('SELECT 1 FROM suggestion_executions WHERE "suggestionId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND ("botId" IS NULL OR "botId"=$4)', [input.suggestionId, userId, actor.workspaceId, input.botId])
    if (!suggestion.rowCount) return { error: 'suggestionUnavailable' }
  }
  const row = await new SubagentStore(pool).create(actor, input.botId, input.task, id)
  if (input.suggestionId) await pool.query(`UPDATE suggestion_executions SET status='running',"subagentId"=$5,"botId"=$4 WHERE "suggestionId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND ("botId" IS NULL OR "botId"=$4) AND ("subagentId" IS NULL OR "subagentId"=$5)`, [input.suggestionId, userId, actor.workspaceId, input.botId, id])
  await start(webSubagentWorkflow, [actor, input.botId, row.id])
  return { subagentId: row.id, state: row.status, botId: input.botId }
}

/** Host-owned identity and native fence are not model arguments. */
export async function personalWrite(userId:string, botId:string | null, executionId:string, call:import('@/lib/operations/model-write-tools').ModelWriteCall, scope?:NativeToolScope) {
  'use step'
  if(scope?.scheduledRead)throw new FatalError('scheduleToolNotAllowed')
  await assertNativeToolScope(userId,scope)
  const { WRITE_TOOL_APPS } = await import('@/lib/app-policy/apps')
  const app = WRITE_TOOL_APPS[call.action]
  if (botId && app) {
    const { botMayUseApp } = await import('@/lib/app-policy/store')
    if (!(await botMayUseApp(botId, app, userId))) return { error: 'integrationBlockedByWorkspace' }
  }
  const { personalWriteFromRun } = await import('@/lib/operations/write-runtime')
  return personalWriteFromRun(userId,botId,executionId,call,scope?.holder!==undefined?scope:undefined)
}
/** Durable personal intake; existing issue receipts recover a crash before routing. */
export async function intakeFactoryRequest(userId: string, input: import('@/lib/factory/intake').IntakeInput, scope: NativeToolScope | undefined, botId: string) {
  'use step'
  await assertNativeToolScope(userId, scope)
  return asToolResult(async () => {
    const { factoryForBot, factoryRequestSource } = await import('@/lib/factory/server')
    const { intakeRequest } = await import('@/lib/factory/intake')
    const store=factoryForBot(botId)
    const [source] = await factoryRequestSource(userId, botId, input.sourceEventId)
    return intakeRequest(input, {
      source:async () => source,
      create:async(body,key)=> source?.commandTaskId
        ? { id: (await (await import('@/lib/coordinator/issue-create')).createIssueFromRequest(userId, { sourceEventId: input.sourceEventId, title: body.title })).issueId }
        : (await import('@/lib/mcp/actions')).createIssue(userId,body,systemActor(botId),key),
      route:async route=>publicFactoryReceipt(await store.route(userId,route)),
    })
  })
}
export async function listFactoryRequestsScoped(userId:string,scope: NativeToolScope | undefined, botId: string) {
  'use step'
  await assertNativeToolScope(userId,scope)
  return asToolResult(async()=> (await import('@/lib/factory/server')).factoryRequestSource(userId,botId))
}
export async function readFactoryTask(userId:string,taskId:string,scope: NativeToolScope | undefined, botId: string) {
  'use step'
  await assertNativeToolScope(userId,scope)
  return asToolResult(async()=> (await import('@/lib/factory/public-task')).readFactoryTaskView(pool, (await import('@/lib/factory/server')).factoryForBot(botId), userId, taskId))
}
export async function resolveFactoryTaskScoped(userId:string,input: import('@/lib/factory/intake').ResolveInput,scope: NativeToolScope | undefined, botId: string) {
  'use step'
  await assertNativeToolScope(userId,scope)
  return asToolResult(async()=> publicFactoryReceipt(await (await import('@/lib/factory/server')).factoryForBot(botId).apply(userId,input.binding,input.eventId,input.change)))
}

export async function stopFactoryTaskScoped(userId:string,input:import('@/lib/factory/intake').StopInput,scope: NativeToolScope | undefined, botId: string) {
  'use step'
  await assertNativeToolScope(userId,scope)
  return asToolResult(async()=> publicFactoryReceipt(await (await import('@/lib/factory/server')).factoryForBot(botId).apply(userId,input.binding,input.eventId,{action:input.action,reason:input.reason})))
}

export async function dispatchFactoryTask(userId:string,input:import('@/lib/factory/dispatch').FactoryDispatchInput,scope: NativeToolScope | undefined, botId: string) {
  'use step'
  await assertNativeToolScope(userId,scope)
  return asToolResult(async()=> publicFactoryReceipt(await (await import('@/lib/factory/runtime')).factoryRuntimeForBot(botId).dispatch(userId,input)))
}
export async function recoverFactoryCheck(userId:string,input:import('@/lib/factory/check-recovery').FactoryCheckRecoveryInput,sdkToolCallId:string,scope: NativeToolScope | undefined, botId: string) {
  'use step'
  await assertNativeToolScope(userId,scope)
  if (!issueMutationsEnabled()) return {error:'issue_mutations_unavailable'}
  return asToolResult(async()=> publicFactoryReceipt(await (await import('@/lib/factory/runtime')).factoryRuntimeForBot(botId).recoverCheck(userId,input,sdkToolCallId)))
}
export async function listFactoryQuestionsScoped(userId:string,taskId:string,scope: NativeToolScope | undefined, botId: string) {
  'use step'
  await assertNativeToolScope(userId,scope)
  return asToolResult(async()=> (await import('@/lib/factory/runtime')).factoryRuntimeForBot(botId).questions.list(userId,taskId))
}
export async function answerFactoryContextScoped(userId:string,input:import('@/lib/factory/questions/contract').ContextQuestionAnswer,scope: NativeToolScope | undefined, botId: string) {
  'use step'
  await assertNativeToolScope(userId,scope)
  return asToolResult(async()=> (await import('@/lib/factory/runtime')).factoryRuntimeForBot(botId).questions.answer({source:'orchestrator',userId},input))
}
export async function escalateFactoryQuestionScoped(userId:string,input:import('zod').z.infer<typeof import('@/lib/factory/questions/contract').questionEscalationSchema>,scope: NativeToolScope | undefined, botId: string) {
  'use step'
  await assertNativeToolScope(userId,scope)
  return asToolResult(async()=> (await import('@/lib/factory/runtime')).factoryRuntimeForBot(botId).questions.escalate(userId,input))
}

/** Scheduling is bound to a host-identified user message and its current chat. */
export async function scheduleCommand(userId:string,botId:string|null,sourceEventId:string|undefined,input:import('@/lib/schedules/contract').Command,scope?:NativeToolScope){
  'use step'
  await assertNativeToolScope(userId,scope)
  const {executeScheduleCommand}=await import('@/lib/schedules/runtime')
  return executeScheduleCommand(userId,botId,sourceEventId,input)
}
