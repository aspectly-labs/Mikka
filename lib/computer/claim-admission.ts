import { TASK_MCP_HEADER, TASK_MCP_TOOL_FILTER_HEADER, TASK_MCP_VERSION, taskMcpForDaemon, type TaskMcpServer } from '@mikka/protocol'
import { deploymentSwitch } from '@/lib/deployment-switches'
import { CodedError, logCodedError } from '@mikka/protocol/coded-error'
import { serverRunFailure } from '@/lib/run-failure-details'
import { cloudComputerTasksEnabled } from '@/lib/cloud-computer-flag'
import { runListChanged } from '@/lib/live/lists'
import { RouteResponse } from '@/lib/server-runtime/server'
import { afterJob } from '@/lib/background'
import { and, eq, isNull } from 'drizzle-orm'
import { readClaimContinuation, readClaimRetry } from '@/lib/computer/claim-continuation'
import { DAEMON_PROTOCOL_VERSION } from '@mikka/protocol/daemon'
import { daemonTestMode, repositoryBindingMatches } from '@mikka/protocol/repository'
import { localExecutionHarnesses } from '@/lib/device-agents'
import {
  runModelCredentialSchema, type RunModelCredential, SESSION_LEASE_MS,
  STANDALONE_THREAD_HEADER, MIN_DAEMON_VERSION, isDeviceOnline, REPO_ORIGIN_HEADER, PROJECT_ENVIRONMENT_HEADER,
  THREAD_WORKTREES_HEADER, ENVIRONMENT_REPOSITORIES_HEADER, RECOVERY_WORKTREE_HEADER, MODEL_CREDENTIAL_HEADER, MODEL_GATEWAY_LOOPBACK_HEADER,
  RUN_CREDENTIALS_HEADER, CODEX_GOAL_HEADER, CODEX_GOAL_RESUME_HEADER, CLAUDE_GOAL_HEADER,
} from '@mikka/protocol/device'
import { codexGoalBindingSchema } from '@mikka/protocol/run'
import { isClaudeGoalControl } from '@mikka/protocol/slash-commands'
import { acceptsClaudeGoal, matchesClaudeGoalModel } from '@/lib/thread-goal-device'
import { SUBSCRIPTION_GATEWAY_HEADER } from '@mikka/protocol/subscription'
import { POLICY_SNAPSHOT_HEADER, POLICY_SNAPSHOT_VERSION } from '@mikka/protocol/policy-snapshot'
import { policyDistributionContext } from '@/lib/agent-tool-approval/policy-distribution'
import { requestDevicePolicyIssuer } from '@/lib/agent-tool-approval/local-cloud-issuer'
import { readCliRunPolicy } from '@/lib/agent-tool-approval/policy-store'
import { assertLiteLLMModelTransport, assertUnmanagedModelTransport, assertSubscriptionModelTransport } from '@/lib/model-admission/runtime'
import { ModelAdmissionError } from '@/lib/model-admission/contract'
import { withBasePath } from '@/lib/base-path'
import { GATEWAY_PATHS } from '@/lib/model-gateway/config'
import { liteLLMBaseUrl } from '@/lib/model-gateway/litellm-client'
import { db, pool } from '@/lib/db'
import { readThreadRootRunId } from '@/lib/threads/read'
import type { McpAuthority } from '@/lib/plugins/contracts'
import { runChanged } from '@/lib/live/panels'
import { agentRuns, agents, deviceRepos } from '@/lib/db/schema'
import { authenticateDevice, ownedDeviceWithReport, type DeviceCaller } from '@/lib/device-link'
import { resolveAppOrigin } from '@/lib/auth-config'
import { isLoopbackHost } from '@/lib/loopback'
import { issueForUser } from '@/lib/issue-access'
import { standaloneRunBound } from '@/lib/tenant-data/thread-bindings'
import { failRunForDaemonUpgrade, failQueuedSubscriptionRuntime } from '@/lib/run-leases'
import { subscriptionPreflightSchema } from '@mikka/protocol/harness'
import messages from '@/messages/zh-CN.json'
import { SKILL_ARTIFACT_HEADER, TEAM_SKILL_HEADER } from '@mikka/protocol/skill'
import { skillAssignments } from '@/lib/self-improvement/server'
import { ImprovementError } from '@/lib/self-improvement/contract'
import { nativeRunBinding } from '@/lib/computer/native-run-binding'
import { blockQuestionRetry } from '@/lib/factory/questions/retry'
import { authorizeBlueprintWorker } from '@/lib/factory/blueprint-authority'
import { localCliModels } from '@/lib/model-order-plan'
import { hasClaimExecutionAccount } from '@/lib/factory/profile-native-session'
import { afterRunEnded } from '@/lib/run-completion-effects'
import { PublicationError } from '@/lib/run-publication-result'
import { remoteRepositoryRef, taskSecretInjection, environmentSecretInjection, type TaskSecretInjection } from '@/lib/secrets/runtime'
import { TASK_SECRETS_HEADER, TASK_SECRETS_VERSION } from '@mikka/protocol/task-secrets'
import type { cloudStartupPhases } from '@/lib/computer/startup-tracing'
import { startupRepositories } from '@/lib/project-resources/startup-repositories'
import { withRunProjectExecution } from '@/lib/project-resources/run-lease'
import { ActionFailureError } from '@/lib/action-error'
import { daemonTooOld, daemonVersions } from '@/lib/daemon-release'
import { runtimeEnv } from '@/lib/env/server'

