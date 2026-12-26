import 'server-only'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { ActionFailureError } from '@/lib/action-error'
import { db, pool, withDatabaseClient } from '@/lib/db'
import { agents, agentRuns, deviceRepos, devices } from '@/lib/db/schema'
import { runtimeEnv } from '@/lib/env/server'
import { workerModelDispatchFromTarget, type WorkerModelDispatch } from '@/lib/agent-kit/worker'
import type { AgentExecution } from '@/lib/agent-kit/store'
import type { RunModel } from '@/lib/computer/run-model'
import { daemonTestMode, normalizeRepository } from '@mikka/protocol/repository'
import { issueForUser } from '@/lib/issue-access'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { resolveRunOrigin, type RunOrigin, type RunOriginRef } from '@/lib/run-origin'

export type LocalDispatchInput = {
  issueId: string
  agentId: string
  repo: string
  note?: string
  requestKey?: string
  /** Required (lib/computer/run-model.ts): a new run's from 优先使用的模型, a thread's next run its own; never left to the CLI. */
  model: string
  /** The host's original selection policy, never inferred from the required model argument. */
  modelDispatch?: WorkerModelDispatch
  agentProfile?: RunModel['agentProfile']
  policyCeiling?: RunModel['policyCeiling']
  /** The run this one continues, named when the model is missing. */
  threadRunId?: string
  refreshTaskEnvironment?: true
  pinnedEnvironmentId?: string | null
  pinnedDeviceId?: string
  readOnly?: boolean
  /** The API key the 优先使用的模型 entry names; the run uses it only when it may (lib/run-credential-source.ts). */
  apiKeyId?: string
  /** Exact server-selected identity; reauthorized for this owner, Agent and workspace at queue time. */
  subscriptionBindingId?: string
  /** Host-only: a live parent's worker delegation marker (lib/mcp/run-delegation.ts). */
  delegation?: { parentRunId: string }
  /** Non-destructive user Fork (#4073, ADR 2026-12-06-1325): independent sibling thread. */
  fork?: { parentRunId: string }
}

/** What the host already decided for a Factory run: its model and credential (lib/computer/run-model.ts), the computer it is pinned to, read-only. */
export type FactoryRunSelection = {
  threadRunId?: string
  model?: string
  subscriptionBindingId?: string
  apiKeyId?: string
  modelDispatch?: WorkerModelDispatch
  agentProfile?: RunModel['agentProfile']
  policyCeiling?: RunModel['policyCeiling']
  pinnedDeviceId?: string
  readOnly?: boolean
  execution?: AgentExecution
  /** Entry provenance the host already knows; not part of any dispatch digest. */
  origin?: RunOrigin
  originRef?: RunOriginRef | null
}

export type AdmittedRunFn = (
  userId: string,
  input: Omit<LocalDispatchInput, 'model'> & { model?: string },
  botId: string | null,
  execution?: AgentExecution,
  requestEventId?: string,
  dispatch?: { source: 'mcp' | null; origin: RunOrigin; originRef: RunOriginRef | null },
  internal?: {
    executor: Pick<typeof db, 'select' | 'transaction'>
    repo: typeof deviceRepos.$inferSelect
    client: import('pg').PoolClient
    sourceRunId?: string
    frozenSourceRunId?: string
    workspaceHint?: string | null
    factoryContext?: import('./factory/dispatch').FactoryQueueContext
  },
) => ReturnType<typeof import('@/lib/run-admission-store')['acceptLocalRun']>

/** Host-only provider recovery. The caller holds the source's Factory/issue/run
 * locks and commits its continuation receipt and frozen identity in this same
 * transaction. A different harness gets a new ordinary admission, never the
 * sourceRunId replay exception that is restricted to the original Agent. */
