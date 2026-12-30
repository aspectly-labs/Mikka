import { readRunFailure, type RunFailure } from '@mikka/protocol/run-failure'
import type { SystemEventData } from '@mikka/protocol/slash-commands'
import { readCompactRunFailure, runFailureBrief, type CompactRunFailure } from './run-failure-projection'
import 'server-only'
import { runtimeEnv } from '@/lib/env/server'
import { runDecisionWarnings, type ProjectDecisionWarning } from './project-decision-warnings'
import type { ExecutionIdentity } from './execution-identity'
import { personalMailboxEnabled } from './personal-mailbox-config'
import { byosEnabled } from './cloud-computer-flag'
import { snapshotMailboxTools } from '@/lib/personal-mailbox-capability'
import { freezeWorkerDefinition } from '@/lib/agent-kit/worker'
import type { AgentExecution } from '@/lib/agent-kit/store'
import { and, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { ActionFailureError } from '@/lib/action-error'
import { db, pool, withDatabaseClient } from '@/lib/db'
import { isCatalogId } from '@/lib/model-catalog'
import { hasNativeExecutionAccount } from '@/lib/factory/profile-native-session'
import { nativeRunBinding } from '@/lib/computer/native-run-binding'
import type { RunModel } from '@/lib/computer/run-model'
import { agents, agentRuns, bots, deviceRepos, devices, issues, runChunks, type SupportedHarness } from '@/lib/db/schema'
import { ensureDeviceRepository } from '@/lib/device-repositories'
import { localExecutionHarnesses } from '@/lib/device-agents'
import { runWaitingDeviceId } from '@/lib/run-waiting-for'
import { deviceSessionOpen } from '@/lib/device-presence'
import { daemonTestMode, normalizeRepository } from '@mikka/protocol/repository'
import { issueVisibility, type IssueReader } from '@/lib/issue-visibility'
import { workspaceRunView } from '@/lib/run-visibility'
import { issueForUser } from '@/lib/issue-access'
import { tiptapToText } from '@/lib/tiptap-text'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { runPromptParts } from '@/lib/run-prompt'
import { dispatchInput, dispatchRequestKey, type DispatchInput, type DispatchResult } from '@/lib/run-dispatch'
import { agentProfileReferenceSchema, BUILTIN_AGENT_PROFILE_ID } from '@/lib/factory/agent-profile-reference'
import { stopOwnedRun } from '@/lib/run-control'
import { resolveStopTargets } from '@/lib/threads/read'
import { afterRunEnded } from '@/lib/run-completion-effects'
import { runBotName } from '@/lib/run-bot-name'
import { requireTaskWorkspace } from '@/lib/task-workspace'
import { resolveRunOrigin, type RunOrigin, type RunOriginRef } from '@/lib/run-origin'
import {
  factoryRunModel,
  queueDelegatedRunWith,
  queueProviderFallbackRunWith,
  type FactoryRunSelection,
  type LocalDispatchInput,
} from './agent-runs-dispatch'
import { readRunMessages } from './agent-runs-messages'

export { addRunMessage, type AccountPeerMessageAdmission } from './agent-runs-messages'
export type { FactoryRunSelection } from './agent-runs-dispatch'

/** Which entry asked for the run. `source` keeps its own legacy meaning
 * ('mcp' only); `origin`/`originRef` are the evidence-only provenance. */
export interface RunDispatchOrigin { source?: 'mcp' | null; origin?: RunOrigin; originRef?: RunOriginRef | null }

// Run operations for one person, by user id. The agent actions call these
// with the session's user; the Coordinator calls them with its owner's.

export type RunAgentProfile = Pick<NonNullable<RunModel['agentProfile']>, 'profileId' | 'name' | 'version' | 'digest' | 'source' | 'reason'>

export interface RunView {
  /** Public provenance only; never the private role instructions, skills or account reference. */
  agentProfile?: RunAgentProfile | null
  model?: string | null
  modelSource?: string | null
  /** Owner-only trusted provenance; omitted from workspace summaries and null on historical runs. */
  executionIdentity?: ExecutionIdentity | null
  id: string
  pauseReason?: 'human_control' | 'quota_exhausted' | null
  waitFor?: string
  issueId: string | null
  agentId: string
  /** The Bot that dispatched the run; `harness` is the Agent that executes it (R-78). */
  agentName: string
  harness: SupportedHarness
  status: string
  /** How it came out once it ended (R-52); null while running or not judged yet. */
  outcome?: string | null
  kind: string
  stopReason: string | null
  error: string | null
  /** Full diagnostics are owner-only; brief and teammate reads contain only compact fields. */
  failureDetails?: RunFailure | CompactRunFailure | null
  report: Record<string, unknown> | null
  createdAt: Date
  startedAt: Date | null
  finishedAt: Date | null
}

export interface RunDetail {
  decisionWarnings?: ProjectDecisionWarning[]
  run: RunView
  chunks: Record<string, unknown>[]
  messages: { id: string; text: string; createdAt: Date; sourceRunId?: string | null; editable?: boolean; submissionId?: string | null; systemEvent?: SystemEventData }[]
}

export const runViewColumns = {
  agentProfile: sql<RunAgentProfile | null>`case when ${agentRuns.agentDefinition}->'agentProfile' is null then null else jsonb_build_object(
    'profileId',${agentRuns.agentDefinition}->'agentProfile'->'profileId', 'name',${agentRuns.agentDefinition}->'agentProfile'->'name',
    'version',${agentRuns.agentDefinition}->'agentProfile'->'version', 'digest',${agentRuns.agentDefinition}->'agentProfile'->'digest',
    'source',${agentRuns.agentDefinition}->'agentProfile'->'source', 'reason',${agentRuns.agentDefinition}->'agentProfile'->'reason') end`,
  model: sql<string | null>`${agentRuns.agentDefinition}->>'model'`,
  modelSource: sql<string | null>`${agentRuns.agentDefinition}->>'modelSource'`,
  executionIdentity: sql<ExecutionIdentity | null>`${agentRuns.agentDefinition}->'executionIdentity'`,
  id: agentRuns.id, issueId: agentRuns.issueId, agentId: agentRuns.agentId, agentName: runBotName,
  harness: sql<SupportedHarness>`coalesce(${agentRuns.agentDefinition}->>'harness', ${agents.harness})`, status: agentRuns.status, outcome: agentRuns.outcome, pauseReason: agentRuns.pauseReason, kind: agentRuns.kind, stopReason: agentRuns.stopReason,
  error: agentRuns.error, report: agentRuns.report, failureDetails: agentRuns.failureDetails, createdAt: agentRuns.createdAt,
  startedAt: agentRuns.startedAt, finishedAt: agentRuns.finishedAt,
}

/**
 * `runViewColumns` for list reads (citations, the inbox): no provenance, the
 * report holds only its `summary` and the error only its first non-blank line,
 * exactly what `runSummaryText` reads from them.
 */
const { agentProfile: _profile, model: _model, modelSource: _modelSource, executionIdentity: _identity, ...runBriefColumns } = runViewColumns
const runBriefViewColumns = {
  ...runBriefColumns,
  failureDetails: runFailureBrief,
  report: sql<Record<string, unknown> | null>`case when jsonb_typeof(${agentRuns.report}) = 'object' then jsonb_build_object('summary', ${agentRuns.report}->'summary') end`,
  error: sql<string | null>`substring(${agentRuns.error} from '[^\\n]*\\S[^\\n]*')`,
}

/**
 * Queues one run of one agent against one issue. The daemon picks it up on its
 * next poll, claims it, and reports back through `/v1/runs/:runId/complete`.
 * `note` is extra direction for this run only, after the issue.
 */
export async function queueRun(userId: string, input: LocalDispatchInput, botId: string | null = null, execution?: AgentExecution, requestEventId?: string, dispatch: RunDispatchOrigin = {}) {
  return queueAdmittedRun(userId, input, botId, execution, requestEventId, { source: dispatch.source ?? null, origin: dispatch.origin ?? 'web', originRef: dispatch.originRef ?? null })
}

/** Only the Factory/Skill host calls this with an already-open transaction.
 * Repository ids identify prior scheduling metadata; they confer no authority. */
export async function queueFactoryRun(tx: import('pg').PoolClient, userId: string, input: DispatchInput,
  botId: string | null = null, context?: import('./factory/dispatch').FactoryQueueContext, sourceRunId?: string, selection: FactoryRunSelection & { sibling?: { parentRunId: string; prompt: string } } = {}): Promise<DispatchResult> {
  const parsed = dispatchInput.safeParse(input)
  if (!parsed.success || Boolean(context) === Boolean(sourceRunId)) throw new ActionFailureError('runInvalid')
  const { factoryDispatchDatabase } = await import('./factory/transaction')
  const executor = factoryDispatchDatabase(tx)
  return withDatabaseClient(tx, async () => {
    const [repo] = await executor.select().from(deviceRepos).where(and(eq(deviceRepos.id, parsed.data.deviceRepoId), eq(deviceRepos.userId, userId))).limit(1)
    if (!repo?.remoteUrl) throw new ActionFailureError('agentRepoMissing')
    const [source] = sourceRunId ? await executor.select({ botId: agentRuns.botId, definition: agentRuns.agentDefinition }).from(agentRuns)
      .where(and(eq(agentRuns.id, sourceRunId), eq(agentRuns.userId, userId), eq(agentRuns.issueId, parsed.data.issueId),
        eq(agentRuns.agentId, parsed.data.agentId), eq(agentRuns.deviceRepoId, parsed.data.deviceRepoId))).limit(1) : []
    if (sourceRunId && !source) throw new ActionFailureError('runInvalid')
    if (source) botId = source.botId
    let requestEventId = source?.definition?.repositoryAdmission?.requestEventId
    let profileStage: string = 'execute'
    if (context) {
      const { rows: [event] } = await tx.query(`SELECT e.payload,a.stage FROM coordinator_events e
        JOIN factory_tasks t ON t."sourceEventId"=e.id AND t."userId"=e."userId" AND t."botId" IS NOT DISTINCT FROM e."botId"
        JOIN issues i ON i.id=t."issueId"
        JOIN factory_attempts a ON a."taskId"=t.id AND a.id=t."attemptId"
        WHERE e.id=$1 AND e."userId"=$2 AND (e."issueId" IS NULL OR e."issueId"=$3) AND e."botId" IS NOT DISTINCT FROM $4::uuid
          AND e.kind='user_message' AND t."issueId"=$3 AND a.id=$5 AND t.status NOT IN ('cancelled','revoked')
          AND i."ownershipState"='bound' AND t."workspaceId"=i."workspaceId"`, [context.sourceEventId, userId, parsed.data.issueId, botId, context.attemptId])
      if (!event) throw new ActionFailureError('runInvalid')
      profileStage = event.stage
      // The public Factory tool shares this queue with host-selected stages.
      // Only a stored user choice can select Default on the public path;
      // independent checks and frozen continuations keep the host's selection.
      if (!selection.model?.trim()) {
        const profile = agentProfileReferenceSchema.safeParse(event.payload?.profileId)
        if (profile.success && (profile.data === BUILTIN_AGENT_PROFILE_ID || parsed.data.profileId === BUILTIN_AGENT_PROFILE_ID)) parsed.data.profileId = profile.data
        else if (parsed.data.profileId === BUILTIN_AGENT_PROFILE_ID) throw new ActionFailureError('runInvalid')
      }
      // Even malformed destination data must reach the strict host-bound
      // admission check; an unbound ordinary chat request remains valid intake.
      if (Object.hasOwn(event.payload ?? {}, 'taskDestination')) requestEventId = context.sourceEventId
    }
    const { execution, origin: selectedOrigin, originRef: selectedOriginRef, sibling, ...chosen } = selection
    if (sibling && (context?.stage !== 'execute' || !selection.threadRunId || context.previousRunId))
      throw new ActionFailureError('runInvalid')
    const runModel = await factoryRunModel(userId, botId, parsed.data.agentId, chosen, source?.definition,
      parsed.data.profileId, profileStage, parsed.data.issueId, tx)
    const result = await queueAdmittedRun(userId, { ...parsed.data, ...runModel,
      ...(sibling ? { fork: { parentRunId: sibling.parentRunId } } : {}), threadRunId: selection.threadRunId ?? sourceRunId, ...(chosen.pinnedDeviceId ? { pinnedDeviceId: chosen.pinnedDeviceId } : {}), ...(profileStage === 'spec' || chosen.readOnly || context?.readOnly ? { readOnly: true } : {}), repo: repo.remoteUrl, requestKey: parsed.data.requestKey ?? (context ? `factory:${context.attemptId}` : undefined) }, botId, execution, requestEventId,
      { source: null, ...resolveRunOrigin({ explicit: selectedOrigin ? { origin: selectedOrigin, originRef: selectedOriginRef } : null, defaultOrigin: 'factory' }) },
      { executor, repo, client: tx, sourceRunId, factoryContext: context, siblingPrompt: sibling?.prompt })
    const [run] = await executor.select({ status: agentRuns.status }).from(agentRuns).where(and(eq(agentRuns.id, result.runId), eq(agentRuns.userId, userId))).limit(1)
    if (!run) throw new ActionFailureError('runInvalid')
    // BE-13: the target device cannot take the run right now -> one reason-coded event, same transaction.
    const { recordFactoryDispatchFailure } = await import('./factory/dispatch-recovery')
    await recordFactoryDispatchFailure(tx, userId, result.runId, context?.attemptId ?? null)
    return { runId: result.runId, status: run.status, replayed: result.replayed ?? false }
  })
}

/** Host-only provider recovery. */
export async function queueProviderFallbackRun(tx: import('pg').PoolClient, userId: string, source: typeof agentRuns.$inferSelect,
  input: RunModel & { agentId: string; deviceRepoId: string }) {
  return queueProviderFallbackRunWith(tx, userId, source, input, queueAdmittedRun)
}

async function queueAdmittedRun(userId: string, input: Omit<LocalDispatchInput, 'model'> & { model?: string }, botId: string | null, execution?: AgentExecution,
  requestEventId?: string, dispatch: { source: 'mcp' | null; origin: RunOrigin; originRef: RunOriginRef | null } = { source: null, origin: 'web', originRef: null },
  internal?: { executor: Pick<typeof db, 'select' | 'transaction'>; repo: typeof deviceRepos.$inferSelect; client: import('pg').PoolClient; sourceRunId?: string; frozenSourceRunId?: string; workspaceHint?: string | null; siblingPrompt?: string; factoryContext?: import('./factory/dispatch').FactoryQueueContext }) {
  const executor = internal?.executor ?? db
  // Every local run is frozen with its model, a Factory or Skill run included: a caller that left it out fails here, before anything is read or written.
  if (typeof input.model !== 'string' || !input.model.trim() || input.model.trim() === 'auto') {
    console.error(JSON.stringify({ msg: 'local_run_model_missing', threadRunId: input.threadRunId ?? null, issueId: input.issueId, agentId: input.agentId }))
    throw new ActionFailureError('runModelMissing')
  }
  const parsed = z.object({ issueId: z.uuid(), agentId: z.uuid(), repo: z.string().trim().min(1).max(4_000), note: z.string().trim().max(10_000).optional(), requestKey: dispatchRequestKey.optional(), model: z.string().trim().min(1).max(128).optional(), pinnedDeviceId: z.uuid().optional(), readOnly: z.boolean().optional(), apiKeyId: z.uuid().optional(), subscriptionBindingId: z.uuid().optional() }).refine(value => !(value.apiKeyId && value.subscriptionBindingId)).safeParse(input)
  if (!parsed.success) throw new ActionFailureError('runInvalid')
  try { normalizeRepository(parsed.data.repo, { allowFile: daemonTestMode(runtimeEnv()) }) } catch (error) { throw new ActionFailureError('repoPathInvalid', undefined, undefined, { cause: error }) }
  const issue = await issueForUser(userId, parsed.data.issueId, false, executor)
  if (!issue || issue.ownershipState !== 'bound' || !issue.workspaceId) throw new ActionFailureError('issueNotFound')
  // A task already owns its tenant. A bot-less dispatch and a continuation
  // must use that tenant rather than the account's personal default.
  const workspaceId = issue.workspaceId
  if (internal?.workspaceHint && internal.workspaceHint !== workspaceId) throw new ActionFailureError('executionAccountUnavailable')
  const [agent] = await executor.select().from(agents)
    .where(and(eq(agents.id, parsed.data.agentId), eq(agents.userId, userId))).limit(1)
  if (!agent?.deviceId) throw new ActionFailureError('agentNoDevice')
  const [device] = await executor.select().from(devices).where(and(eq(devices.id, agent.deviceId), eq(devices.ownerId, userId), eq(devices.kind, 'local'))).limit(1)
  if (!device?.enabled || !localExecutionHarnesses(device.harnesses).includes(agent.harness)) throw new ActionFailureError('agentHarnessMissing')
  const repo = internal?.repo ?? await ensureDeviceRepository(userId, agent.deviceId, parsed.data.repo)
  const runId = crypto.randomUUID()
  const instructions = [agent.instructions, input.agentProfile?.instructions].filter(Boolean).join('\n\n')
  const { prompt, taskLength: promptTaskLength } = internal?.siblingPrompt !== undefined
    ? { prompt: internal.siblingPrompt, taskLength: internal.siblingPrompt.length }
    : runPromptParts(issue.title, tiptapToText(issue.content), instructions, parsed.data.note)
  const query = internal?.client ?? pool
  if (botId) {
    const botWorkspaceId = (await query.query<{ workspaceId: string }>('SELECT "workspaceId" FROM bots WHERE id=$1 AND "ownerId"=$2', [botId, userId])).rows[0]?.workspaceId
    if (!botWorkspaceId) throw new ActionFailureError('botNotFound')
    if (botWorkspaceId !== workspaceId) throw new ActionFailureError('runInvalid', { reason: 'botUnavailable' })
  }
  const harness = agent.harness
  const native = harness === 'codex' || harness === 'claude_code'
  const previousId = input.threadRunId ?? input.fork?.parentRunId
  let { apiKeyId, subscriptionBindingId } = parsed.data
  let modelDispatch = input.modelDispatch
  const model = parsed.data.model
  if (!model) throw new ActionFailureError('runModelMissing')
  // Never turn a bare continuation into today's default account. The frozen
  // parent is the only implicit authority, even for a new sibling worktree.
  if (native && previousId && !apiKeyId && !subscriptionBindingId && !modelDispatch?.entry) {
    const [parent] = await executor.select({ definition: agentRuns.agentDefinition }).from(agentRuns).where(and(
      eq(agentRuns.id, previousId), eq(agentRuns.userId, userId), eq(agentRuns.workspaceId, workspaceId),
      eq(agentRuns.issueId, issue.id), eq(agentRuns.agentId, agent.id), isNull(agentRuns.deletedAt))).limit(1)
    const previous = parent?.definition
    if (!previous || previous.harness !== agent.harness || previous.model !== model ||
        !hasNativeExecutionAccount(previous) || (previous.credits && previous.modelDispatch?.entry?.source.kind !== 'credits'))
      throw new ActionFailureError('executionAccountUnavailable')
    apiKeyId = previous.apiKey?.keyId
    subscriptionBindingId = previous.subscription?.bindingId
    modelDispatch = previous.modelDispatch
  }
  let found = byosEnabled() && !apiKeyId && modelDispatch?.entry?.source.kind !== 'credits'
    ? await nativeRunBinding(query, userId, agent.id, agent.harness, workspaceId, subscriptionBindingId) : null
  if (!subscriptionBindingId && found?.modelId !== model) found = null
  // A fresh, model-only local request may name an offered subscription
  // before this Agent has a binding. Resolve it once and freeze that account.
  if (native && !previousId && !apiKeyId && !subscriptionBindingId && !modelDispatch?.entry && !found && !isCatalogId(model)) {
    const { chooseLocalRunModel } = await import('./computer/run-model')
    const chosen = await chooseLocalRunModel(pool, { ownerId: userId, workspaceId, botId },
      { id: agent.id, deviceId: device.id, harness }, model, undefined, undefined, undefined, true)
    if ('error' in chosen || chosen.model !== model || !chosen.modelDispatch?.entry)
      throw new ActionFailureError('executionAccountUnavailable')
    apiKeyId = chosen.apiKeyId
    subscriptionBindingId = chosen.subscriptionBindingId
    modelDispatch = { ...chosen.modelDispatch, ...modelDispatch, entry: chosen.modelDispatch.entry }
    found = subscriptionBindingId && byosEnabled()
      ? await nativeRunBinding(query, userId, agent.id, agent.harness, workspaceId, subscriptionBindingId) : null
  }
  if (subscriptionBindingId && (!found || model !== found.modelId)) throw new ActionFailureError('executionAccountUnavailable')
  const { subscription, apiKey, credits } = await (await import('./run-credential-source')).runCredentialSource(query, {
    ownerId: userId, workspaceId, harness: agent.harness, model, keyId: apiKeyId, subscription: found,
    selection: { modelDispatch, subscriptionBindingId },
  })
  if ((apiKeyId && apiKey?.keyId !== apiKeyId) || (native && !subscription && !apiKey && !credits))
    throw new ActionFailureError('executionAccountUnavailable')
  const mailboxEnabled = personalMailboxEnabled()
  let mailboxScope: { botId: string | null; workspaceId: string } | undefined
  if (mailboxEnabled && snapshotMailboxTools(execution?.snapshot).length) {
    const [bot] = botId ? await executor.select({ workspaceId: bots.workspaceId }).from(bots)
      .where(and(eq(bots.id, botId), eq(bots.ownerId, userId))).limit(1) : []
    if (botId && !bot) throw new ActionFailureError('runInvalid')
    mailboxScope = { botId, workspaceId }
  }
  const agentDefinition = freezeWorkerDefinition({ harness: agent.harness, instructions, prompt, parent: execution?.snapshot ?? null, executionId: execution?.id ?? null, subscription, apiKey, credits, model, modelDispatch, agentProfile: input.agentProfile, policyCeiling: input.policyCeiling, pinnedDeviceId: parsed.data.pinnedDeviceId, mailboxEnabled, mailboxScope, readOnly: parsed.data.readOnly })
  if (modelDispatch && !botId) {
    // Bot-less preferences belong to the actual execution workspace. Persist
    // that scope now so health/recovery never consult another workspace later.
    const { freezeExecutionIdentity, rethrowIdentityFailure } = await import('./execution-identity')
    agentDefinition.executionIdentity = await freezeExecutionIdentity(query, { userId, botId, deviceId: agent.deviceId, agentDefinition }, undefined, workspaceId)
      .catch(rethrowIdentityFailure)
  }
  const admission = { id: runId, userId, botId, issueId: issue.id, agentId: agent.id, deviceId: agent.deviceId,
    threadSubmissionId: input.threadSubmissionId,
    deviceRepoId: repo.id, prompt, promptTaskLength, source: dispatch.source, origin: dispatch.origin, originRef: dispatch.originRef, definition: agentDefinition, profileSourceRunId: input.threadRunId, refreshTaskEnvironment: input.refreshTaskEnvironment, ...(input.pinnedEnvironmentId !== undefined ? { pinnedEnvironmentId: input.pinnedEnvironmentId } : {}), factoryContext: internal?.factoryContext, ...(requestEventId ? { requestEventId } : {}), ...(parsed.data.requestKey ? { dispatch: { issueId: issue.id, agentId: agent.id, deviceRepoId: repo.id, note: parsed.data.note, requestKey: parsed.data.requestKey, ...(parsed.data.subscriptionBindingId ? { subscriptionBindingId: parsed.data.subscriptionBindingId } : {}) } } : {}), ...(internal ? { continuation: true, sourceRunId: internal.sourceRunId, frozenSourceRunId: internal.frozenSourceRunId } : {}), ...(input.delegation ? { delegation: input.delegation, continuation: true } : {}), ...(input.fork ? { fork: input.fork } : {}) }
  if (!internal || internal.sourceRunId)
    return (await import('./factory/local-entry')).queueLocalFactoryEntry(admission, workspaceId, parsed.data.note, internal?.client)
  return (await import('@/lib/run-admission-store')).acceptLocalRun(admission, internal.client)
}

/** A live run's own delegation surface (docs/factory/3089-run-delegation.md, #3089). */
export async function queueDelegatedRun(parentRunId: string, userId: string, input: { task: string; requestKey: string }) {
  return queueDelegatedRunWith(parentRunId, userId, input, queueAdmittedRun)
}

/** Which runs `userId` may see: their own (on no task or a visible task) and teammates' runs on shared visible tasks. */
export async function runVisibilityPredicate(reader: IssueReader) {
  const userId = typeof reader === 'string' ? reader : reader.id
  // Current tenant membership and the joined Task authorize the Run. Team
  // naming rows and a preliminary Run-to-Task lookup do not enter this gate.
  const visibility = await issueVisibility(reader)
  const tenant = visibility.workspaceIds.length ? inArray(agentRuns.workspaceId, visibility.workspaceIds) : sql`false`
  const task = and(visibility.predicate, eq(agentRuns.workspaceId, issues.workspaceId))
  // Task-bound runs use the exact same Task gate for every reader. Factoring
  // it once avoids sending and evaluating the full recursive ACL twice.
  return and(tenant, or(and(eq(agentRuns.userId, userId), isNull(agentRuns.issueId)), task))
}

type RunListFilter = { issueId?: string; activeOnly?: boolean; limit?: number }

function runListFilter(input: RunListFilter) {
  return and(
    input.issueId ? eq(agentRuns.issueId, input.issueId) : undefined,
    input.activeOnly ? inArray(agentRuns.status, [...UNFINISHED_RUN_STATUSES]) : undefined,
  )
}

/** The run states returned by MCP lists, including the list nested in a Task.
 * As in workspaceRunView, teammates see the harness label and no private stop reason. */
export async function visibleRunStates(userId: string, input: RunListFilter) {
  if (input.issueId && !z.uuid().safeParse(input.issueId).success) return []
  const visible = await runVisibilityPredicate(userId)
  return db.select({
    id: agentRuns.id, issueId: agentRuns.issueId, status: agentRuns.status, createdAt: agentRuns.createdAt,
    agentName: sql<string>`case when ${agentRuns.userId}=${userId} then ${runBotName} else ${runViewColumns.harness} end`,
    stopReason: sql<RunView['stopReason']>`case when ${agentRuns.userId}=${userId} then ${agentRuns.stopReason} end`,
  }).from(agentRuns).innerJoin(agents, eq(agents.id, agentRuns.agentId)).leftJoin(issues, eq(issues.id, agentRuns.issueId))
    .where(and(visible, runListFilter(input))).orderBy(desc(agentRuns.createdAt), desc(agentRuns.id))
    .limit(Math.max(1, Math.min(input.limit ?? 20, 100)))
}

/** Every surface uses this gate. Workspace membership never grants run control,
 * personal agent/session access, or raw transcript access.
 * `teams` remains a legacy compatibility hint with no authorization role.
 * `brief`: the list projection (`runBriefViewColumns`), for callers that show a run's name, state and summary only. */
export async function visibleRuns(reader: IssueReader, input: RunListFilter & { runIds?: string[]; brief?: boolean } = {}): Promise<RunView[]> {
  const userId = typeof reader === 'string' ? reader : reader.id
  if (input.issueId && !z.uuid().safeParse(input.issueId).success) return []
  if (input.runIds && (!input.runIds.length || input.runIds.some(id => !z.uuid().safeParse(id).success))) return []
  const visible = await runVisibilityPredicate(reader)
  const rows = await db.select({ ...(input.brief ? runBriefViewColumns : runViewColumns),
    failureDetails: input.brief ? runFailureBrief : sql<RunFailure | CompactRunFailure | null>`case when ${agentRuns.userId}=${userId} then ${agentRuns.failureDetails} else ${runFailureBrief} end`, ownerId: agentRuns.userId, waitDeviceId: agentRuns.deviceId, deviceOnline: sql<boolean>`coalesce(${deviceSessionOpen}, false)`, deviceEnabled: devices.enabled }).from(agentRuns)
    .innerJoin(agents, eq(agents.id, agentRuns.agentId)).leftJoin(issues, eq(issues.id, agentRuns.issueId)).leftJoin(devices, eq(devices.id, agentRuns.deviceId))
    .where(and(
      visible,
      runListFilter(input),
      input.runIds ? inArray(agentRuns.id, input.runIds) : undefined,
    )).orderBy(desc(agentRuns.createdAt), desc(agentRuns.id)).limit(Math.max(1, Math.min(input.limit ?? 20, 100)))
  return rows.map(({ ownerId, waitDeviceId, deviceOnline, deviceEnabled, ...run }) => {
    const waitFor = runWaitingDeviceId(userId, { ownerId, status: run.status, deviceId: waitDeviceId, deviceEnabled, deviceOnline })
    return ownerId === userId ? { ...run, failureDetails: input.brief ? readCompactRunFailure(run.failureDetails) : readRunFailure(run.failureDetails), ...(waitFor ? { waitFor } : {}) } : workspaceRunView(run)
  })
}

const RUN_CHUNKS_LIMIT = 5_000

export async function readRun(
  userId: string,
  runId: string,
  history: 'full' | 'latest-events' = 'full',
  options?: { chunkLimit?: number; messageLimit?: number },
): Promise<RunDetail | null> {
  const [run] = await visibleRuns(userId, { runIds: [runId], limit: 1 })
  if (!run) return null
  // Empty agentId is the deliberately restricted teammate projection.
  if (!run.agentId) return { run, chunks: [], messages: [] }
  const chunksForRun = db.select({ chunk: runChunks.chunk }).from(runChunks).where(eq(runChunks.runId, run.id))
  const chunkLimit = history === 'full'
    ? Math.max(1, Math.min(options?.chunkLimit ?? RUN_CHUNKS_LIMIT, RUN_CHUNKS_LIMIT))
    : 5
  const chunks = (await chunksForRun.orderBy(desc(runChunks.seq)).limit(chunkLimit)).reverse()
  const messages = history === 'full' ? await readRunMessages(userId, [run.id], { limit: options?.messageLimit }) : []
  const decisionWarnings = await runDecisionWarnings(pool, userId, run.id)
  return { run, chunks: chunks.map(row => row.chunk), messages, decisionWarnings }
}

/** Asks the daemon to stop the run; it repeats until the run has ended. */
export async function requestRunStop(userId: string, runId: string, scope: 'chain' | 'exact' = 'chain'): Promise<{ stoppedRunIds: string[] }> {
  const parsed = z.uuid().safeParse(runId)
  if (!parsed.success) throw new ActionFailureError('runNotFound')
  const [authorized] = await db.select({ workspaceId: agentRuns.workspaceId, botId: agentRuns.botId, issueId: agentRuns.issueId }).from(agentRuns)
    .where(and(eq(agentRuns.id, parsed.data), eq(agentRuns.userId, userId))).limit(1)
  if (!authorized?.workspaceId) throw new ActionFailureError('runNotFound')
  await requireTaskWorkspace(userId, authorized.workspaceId)
  // BE-18 (Tech Lead): stop acts on the requested run and every later attempt of its chain
  // (question continuations and retryOf reruns, same owner + issue only; lib/threads/read.ts).
  const target = await resolveStopTargets(pool, userId, parsed.data)
  if (target.kind === 'notFound') throw new ActionFailureError('runNotFound')
  // A successor may have started since the caller resolved the Thread.
  // Pin the write to the observed execution even if that race happens again.
  if (scope === 'exact' && target.latestRunId !== parsed.data) throw new ActionFailureError('threadReplaced')
  if (target.kind === 'chainEnded') throw new ActionFailureError('runChainEnded', { latestRunId: target.latestRunId })
  const stoppedRunIds: string[] = []
  for (const id of scope === 'exact' ? [parsed.data] : target.runIds) {
    try {
      await afterRunStop(userId, id, await stopOwnedRun(db, userId, id, true))
      stoppedRunIds.push(id)
    } catch (error) {
      if (!(error instanceof ActionFailureError && error.code === 'runNotFound')) throw error
    }
  }
  if (!stoppedRunIds.length) throw new ActionFailureError('runChainEnded', { latestRunId: target.latestRunId })
  await stopThreadSubscription(userId, parsed.data, authorized)
  return { stoppedRunIds }
}

/** Shared post-commit effects for owner stops and atomic thread replacement. */
export async function afterRunStop(userId: string, id: string, ended: boolean) {
  if (ended) return afterRunEnded(userId, id)
  // A refused startup may have no lifecycle/daemon to acknowledge this stop.
  const binding = (await pool.query('SELECT "workspaceId" FROM computer_run_bindings WHERE "runId"=$1 AND "ownerId"=$2', [id, userId])).rows[0]
  if (binding) await (await import('@/lib/cloud-computer/thread-machines')).acknowledgeQueuedThreadStop(pool, { userId, workspaceId: binding.workspaceId }, id)
}

export async function stopThreadSubscription(userId: string, id: string, authorized: { workspaceId: string | null; issueId: string | null; botId: string | null }) {
  if (authorized.workspaceId && authorized.botId && authorized.issueId && (await import('./eve/integration-events')).eveEventSubscriptionsEnabled()) {
    try {
      await (await import('./eve/thread-pr-subscriptions')).stopThreadPullRequest({
        id, userId, workspaceId: authorized.workspaceId, botId: authorized.botId, issueId: authorized.issueId,
      })
    } catch (error) { console.warn('Eve PR subscription cleanup failed', { cause: error instanceof Error ? error.name : 'unknown' }) }
  }
}