type ClaimTarget = { caller: DeviceCaller; deviceId: string; runId: string }
type ClaimSnapshot = ClaimTarget & { run: Pick<typeof agentRuns.$inferSelect, 'attempt' | 'claimRequeues' | 'workspaceId'> }
type QueuedClaim = Exclude<Awaited<ReturnType<typeof admitQueuedRun>>, Response>
export type AdmittedClaim = Exclude<Awaited<ReturnType<typeof admitProjectRun>>, Response>

export const PRIVATE_NO_STORE = { 'cache-control': 'private, no-store' }

export function conflict(error: string, code?: string) {
  return RouteResponse.json({ error, code }, { status: 409 })
}

function rejectionReport(summary: string) {
  return { summary, filesChanged: [], verify: { status: 'not_run' as const }, openQuestions: [], nextStep: null }
}

function claimWhere({ caller, deviceId, runId }: ClaimTarget, leaseExpiresAt?: string) {
  return and(eq(agentRuns.id, runId), eq(agentRuns.userId, caller.userId), eq(agentRuns.deviceId, deviceId),
    eq(agentRuns.status, leaseExpiresAt ? 'preparing' : 'queued'), isNull(agentRuns.stopRequestedAt), isNull(agentRuns.deletedAt),
    leaseExpiresAt ? eq(agentRuns.leaseExpiresAt, new Date(leaseExpiresAt)) : undefined)
}

/** A queued read cannot end a later retry or requeue. Once preparing, the lease identifies the claim. */
export async function failClaim(target: ClaimSnapshot, failure: {
  stopReason: 'error' | 'blocked'; error: string; diagnostic?: CodedError; leaseExpiresAt?: string; report?: boolean
}) {
  const { runId, caller, run } = target
  const { error, stopReason, leaseExpiresAt } = failure
  const now = new Date()
  const [changed] = await db.update(agentRuns).set({
    status: 'failed', stopReason, error, failureDetails: serverRunFailure(runId, now, failure.diagnostic),
    ...(failure.report && { report: rejectionReport(error) }), finishedAt: now, updatedAt: now,
  }).where(and(claimWhere(target, leaseExpiresAt),
    run.workspaceId ? eq(agentRuns.workspaceId, run.workspaceId) : isNull(agentRuns.workspaceId),
    leaseExpiresAt ? undefined : and(eq(agentRuns.attempt, run.attempt), eq(agentRuns.claimRequeues, run.claimRequeues))
  )).returning({ id: agentRuns.id })
  if (!changed) return
  await runListChanged(db, runId)
  await runChanged(db, runId)
  await afterRunEnded(caller.userId, runId)
}

async function daemonUpgradeError(error: string, opts: { fail?: ClaimTarget; protocolVersion?: boolean; minVersion?: boolean } = {}) {
  if (opts.fail) await failRunForDaemonUpgrade(opts.fail.runId, opts.fail.deviceId, opts.fail.caller.userId)
  return RouteResponse.json({
    error, code: 'daemonUpgradeRequired',
    ...(opts.protocolVersion === false ? {} : { protocolVersion: DAEMON_PROTOCOL_VERSION }),
    ...(opts.minVersion === false ? {} : { minVersion: MIN_DAEMON_VERSION }), daemonVersions: await daemonVersions(),
  }, { status: 409 })
}