export async function queueProviderFallbackRunWith(
  tx: import('pg').PoolClient,
  userId: string,
  source: typeof agentRuns.$inferSelect,
  input: RunModel & { agentId: string; deviceRepoId: string },
  admitRun: AdmittedRunFn,
) {
  const invalid = () => new ActionFailureError('runInvalid', { reason: 'sourceRunMismatch' })
  if (source.userId !== userId || !source.issueId || !source.deviceRepoId || input.modelDispatch?.mode !== 'preference' ||
    Boolean(input.apiKeyId) === Boolean(input.subscriptionBindingId)) throw invalid()
  const { factoryDispatchDatabase } = await import('./factory/transaction')
  const executor = factoryDispatchDatabase(tx)
  return withDatabaseClient(tx, async () => {
    const [current] = await executor.select().from(agentRuns).where(and(eq(agentRuns.id, source.id), eq(agentRuns.userId, userId))).for('update')
    if (!current || current.issueId !== source.issueId || current.botId !== source.botId || current.deviceRepoId !== source.deviceRepoId ||
      current.status !== 'failed' || current.stopReason !== 'provider_failure' || current.stopRequestedAt || current.questionContinuation ||
      current.agentDefinition?.modelDispatch?.mode !== 'preference' || current.agentDefinition.modelDispatch.location === 'cloud') throw invalid()
    const [original] = await executor.select().from(deviceRepos).where(and(eq(deviceRepos.id, current.deviceRepoId!), eq(deviceRepos.userId, userId))).limit(1)
    const [repo] = await executor.select().from(deviceRepos).where(and(eq(deviceRepos.id, input.deviceRepoId), eq(deviceRepos.userId, userId))).limit(1)
    const [agent] = await executor.select().from(agents).where(and(eq(agents.id, input.agentId), eq(agents.userId, userId))).limit(1)
    if (!original?.remoteUrl || original.deviceId !== current.deviceId || !repo?.remoteUrl || !agent?.deviceId || repo.deviceId !== agent.deviceId ||
      (current.agentDefinition.pinnedDeviceId && current.agentDefinition.pinnedDeviceId !== agent.deviceId)) throw invalid()
    const [device] = await executor.select({ kind: devices.kind }).from(devices).where(and(eq(devices.id, current.deviceId!), eq(devices.ownerId, userId))).limit(1)
    if (!device || (device.kind === 'cloud' && current.agentDefinition.allowLocalRecovery !== true)) throw invalid()
    try {
      const options = { allowFile: daemonTestMode(runtimeEnv()) }
      if (normalizeRepository(original.remoteUrl, options).key !== normalizeRepository(repo.remoteUrl, options).key) throw invalid()
    } catch (error) { throw Object.assign(invalid(), { cause: error }) }
    const { executionIdentitySchema } = await import('./execution-identity')
    const originalIdentity = executionIdentitySchema.safeParse(current.agentDefinition.executionIdentity)
    if (!originalIdentity.success || originalIdentity.data.requester !== userId || originalIdentity.data.executionPrincipal !== userId ||
      originalIdentity.data.outputOwner !== userId || originalIdentity.data.botId !== current.botId) throw new ActionFailureError('executionAccountUnavailable')
    const result = await admitRun(userId, {
      ...input, issueId: current.issueId!, repo: repo.remoteUrl,
      requestKey: `provider:${current.id}`, pinnedDeviceId: current.agentDefinition.pinnedDeviceId,
      readOnly: current.agentDefinition.readOnly,
    }, current.botId, undefined, current.agentDefinition.repositoryAdmission?.requestEventId,
    // A provider fallback continues the same entry. A legacy source has no
    // recoverable entry: only the accurate 'mcp' => 'api' signal is used,
    // never a guess of 'web'; the host's own automatic recovery is recorded.
    { source: current.source, ...resolveRunOrigin({ sourceRun: current, defaultOrigin: current.source === 'mcp' ? 'api' : 'automation' }) },
    // The wrapper authorizes the failed source above. All target policy,
    // credential, task-destination and publication checks still run normally.
    { executor, repo, client: tx, workspaceHint: originalIdentity.data.workspaceId, frozenSourceRunId: current.id })
    const [queued] = await executor.select({ definition: agentRuns.agentDefinition }).from(agentRuns).where(and(eq(agentRuns.id, result.runId), eq(agentRuns.userId, userId))).limit(1)
    const definition = queued?.definition
    if (!definition || definition.model !== input.model || (input.apiKeyId && definition.apiKey?.keyId !== input.apiKeyId) ||
      (input.subscriptionBindingId && definition.subscription?.bindingId !== input.subscriptionBindingId)) throw new ActionFailureError('executionAccountUnavailable')
    // The failed credential may already be disconnected or deleted. The new
    // admission authenticates its replacement; the requester's standing scope
    // must still equal the original host-frozen identity.
    const nextIdentity = executionIdentitySchema.safeParse(definition.executionIdentity)
    const standing = ['requester', 'executionPrincipal', 'outputOwner', 'botId', 'botOwner', 'workspaceId', 'personalResourcePolicy'] as const
    if (!nextIdentity.success || standing.some(field => originalIdentity.data[field] !== nextIdentity.data[field])) throw new ActionFailureError('executionAccountUnavailable')
    return result
  })
}