async function rejectClaudeGoal(target: QueuedClaim) {
  const error = 'The original Claude Code Goal session is unavailable.'
  await failClaim(target, { stopReason: 'error', error })
  return conflict(error, 'runInvalid')
}

export async function completeRejectedClaim(target: ClaimSnapshot & { leaseExpiresAt?: string }, stopReason: 'error' | 'blocked', summary: string) {
  const { caller, runId, deviceId, run, leaseExpiresAt } = target
  const { persistRunCompletion } = await import('@/lib/run-publications')
  await persistRunCompletion(caller.userId, runId, { stopReason, report: rejectionReport(summary) },
    { deviceId, workspaceId: run.workspaceId, attempt: run.attempt, claimRequeues: run.claimRequeues, leaseExpiresAt })
  // A detached task can reject completion itself. The owner must still revisit its queue.
  if (!leaseExpiresAt) afterJob('after:coordinator-wake', async () => { const { wakeCoordinator } = await import('@/lib/coordinator/wake'); await wakeCoordinator(caller.userId) })
}

async function rejectPublication(target: ClaimSnapshot, error: PublicationError) {
  await completeRejectedClaim(target, 'error', error.message)
  return conflict(error.message, error.code)
}

async function admitQueuedRun(request: Request, deviceId: string, runId: string, timings: ReturnType<typeof cloudStartupPhases>) {
  timings.next('authorize')
  const caller = await authenticateDevice(request)
  if (!caller) return RouteResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const device = caller.scopeDeviceId && caller.scopeDeviceId !== deviceId ? null : await ownedDeviceWithReport(deviceId, caller.userId)
  if (!device) return RouteResponse.json({ error: 'Unknown device.' }, { status: 404 })
  const target = { caller, deviceId, runId }
  if ((device.kind === 'local' && (device.protocolVersion ?? 0) < DAEMON_PROTOCOL_VERSION) || daemonTooOld(device))
    return daemonUpgradeError('Upgrade the Mikka daemon before starting this thread.', { fail: target })
  if (!device.enabled) return conflict('Scheduling is off for this device.')
  // A run is leased for as long as the session that claims it (decision 2026-11-17-2215); beforeClaim checks again under row lock.
  if (!isDeviceOnline(device)) return conflict('Open the device session before claiming.', 'deviceSessionRequired')
  timings.next('identity')
  const [run] = await db.select().from(agentRuns).where(claimWhere(target)).limit(1)
  if (!run) return conflict('Run is not queued for this device.')
  const definition = run.agentDefinition
  if (!definition?.harness) return conflict('Run has no saved worker definition.', 'runInvalid')
  const goal = definition?.codexGoal === undefined ? undefined : codexGoalBindingSchema.safeParse(definition.codexGoal)
  if (goal && (!goal.success || goal.data.runId !== runId || run.retryOf || definition?.harness !== 'codex'
    || definition.followUpControl || run.questionContinuation || (run.kind !== 'implement' && run.kind !== 'fix')
    || goal.data.priorUsage && (!run.continuesRunId || (goal.data.tokenBudget !== null && goal.data.priorUsage.tokensUsed >= goal.data.tokenBudget)))) {
    return conflict('Goal admission does not match this run.', 'runInvalid')
  }
  if (goal && (request.headers.get(CODEX_GOAL_HEADER) !== '1' || (goal.data.priorUsage && request.headers.get(CODEX_GOAL_RESUME_HEADER) !== '1')))
    return daemonUpgradeError('Upgrade the Mikka daemon before running a Goal.')
  const claudeGoal = isClaudeGoalControl(definition?.harness, definition?.followUpControl)
  if (claudeGoal && (device.kind !== 'local' || !acceptsClaudeGoal(device) || request.headers.get(CLAUDE_GOAL_HEADER) !== '1'))
    return daemonUpgradeError('Upgrade the Mikka daemon before running a Goal.', { fail: target })
  const taskMcpVersion = request.headers.get(TASK_MCP_HEADER), previewToolFilters = taskMcpVersion === '2'
  const mcpToolFilters = previewToolFilters || request.headers.get(TASK_MCP_TOOL_FILTER_HEADER) === '1'
  if (definition?.customMcp?.servers.length && taskMcpVersion !== TASK_MCP_VERSION && !previewToolFilters)
    return daemonUpgradeError('Upgrade the Mikka daemon before using native MCP servers.', { fail: target })
  const [agent] = await db.select().from(agents).where(eq(agents.id, run.agentId)).limit(1)
  const [repo] = run.deviceRepoId ? await db.select().from(deviceRepos).where(eq(deviceRepos.id, run.deviceRepoId)).limit(1) : []
  if ((agent && agent.userId !== caller.userId) || (repo && (repo.userId !== caller.userId || repo.deviceId !== deviceId)))
    return conflict('Run ownership unavailable.')
  const standalone = Boolean(!run.issueId && run.workspaceId && run.threadId &&
    await standaloneRunBound(pool, caller.userId, run.workspaceId, run.id) === run.threadId)
  if (!agent || !repo || (!run.issueId && !standalone)) {
    const error = 'Run is missing its agent, repository or issue.'
    await failClaim({ ...target, run }, { stopReason: 'error', error })
    return conflict(error)
  }
  if (standalone && request.headers.get(STANDALONE_THREAD_HEADER) !== '1')
    return daemonUpgradeError('Upgrade the Mikka daemon before starting this thread.', { fail: target })
  const isolated = standalone && !repo.remoteUrl && !repo.localPath && repo.repoPath === `thread:${run.threadId}`
  if ((standalone && !repo.remoteUrl && !isolated) ||
    (device.kind === 'local' && !isolated && !repositoryBindingMatches(repo.repoPath, repo.remoteUrl, { allowFile: daemonTestMode(runtimeEnv()) })))
    return conflict('Repository identity must be confirmed before scheduling a new thread.')
  if (repo.remoteUrl && request.headers.get(REPO_ORIGIN_HEADER) !== '1')
    return conflict('Device update required for repository verification.')
  if (!run.workspaceId) return RouteResponse.json({ error: 'Run ownership unavailable.' }, { status: 409, headers: PRIVATE_NO_STORE })
  return {
    ...target, request, device, timings, run, agent, repo, standalone, isolated,
    taskWorkspaceId: run.workspaceId, projectEnvironment: definition?.projectExecution?.environment,
    definition, harness: definition.harness, goal: goal?.data, claudeGoal, mcpToolFilters,
  }
}

async function resolveSubscriptionAndPolicy(ctx: QueuedClaim) {
  const { request, caller, device, deviceId, run, agent, repo, harness, isolated } = ctx
  const supportsSkillArtifacts = request.headers.get(SKILL_ARTIFACT_HEADER) === '1'
  const supportsTeamSkills = request.headers.get(TEAM_SKILL_HEADER) === '1'
  const receivesRunCredentials = request.headers.get(RUN_CREDENTIALS_HEADER) === '1'
  try { await skillAssignments.preflight(caller.userId, run.id, supportsSkillArtifacts, supportsTeamSkills) } catch (error) {
    if (!(error instanceof ImprovementError)) throw error
    return RouteResponse.json({ error: error.code }, { status: error.code === 'notFound' ? 404 : 409 })
  }
  const { subscription: pinned, apiKey: frozenKey, credits: frozenCredits } = ctx.definition
  let subscription = null
  try {
    if (pinned && deploymentSwitch('byos'))
      subscription = await nativeRunBinding(pool, caller.userId, agent.id, harness, ctx.taskWorkspaceId, pinned.bindingId)
  } catch { return conflict('Subscription unavailable.') }
  if (pinned && (!subscription || subscription.id !== pinned.bindingId || subscription.modelId !== pinned.modelId || subscription.route !== pinned.route || subscription.consumerId !== agent.id))
    return conflict('Pinned subscription unavailable.')
  if (subscription && !device.harnesses.some(info => info.harness === harness && info.installed && info.toolApproval && info.subscriptionBroker && !info.subscriptionPreflight)) {
    if (device.kind === 'local' && (harness === 'codex' || harness === 'claude_code')) {
      const info = device.harnesses.find(info => info.harness === harness)
      const detail = subscriptionPreflightSchema.safeParse(info?.subscriptionPreflight).data ?? (!info?.installed ? 'cli_missing' : 'adapter_start_failed')
      await failQueuedSubscriptionRuntime(run.id, deviceId, caller.userId, { harness, bindingId: subscription.id })
      return RouteResponse.json({ error: messages.RunErrors.subscription_local_runtime_unavailable[detail], code: 'subscription_local_runtime_unavailable', detail }, { status: 409 })
    }
    return conflict('Subscription requires a broker-enabled hosted runner.')
  }
  if (subscription && (!receivesRunCredentials || request.headers.get(SUBSCRIPTION_GATEWAY_HEADER) !== '1'))
    return daemonUpgradeError('Upgrade the Mikka daemon before starting this thread.', { fail: ctx, minVersion: false })
  if (device.kind === 'local' && ((!repo.remoteUrl && !isolated) || !localExecutionHarnesses(device.harnesses).includes(harness)))
    return conflict('Repository or execution harness unavailable.')
  if ((harness === 'codex' || harness === 'claude_code') && !device.harnesses.some(info => info.harness === harness && info.installed && info.toolApproval === true))
    return conflict('Run approval capability unavailable.')
  const requestUrl = new URL(request.url)
  const loopbackGateway = requestUrl.protocol === 'http:' && isLoopbackHost(requestUrl.hostname)
    && device.kind === 'local' && requestUrl.origin === resolveAppOrigin(runtimeEnv())
  if ((frozenKey || frozenCredits) && (subscription || pinned)) return conflict('Run credential unavailable.')
  if ((frozenKey || frozenCredits) && (request.headers.get(MODEL_CREDENTIAL_HEADER) !== '1' || loopbackGateway && request.headers.get(MODEL_GATEWAY_LOOPBACK_HEADER) !== '1'))
    return daemonUpgradeError('Upgrade the Mikka daemon before starting this thread.', { minVersion: false })
  let cliPolicy
  try {
    cliPolicy = await readCliRunPolicy(pool, run.id, caller.userId, undefined, { includeGitIdentity: true })
    const model = frozenKey?.model ?? frozenCredits?.model ?? run.agentDefinition?.model ?? subscription?.modelId ?? 'native-default'
    const workspaces = new Set(cliPolicy.workspaceIds)
    if (subscription) workspaces.add(subscription.workspaceId)
    for (const workspaceId of workspaces) {
      const scope = { workspaceId, ownerId: caller.userId }
      if (subscription) await assertSubscriptionModelTransport(scope, model, subscription.route, request.signal)
      else if (frozenKey || frozenCredits) {
        const endpoint = liteLLMBaseUrl()
        if (!endpoint) throw new ModelAdmissionError('modelRouteDenied')
        await assertLiteLLMModelTransport(scope, model, endpoint, request.signal)
      } else await assertUnmanagedModelTransport(scope, model, request.signal)
    }
  } catch (error) {
    if (!(error instanceof ModelAdmissionError)) return conflict('Agent policy unavailable.')
    // Retrying the same frozen target cannot satisfy a denied model policy.
    // End this attempt before the lease, while preserving concurrent stops and requeues.
    await failClaim(ctx, { stopReason: 'blocked', error: error.code })
    return conflict(error.code, error.code)
  }
  const snapshotCapability = request.headers.get(POLICY_SNAPSHOT_HEADER)
  if (snapshotCapability !== POLICY_SNAPSHOT_VERSION && (snapshotCapability !== null || cliPolicy.policySnapshotRequired))
    return conflict('Signed policy consumer required.', 'policyConsumerUpgradeRequired')
  let distribution: ReturnType<typeof policyDistributionContext> | undefined
  if (snapshotCapability === POLICY_SNAPSHOT_VERSION) {
    try { distribution = policyDistributionContext(await requestDevicePolicyIssuer(request, caller, deviceId, run.id), caller.userId, deviceId, run.id, cliPolicy) }
    catch { return RouteResponse.json({ error: 'Policy signing unavailable.' }, { status: 503 }) }
  }
  const protocol = harness === 'claude_code' ? 'anthropic' : 'openai'
  const url = subscription || frozenKey || frozenCredits ? new URL(withBasePath(GATEWAY_PATHS[protocol]), requestUrl) : undefined
  const gateway = url && (url.protocol === 'https:' || loopbackGateway) ? { kind: 'provider', protocol, baseUrl: url.toString() } as const : undefined
  return { supportsSkillArtifacts, supportsTeamSkills, receivesRunCredentials, subscription, gateway, cliPolicy, distribution }
}