/** A live run's own delegation surface (docs/factory/3089-run-delegation.md, #3089):
 * queue one bounded child on the parent's exact Agent, computer, repository and
 * task, with the parent's frozen model/credential/policy ceiling. */
export async function queueDelegatedRunWith(
  parentRunId: string,
  userId: string,
  input: { task: string; requestKey: string },
  admitRun: AdmittedRunFn,
) {
  const invalid = new ActionFailureError('runInvalid', { reason: 'delegationUnavailable' })
  const parsed = z.object({ task: z.string().trim().min(1).max(4000), requestKey: z.string().trim().min(1).max(140) }).safeParse(input)
  if (!parsed.success) throw invalid
  const [parent] = await db.select({ id: agentRuns.id, issueId: agentRuns.issueId, workspaceId: agentRuns.workspaceId, agentId: agentRuns.agentId, deviceId: agentRuns.deviceId,
    deviceRepoId: agentRuns.deviceRepoId, botId: agentRuns.botId, status: agentRuns.status, stopRequestedAt: agentRuns.stopRequestedAt,
    definition: agentRuns.agentDefinition }).from(agentRuns)
    .where(and(eq(agentRuns.id, parentRunId), eq(agentRuns.userId, userId))).limit(1)
  const definition = parent?.definition
  if (!parent?.issueId || !parent.agentId || !parent.deviceId || !parent.deviceRepoId || !definition?.model || !definition.harness ||
      !UNFINISHED_RUN_STATUSES.includes(parent.status as never) || parent.stopRequestedAt || definition.delegation?.parentRunId) throw invalid
  const [repo] = await db.select({ remoteUrl: deviceRepos.remoteUrl }).from(deviceRepos)
    .where(and(eq(deviceRepos.id, parent.deviceRepoId), eq(deviceRepos.userId, userId))).limit(1)
  const [device] = await db.select({ kind: devices.kind }).from(devices)
    .where(and(eq(devices.id, parent.deviceId), eq(devices.ownerId, userId))).limit(1)
  if (!repo?.remoteUrl || device?.kind !== 'local') throw invalid
  return admitRun(userId, {
    issueId: parent.issueId!, agentId: parent.agentId!, repo: repo.remoteUrl, note: parsed.data.task, model: definition.model!,
    ...(definition.subscription?.bindingId ? { subscriptionBindingId: definition.subscription.bindingId } : {}),
    ...(definition.apiKey?.keyId ? { apiKeyId: definition.apiKey.keyId } : {}),
    ...(definition.modelDispatch ? { modelDispatch: definition.modelDispatch } : {}),
    ...(definition.agentProfile ? { agentProfile: definition.agentProfile } : {}),
    ...(definition.policyCeiling ? { policyCeiling: definition.policyCeiling } : {}),
    ...(definition.readOnly ? { readOnly: true } : {}),
    ...(definition.pinnedDeviceId ? { pinnedDeviceId: definition.pinnedDeviceId } : {}),
    threadRunId: parent.id, requestKey: `delegate:${parent.id}:${parsed.data.requestKey}`,
    delegation: { parentRunId: parent.id },
  }, parent.botId, undefined, definition.repositoryAdmission?.requestEventId, { source: 'mcp', origin: 'api', originRef: { kind: 'api' } })
}