async function openRunModelCredential(ctx: QueuedClaim, gateway: Omit<RunModelCredential, 'key'> | undefined): Promise<Response | { modelCredential?: RunModelCredential; creditsTokenHash?: string }> {
  const { caller, run, harness } = ctx
  const frozenKey = run.agentDefinition?.apiKey, frozenCredits = run.agentDefinition?.credits
  if (!frozenKey && !frozenCredits) return {}
  const [{ validateRunApiKey }, { WorkspaceError }] = await Promise.all([import('@/lib/model-api-keys'), import('@/lib/workspace-error')])
  const refuse = async (health?: import('@/lib/model-route-rejection').ModelRouteHealth) => {
    await completeRejectedClaim(ctx, 'blocked', 'API key unavailable.')
    return RouteResponse.json({ error: 'API key unavailable.', code: 'apiKeyUnavailable', health }, { status: 409 })
  }
  if (!gateway || (harness !== 'claude_code' && harness !== 'codex')) return refuse()
  if (frozenKey) {
    try { await validateRunApiKey(pool, run.id, frozenKey.keyId) } catch (error) {
      if (error instanceof WorkspaceError) {
        if (error.code === 'apiKeyNotFound') return refuse()
        if (error.code === 'apiKeyInvalid') return refuse((await import('@/lib/model-route-rejection')).modelRouteRejection('keyRefused')?.health)
      }
      return conflict('API key unavailable.')
    }
  }
  const { hashGatewayToken, mintGatewayToken } = await import('@/lib/model-gateway/token')
  const { token } = await mintGatewayToken(pool, { runId: run.id, ownerId: caller.userId, workspaceId: ctx.taskWorkspaceId, harness,
    model: frozenKey?.model ?? frozenCredits!.model, source: frozenKey ? { kind: 'api_key', keyId: frozenKey.keyId } : { kind: 'credits' } })
  const parsed = runModelCredentialSchema.safeParse({ ...gateway, key: token })
  if (!parsed.success) return refuse()
  return { modelCredential: parsed.data, creditsTokenHash: frozenKey ? undefined : hashGatewayToken(token) }
}

async function admitProjectRun(ctx: QueuedClaim) {
  const { request, caller, device, deviceId, runId, run, repo, goal, claudeGoal, harness, taskWorkspaceId, projectEnvironment, timings } = ctx
  const { issueId, agentDefinition: definition } = run
  if (projectEnvironment && request.headers.get(PROJECT_ENVIRONMENT_HEADER) !== '1')
    return conflict('Device update required for the selected environment.', 'projectEnvironmentUnavailable')
  if (projectEnvironment?.threadScoped && (!run.threadId || request.headers.get(THREAD_WORKTREES_HEADER) !== '1'))
    return conflict('Device update required for thread worktrees.', 'projectEnvironmentUnavailable')
  const continuation = await readClaimContinuation(ctx)
  if (continuation.error !== undefined) return RouteResponse.json(continuation, { status: 409 })
  const { earlier, freshEnvironmentCheckout, resumeSessionId } = continuation
  if (goal && run.continuesRunId && !resumeSessionId)
    return conflict('The original Codex Goal session is unavailable.', 'runInvalid')
  if (claudeGoal && (!resumeSessionId || definition?.pinnedDeviceId !== deviceId || !matchesClaudeGoalModel(earlier?.agentDefinition, definition) ||
    run.questionContinuation || run.retryOf || definition.readOnly || (run.kind !== 'implement' && run.kind !== 'fix'))) {
    return rejectClaudeGoal(ctx)
  }
  const startup = startupRepositories(projectEnvironment, repo.repoPath)
  if ((startup.length || freshEnvironmentCheckout) && request.headers.get(ENVIRONMENT_REPOSITORIES_HEADER) !== '1')
    return conflict('Device update required for environment repositories.', 'projectEnvironmentUnavailable')
  timings.next('admission')
  const claimIssue = issueId ? await issueForUser(caller.userId, issueId) : null
  if (issueId && !claimIssue) return rejectPublication(ctx, new PublicationError('issue_unavailable'))
  const threadScopeRunId = run.threadId && await readThreadRootRunId(pool, caller.userId, runId)
  if (!threadScopeRunId || (claimIssue && (claimIssue.ownershipState !== 'bound' || claimIssue.workspaceId !== run.workspaceId))
    || caller.scopeWorkspaceId && caller.scopeWorkspaceId !== run.workspaceId
    || definition?.executionIdentity !== undefined && definition.executionIdentity?.workspaceId !== run.workspaceId)
    return conflict('Run ownership unavailable.')
  // Historical generic retries cannot turn an original-session answer into a fresh execution.
  if (run.retryOf && issueId && await blockQuestionRetry(pool, caller.userId, issueId, runId)) {
    await afterRunEnded(caller.userId, runId)
    return conflict('Generic retry cannot replay an original-session question answer; explicit recovery required.')
  }
  const recovery = await readClaimRetry(ctx)
  if (recovery.error !== undefined) return RouteResponse.json(recovery, { status: 409 })
  if (recovery.claudeGoal) return rejectClaudeGoal(ctx)
  const { recoveryError, sameWorkspace } = recovery
  const requireWorktreeContinuation = Boolean(recoveryError && sameWorkspace && request.headers.get(RECOVERY_WORKTREE_HEADER) === '1')
  if (recoveryError && !requireWorktreeContinuation) {
    await completeRejectedClaim(ctx, 'blocked', recoveryError)
    return conflict(recoveryError, 'checkpointRecoveryUnavailable')
  }
  // Reject unassigned work before minting model credentials or reading task
  // secrets. The lease and the response each recheck this exact assignment.
  const blueprint = await authorizeBlueprintWorker(pool, { userId: caller.userId, workspaceId: taskWorkspaceId, runId, deviceId })
  if (!blueprint) return conflict('Run has no current Blueprint assignment.', 'runInvalid')
  const localCli = definition?.modelSource === 'local_cli'
  const localModel = localCli && localCliModels(device.harnesses, harness).find(option => option.model === definition.model)
  const effort = definition?.modelDispatch?.effort ?? definition?.agentProfile?.effort
  if (!hasClaimExecutionAccount(definition) || (localCli && (device.kind !== 'local' || definition.pinnedDeviceId !== deviceId ||
      definition.modelDispatch?.entry?.id !== run.agentId || !localModel || (effort && !localModel.efforts.includes(effort))))) {
    await failClaim(ctx, { stopReason: 'blocked', error: 'executionAccountUnavailable' })
    return conflict('Execution account unavailable.', 'executionAccountUnavailable')
  }
  const policy = await resolveSubscriptionAndPolicy(ctx)
  if (policy instanceof Response) return policy
  if (projectEnvironment && definition?.projectExecution?.workspaceId !== taskWorkspaceId)
    return conflict('Environment workspace unavailable.', 'projectEnvironmentUnavailable')
  const cloudDesktop = device.kind === 'cloud' && device.harnesses.some(info => info.harness === harness && info.computerBroker)
  if (device.kind === 'cloud' && (!cloudComputerTasksEnabled() || !caller.scopeWorkspaceId || caller.scopeDeviceId !== deviceId
    || !(policy.subscription ? policy.subscription.workspaceId === caller.scopeWorkspaceId : definition?.apiKey || definition?.credits)
    || !cloudDesktop && !repo.remoteUrl && !ctx.isolated || taskWorkspaceId !== caller.scopeWorkspaceId))
    return conflict('Cloud computer worker unavailable.')
  const taskRepository = remoteRepositoryRef(repo.remoteUrl)
  let taskInjection: TaskSecretInjection
  try {
    const env = runtimeEnv()
    taskInjection = projectEnvironment
      ? await environmentSecretInjection(taskWorkspaceId, taskRepository, projectEnvironment, env, run.userId, threadScopeRunId)
      : await taskSecretInjection(taskWorkspaceId, taskRepository, env, undefined, run.userId, threadScopeRunId)
  } catch { return RouteResponse.json({ code: 'task_secret_unavailable', detail: 'configuration' }, { status: 409 }) }
  if ((taskInjection.protectedSecrets.length || taskInjection.unavailable.length) && request.headers.get(TASK_SECRETS_HEADER) !== TASK_SECRETS_VERSION)
    return daemonUpgradeError('Upgrade the Mikka daemon before using protected task Secrets.', { fail: ctx, protocolVersion: false, minVersion: false })
  let servers: TaskMcpServer[] = [], mcpAuthority: McpAuthority | undefined
  if (definition?.customMcp && ['claude_code', 'codex', 'cursor'].includes(harness)) {
    try {
      const assignment = await (await import('@/lib/plugins/runtime')).personalPlugins.nativeMcpAssignment(caller.userId, definition.customMcp, projectEnvironment?.id ?? null)
      servers = taskMcpForDaemon(assignment.servers, ctx.mcpToolFilters)
      if (servers.length !== assignment.servers.length)
        return daemonUpgradeError('Upgrade the Mikka daemon before using MCP tool filters.', { fail: ctx })
      mcpAuthority = assignment.authority
    } catch (error) {
      logCodedError(new CodedError('mcpUnavailable', { cause: error }), { runId: run.id })
      await failClaim(ctx, { stopReason: 'error', error: 'mcpUnavailable', diagnostic: new CodedError('run_mcp_unavailable') })
      return conflict('MCP configuration unavailable.', 'mcpUnavailable')
    }
  }
  timings.next('acquire_lease')
  const leaseExpiresAt = new Date(Date.now() + SESSION_LEASE_MS).toISOString()
  const portableTask = Boolean(issueId) && device.kind === 'cloud' && Boolean(repo.remoteUrl)
  const canCapturePortableTask = portableTask && !definition?.readOnly && (await import('@/lib/cloud-computer/task-workspace-archive-store')).portableTaskArchiveEnabled()
  let publication = null
  if (issueId && definition?.factoryExecution?.githubWriteAllowed !== false && !definition?.readOnly && (device.kind !== 'cloud' || definition?.repositoryAdmission)) {
    try { publication = await (await import('@/lib/run-publications')).prepareRunPublication(run, repo.remoteUrl!) }
    catch (error) {
      if (!(error instanceof PublicationError)) throw error
      return rejectPublication(ctx, error)
    }
  }
  const key = await openRunModelCredential(ctx, policy.gateway)
  if (key instanceof Response) return key
  return { ...ctx, blueprint, taskRepository, taskInjection, servers, mcpAuthority, startup, earlier, resumeSessionId, freshEnvironmentCheckout,
    leaseExpiresAt, portableTask, canCapturePortableTask, publication, initialModelCredential: key.modelCredential, creditsTokenHash: key.creditsTokenHash,
    recovery, requireWorktreeContinuation, threadScopeRunId, policy, cloudDesktop }
}