/** A Factory run's model: the host's choice; else a rerun's source run's own; else 优先使用的模型 for the Agent's computer. */
export async function factoryRunModel(
  userId: string,
  botId: string | null,
  agentId: string,
  chosen: Omit<FactoryRunSelection, 'execution' | 'pinnedDeviceId' | 'readOnly'>,
  source: Parameters<typeof import('@/lib/computer/run-model').threadRunModel>[0],
  profileId?: string,
  stage: string = 'execute',
  issueId?: string,
  transaction?: import('pg').PoolClient,
) {
  const { threadRunModel } = await import('@/lib/computer/run-model')
  if (profileId && chosen.model && chosen.agentProfile?.profileId !== profileId) throw new ActionFailureError('runInvalid')
  if (chosen.model?.trim()) {
    return {
      model: chosen.model,
      ...(chosen.subscriptionBindingId ? { subscriptionBindingId: chosen.subscriptionBindingId } : {}),
      ...(chosen.apiKeyId ? { apiKeyId: chosen.apiKeyId } : {}),
      ...(chosen.modelDispatch ? { modelDispatch: chosen.modelDispatch } : {}),
      ...(chosen.agentProfile ? { agentProfile: chosen.agentProfile } : {}),
      ...(chosen.policyCeiling ? { policyCeiling: chosen.policyCeiling } : {}),
    }
  }
  const kept = threadRunModel(source)
  if (kept) {
    if (profileId && kept.agentProfile?.profileId !== profileId) throw new ActionFailureError('runInvalid')
    return kept
  }
  const [agent] = await db.select({ id: agents.id, deviceId: agents.deviceId, harness: agents.harness }).from(agents).where(and(eq(agents.id, agentId), eq(agents.userId, userId))).limit(1)
  if (!agent?.deviceId || (agent.harness !== 'codex' && agent.harness !== 'claude_code')) throw new ActionFailureError('runModelMissing')
  const task = issueId ? await issueForUser(userId, issueId) : null
  const workspaceId = task?.workspaceId
  if (!workspaceId || task?.ownershipState !== 'bound') throw new ActionFailureError('runModelMissing')
  if (botId) {
    // boundary-fallback: inaccessible or deleted bot maps to null so the workspace mismatch fails closed below
    const botWorkspaceId = await (await import('@/lib/execution-settings')).executionWorkspace(userId, botId).catch(() => null)
    if (botWorkspaceId !== workspaceId) throw new ActionFailureError('runInvalid', { reason: 'botUnavailable' })
  }
  const { target, agentProfile, selectionMode } = await (await import('@/lib/factory/agent-profile')).resolveAgentProfileDispatch(pool,
    { ownerId: userId, workspaceId, botId }, { issueId: issueId!, stage, profileId, agentId: agent.id, deviceId: agent.deviceId, location: 'local', asked: { harness: agent.harness } }, { transaction })
  if (target.kind !== 'device' || target.agentId !== agent.id) throw new ActionFailureError('runModelMissing')
  return {
    model: target.model,
    agentProfile,
    modelDispatch: workerModelDispatchFromTarget(target, { mode: selectionMode ?? 'preference', location: 'local', profileEffort: agentProfile?.effort }),
    ...(target.subscriptionBindingId ? { subscriptionBindingId: target.subscriptionBindingId } : {}),
    ...(target.entry.source.kind === 'api_key' ? { apiKeyId: target.entry.source.keyId } : {}),
    ...(chosen.policyCeiling ? { policyCeiling: chosen.policyCeiling } : {}),
  }
}

/** A device run's credential source; the bot's workspace decides whose API keys it may use. */
export async function localRunCredential<S extends { id: string; ownerId: string; connectionId: string; connectionRevision: number }>(
  query: import('pg').Pool | import('pg').PoolClient,
  userId: string,
  botId: string | null,
  workspaceId: string,
  harness: string,
  model: string | undefined,
  subscription: S | null,
  keyId?: string,
) {
  return (await import('@/lib/run-credential-source')).runCredentialSource(query, {
    ownerId: userId,
    botId,
    harness,
    model,
    keyId,
    botWorkspaceId: botId ? workspaceId : null,
    choiceWorkspaceId: workspaceId,
    subscription,
    localLogin: true,
  })
}