/** Hold project authority until the final locked response or refusal. */
export async function withAdmittedClaim(request: Request, deviceId: string, runId: string, timings: ReturnType<typeof cloudStartupPhases>,
  claim: (ctx: AdmittedClaim) => Promise<Response>) {
  const queued = await admitQueuedRun(request, deviceId, runId, timings)
  if (queued instanceof Response) return queued
  const { caller, device, run, repo, harness, taskWorkspaceId } = queued
  try {
    return await withRunProjectExecution({
      userId: caller.userId, botId: run.botId, workspaceId: taskWorkspaceId, issueId: run.issueId,
      repositoryKey: repo.remoteUrl ? repo.repoPath : null, baseBranch: run.baseBranch, runtime: device.kind === 'cloud' ? 'cloud' : 'local', harness,
    }, run.agentDefinition?.projectExecution, async () => {
      const admitted = await admitProjectRun(queued)
      return admitted instanceof Response ? admitted : claim(admitted)
    })
  } catch (error) {
    if (!(error instanceof ActionFailureError)) throw error
    const denied = error.code === 'workspaceAccessDenied' ? new PublicationError('issue_unavailable') : error
    return RouteResponse.json({ error: denied instanceof PublicationError ? denied.message : denied.code, code: denied.code }, { status: 409, headers: PRIVATE_NO_STORE })
  }
}
