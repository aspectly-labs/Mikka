import { eveEventSubscriptionsEnabled } from '@/lib/eve/subscription-release'
import { TASK_MCP_HEADER, TASK_MCP_TOOL_FILTER_HEADER, TASK_MCP_VERSION, taskMcpForDaemon, type TaskMcpServer } from '@mikka/protocol'
import { withFactoryQuestionDeliveryContext } from '@/lib/factory/questions/continuation-delivery-context'
import { deploymentSwitch } from '@/lib/deployment-switches'
import { CodedError, causeFields, logCodedError } from '@mikka/protocol/coded-error'
import { serverRunFailure } from '@/lib/run-failure-details'
import { cloudComputerTasksEnabled } from '@/lib/cloud-computer-flag'
import { withDeviceRoute } from '@/lib/device-route'
import { runListChanged } from '@/lib/live/lists'
import { RouteResponse } from '@/lib/server-runtime/server'
import { afterJob } from '@/lib/background'
import { and, eq, isNull } from 'drizzle-orm'
import { DAEMON_PROTOCOL_VERSION } from '@mikka/protocol/daemon'
import { readOnlyRunPolicy } from '@mikka/protocol/agent-policy'
import { readRepositorySettings } from '@/lib/device-repositories'
import { daemonTestMode, repositoryBindingMatches } from '@mikka/protocol/repository'
import { localExecutionHarnesses } from '@/lib/device-agents'
import { runTestFixture } from '@/lib/run-test-fixture'
import { MIN_DAEMON_VERSION, SESSION_LEASE_MS, isDeviceOnline, REPO_ORIGIN_HEADER, PROJECT_ENVIRONMENT_HEADER, ENVIRONMENT_SNAPSHOT_HEADER, PORTABLE_TASK_WORKSPACE_HEADER, portableTaskWorkspaceReceiptSchema, ENVIRONMENT_REPOSITORIES_HEADER, RECOVERY_WORKTREE_HEADER, MODEL_CREDENTIAL_HEADER, MODEL_GATEWAY_LOOPBACK_HEADER, RUN_CREDENTIALS_HEADER, INITIAL_REPOSITORY_HEADER, CUSTOM_TASK_BRANCH_HEADER, CODEX_GOAL_HEADER, CODEX_GOAL_RESUME_HEADER, CLAUDE_GOAL_HEADER, NATIVE_PR_SUBSCRIPTIONS_HEADER, deviceRepoSchema, runnableSetup, runModelCredentialSchema, type RunModelCredential } from '@mikka/protocol/device'
import { codexGoalBindingSchema } from '@mikka/protocol/run'
import { isClaudeGoalControl } from '@mikka/protocol/slash-commands'
import { acceptsClaudeGoal, matchesClaudeGoalModel } from '@/lib/thread-goal-device'
import { SUBSCRIPTION_GATEWAY_HEADER, type NativeBrokerContext } from '@mikka/protocol/subscription'
import { POLICY_SNAPSHOT_HEADER, POLICY_SNAPSHOT_VERSION } from '@mikka/protocol/policy-snapshot'
import { issuePolicySnapshot, policyDistributionContext } from '@/lib/agent-tool-approval/policy-distribution'
import { requestDevicePolicyIssuer } from '@/lib/agent-tool-approval/local-cloud-issuer'
import { readCliRunPolicy } from '@/lib/agent-tool-approval/policy-store'
import { assertLiteLLMModelTransport, assertUnmanagedModelTransport, assertSubscriptionModelTransport } from '@/lib/model-admission/runtime'
import { ModelAdmissionError } from '@/lib/model-admission/contract'
import { liteLLMBaseUrl } from '@/lib/model-gateway/litellm-client'
import { db, pool } from '@/lib/db'
import { readRunChain } from '@/lib/threads/read'
import { captureDatabaseQuery } from '@/lib/db/commit-effects'
import { McpValidationError, PluginError, type McpAuthority } from '@/lib/plugins/contracts'
import { runChanged } from '@/lib/live/panels'
import { agentRuns, agents, deviceRepos } from '@/lib/db/schema'
import { authenticateDevice, ownedDeviceWithReport } from '@/lib/device-link'
import { withBasePath } from '@/lib/base-path'
import { resolveAppOrigin } from '@/lib/auth-config'
import { isLoopbackHost } from '@/lib/loopback'
import { mcpResourceURL } from '@/lib/mcp/resource'
import { issueRunToken, revokeRunTokens } from '@/lib/mcp/worker'
import { notifyDeviceWork } from '@/lib/device-gateway-notify'
import { RUN_DECISION_CATALOGUE } from '@/lib/project-map/mcp-tool'
import { issueForUser } from '@/lib/issue-access'
import { failRunForDaemonUpgrade, failQueuedSubscriptionRuntime, latestCheckpoint } from '@/lib/run-leases'
import { subscriptionPreflightSchema } from '@mikka/protocol/harness'
import messages from '@/messages/zh-CN.json'
import { continuationFollowUp } from '@/lib/thread-continuation'
import { checkpointRecoveryError, providerContinuationNote, quotaContinuationNote, retryNote } from '@/lib/run-retry'
import { constrainedAssignmentPolicy, intersectRunPolicy } from '@/lib/run-assignment-policy'
import { localComputerAuthority } from '@/lib/computer/local-authority'
import { SKILL_ARTIFACT_HEADER, TEAM_SKILL_HEADER } from '@mikka/protocol/skill'
import { profileSkillRunAssignment } from '@/lib/factory/agent-profile-skills'
import { claimBenchmarkAssignment, skillAssignments } from '@/lib/self-improvement/server'
import { ImprovementError } from '@/lib/self-improvement/contract'
import { claimCloudRun, claimLocalRun } from '@/lib/computer/claim'
import { AgentProfileAdmissionError, refreshProfileQuota } from '@/lib/factory/profile-admission'
import { profileNativeSessionMatches } from '@/lib/factory/profile-native-session'
import { nativeRunBinding } from '@/lib/computer/native-run-binding'
import { FactoryError } from '@/lib/factory/contract'
import { blockQuestionRetry } from '@/lib/factory/questions/retry'
import { afterRunEnded } from '@/lib/run-completion-effects'
import { subscriptionRuntime } from '@/lib/subscription-runtime'
import { leaseDevice } from '@/lib/subscription-native-device'
import { PublicationError } from '@/lib/run-publication-result'
import { githubMachineConfigured, githubMachineCredential } from '@/lib/github/machine-credential'
import { authorizedClaimResponse } from '@/lib/run-claim-response'
import { personalMailboxEnabled } from '@/lib/personal-mailbox-config'
import { remoteRepositoryRef, taskSecretInjection, taskSecretSnapshot, environmentSecretInjection, environmentSecretSnapshot, type TaskSecretInjection } from '@/lib/secrets/runtime'
import { issueTaskSecretAccess } from '@/lib/secrets/task-access'
import { TASK_SECRETS_HEADER, TASK_SECRETS_VERSION } from '@mikka/protocol/task-secrets'
import { executionMembersActive, ExecutionMcpAuthorityError } from '@/lib/execution-identity'
import { cloudStartupPhases, cloudStartupRunAttributes, cloudStartupSpan } from '@/lib/computer/startup-tracing'
import { cloudStartupDiagnosticEnv } from '@/lib/computer/startup-diagnostics'
import { startupRepositories } from '@/lib/project-resources/startup-repositories'
import { withRunProjectExecution } from '@/lib/project-resources/run-lease'
import { ActionFailureError } from '@/lib/action-error'
import { deviceSessionHeld } from '@/lib/device-session'
import { daemonTooOld, daemonVersions } from '@/lib/daemon-release'
import { runtimeEnv } from '@/lib/env/server'

type ClaimCaller = NonNullable<Awaited<ReturnType<typeof authenticateDevice>>>
type ClaimDevice = NonNullable<Awaited<ReturnType<typeof ownedDeviceWithReport>>>
type ClaimRunRow = typeof agentRuns.$inferSelect
type ClaimAgentRow = typeof agents.$inferSelect
type ClaimRepoRow = typeof deviceRepos.$inferSelect
type ClaimGoal = ReturnType<typeof codexGoalBindingSchema.safeParse> | undefined
type ClaimSubscription = Awaited<ReturnType<ReturnType<typeof subscriptionRuntime>['repository']['nativeBinding']>>
type ClaimCliPolicy = Awaited<ReturnType<typeof readCliRunPolicy>>
type ClaimPublication = Awaited<ReturnType<typeof import('@/lib/run-publications')['prepareRunPublication']>>
type ClaimCurrent = Parameters<Parameters<typeof authorizedClaimResponse>[3]>[0]
type ClaimFenceTx = Parameters<NonNullable<Parameters<typeof authorizedClaimResponse>[4]>>[1]
type ClaimAdmitted = Extract<Awaited<ReturnType<typeof admitQueuedRun>>, { ok: true }>
type ClaimResume = Extract<Awaited<ReturnType<typeof resolveThreadResume>>, { ok: true }>
type ClaimPolicy = Extract<Awaited<ReturnType<typeof resolveSubscriptionAndPolicy>>, { ok: true }>
type ClaimProjectContext = { request: Request; caller: ClaimCaller; device: ClaimDevice; deviceId: string; runId: string; taskWorkspaceId: string; admitted: ClaimAdmitted; timings: ReturnType<typeof cloudStartupPhases> }
type ClaimPayloadArgs = {
  request: Request; caller: ClaimCaller; device: ClaimDevice; deviceId: string; run: ClaimRunRow; repo: ClaimRepoRow; harness: string
  leaseExpiresAt: string; cliPolicy: ClaimCliPolicy; assignmentPolicy: ClaimCliPolicy['policy']; distribution: ReturnType<typeof policyDistributionContext> | undefined
  taskWorkspaceId: string; taskRepository: string | null; taskInjection: TaskSecretInjection; settings: Awaited<ReturnType<typeof readRepositorySettings>>
  verifyCommand: string | null; publication: ClaimPublication | null; githubWriteAllowed: boolean; githubConnected: boolean; githubRepository: boolean
  githubCredential: { token: string; expiresAt: string | null } | undefined; mcp: Awaited<ReturnType<typeof provisionRunMcp>>; modelCredential: RunModelCredential | undefined
  subscription: ClaimSubscription; subscriptionContext: NativeBrokerContext | undefined; computer: Awaited<ReturnType<typeof claimCloudRun>>
  localComputer: Awaited<ReturnType<typeof localComputerAuthority>>; portableTaskWorkspace: ReturnType<typeof portableTaskWorkspaceReceiptSchema.parse> | undefined
  projectEnvironment: ClaimResume['projectEnvironment']; fromEnvironmentSnapshot: boolean; startup: ClaimResume['startup']; freshEnvironmentCheckout: boolean
  threadContinuation: Record<string, unknown>; retry: Record<string, unknown>; goal: ClaimGoal; claudeGoal: boolean
  frozenControl: ClaimAdmitted['frozenControl']; planControl: ClaimAdmitted['frozenControl']; factoryClaim: Record<string, unknown>
  skillAssignment: Awaited<ReturnType<typeof skillAssignments.recordClaim>>; benchmarkAssignment: Awaited<ReturnType<typeof claimBenchmarkAssignment>>
}
type ClaimFenceArgs = {
  caller: ClaimCaller; deviceId: string; run: ClaimRunRow; repo: ClaimRepoRow; taskWorkspaceId: string; taskRepository: string | null; threadScopeRunId: string
  goal: ClaimGoal; claudeGoal: boolean; frozenControl: ClaimAdmitted['frozenControl']; earlier: ClaimResume['earlier']; resumeSessionId: string | undefined
  projectEnvironment: ClaimResume['projectEnvironment']; mcpAuthority: McpAuthority | undefined; mcp: Awaited<ReturnType<typeof provisionRunMcp>>
  mcpToolFilters: boolean; taskInjection: TaskSecretInjection
}

const PRIVATE_NO_STORE = { 'cache-control': 'private, no-store' }

async function daemonUpgradeError(error: string, includeMinVersion = true) {
  return RouteResponse.json({
    error, code: 'daemonUpgradeRequired', protocolVersion: DAEMON_PROTOCOL_VERSION,
    ...(includeMinVersion ? { minVersion: MIN_DAEMON_VERSION } : {}), daemonVersions: await daemonVersions(),
  }, { status: 409 })
}

async function rejectClaudeGoal(caller: ClaimCaller, deviceId: string, runId: string) {
  const error = 'The original Claude Code Goal session is unavailable.', now = new Date()
  const failed = await db.update(agentRuns)
    .set({ status: 'failed', stopReason: 'error', failureDetails: serverRunFailure(runId, now), error, finishedAt: now, updatedAt: now })
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, caller.userId), eq(agentRuns.deviceId, deviceId),
      eq(agentRuns.status, 'queued'), isNull(agentRuns.stopRequestedAt), isNull(agentRuns.deletedAt))).returning({ id: agentRuns.id })
  if (failed.length) { await runListChanged(db, runId); await runChanged(db, runId); await afterRunEnded(caller.userId, runId) }
  return RouteResponse.json({ error, code: 'runInvalid' }, { status: 409 })
}

async function rejectProfile(caller: ClaimCaller, deviceId: string, runId: string, error: AgentProfileAdmissionError) {
  logCodedError(error, { runId })
  const summary = 'The selected Agent Profile changed or is no longer available. Select an available Profile for a new run.'
  const rejected = await db.update(agentRuns).set({ status: 'failed', stopReason: 'blocked', error: summary, failureDetails: serverRunFailure(runId, new Date(), new CodedError('run_failed', { cause: error })),
    report: { summary, filesChanged: [], verify: { status: 'not_run' }, openQuestions: [], nextStep: null }, finishedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, caller.userId), eq(agentRuns.deviceId, deviceId), eq(agentRuns.status, 'queued'), isNull(agentRuns.stopRequestedAt)))
    .returning({ id: agentRuns.id })
  if (rejected.length) await afterRunEnded(caller.userId, runId)
  return RouteResponse.json({ error: summary, code: 'agentProfileUnavailable' }, { status: 409 })
}

async function rejectPublication(caller: ClaimCaller, runId: string, error: PublicationError) {
  const { persistRunCompletion } = await import('@/lib/run-publications')
  await persistRunCompletion(caller.userId, runId, { stopReason: 'error', report: { summary: error.message, filesChanged: [], verify: { status: 'not_run' }, openQuestions: [], nextStep: null } })
  afterJob('after:coordinator-wake', async () => { const { wakeCoordinator } = await import('@/lib/coordinator/wake'); await wakeCoordinator(caller.userId) })
  return RouteResponse.json({ error: error.message, code: error.code }, { status: 409 })
}

async function failPreparingClaim(caller: ClaimCaller, deviceId: string, runId: string, leaseExpiresAt: string, failure: CodedError, message: string, diagnostic = failure,
  terminal: { stopReason: 'blocked' | 'error'; error: string } = { stopReason: 'blocked', error: message }) {
  const now = new Date()
  const failed = await db.update(agentRuns).set({ status: 'failed', ...terminal, failureDetails: serverRunFailure(runId, now, diagnostic), finishedAt: now, updatedAt: now })
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, caller.userId), eq(agentRuns.deviceId, deviceId), eq(agentRuns.status, 'preparing'), eq(agentRuns.leaseExpiresAt, new Date(leaseExpiresAt)), isNull(agentRuns.stopRequestedAt))).returning({ id: agentRuns.id })
  if (failed.length) { await runListChanged(db, runId); await runChanged(db, runId); await afterRunEnded(caller.userId, runId) }
  return RouteResponse.json({ error: message, code: failure.code, ...(failure.detail ? { detail: failure.detail } : {}) }, { status: 409, headers: PRIVATE_NO_STORE })
}

async function authenticateClaimDevice(request: Request, deviceId: string, runId: string) {
  const caller = await authenticateDevice(request)
  if (!caller) return { ok: false as const, response: RouteResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  if (caller.scopeDeviceId && caller.scopeDeviceId !== deviceId) return { ok: false as const, response: RouteResponse.json({ error: 'Unknown device.' }, { status: 404 }) }
  const device = await ownedDeviceWithReport(deviceId, caller.userId)
  if (!device) return { ok: false as const, response: RouteResponse.json({ error: 'Unknown device.' }, { status: 404 }) }
  if ((device.kind === 'local' && (device.protocolVersion ?? 0) < DAEMON_PROTOCOL_VERSION) || daemonTooOld(device)) {
    await failRunForDaemonUpgrade(runId, deviceId, caller.userId)
    return { ok: false as const, response: await daemonUpgradeError('Upgrade the Mikka daemon before starting this thread.') }
  }
  if (!device.enabled) return { ok: false as const, response: RouteResponse.json({ error: 'Scheduling is off for this device.' }, { status: 409 }) }
  // A run is leased for as long as the session that claims it (decision 2026-11-17-2215); beforeClaim checks again under row lock.
  if (!isDeviceOnline(device)) return { ok: false as const, response: RouteResponse.json({ error: 'Open the device session before claiming.', code: 'deviceSessionRequired' }, { status: 409 }) }
  return { ok: true as const, caller, device }
}

async function admitQueuedRun(request: Request, caller: ClaimCaller, device: ClaimDevice, deviceId: string, runId: string) {
  const [run] = await db.select().from(agentRuns)
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.deviceId, deviceId), eq(agentRuns.status, 'queued'), eq(agentRuns.userId, caller.userId), isNull(agentRuns.stopRequestedAt), isNull(agentRuns.deletedAt))).limit(1)
  if (!run) return { ok: false as const, response: RouteResponse.json({ error: 'Run is not queued for this device.' }, { status: 409 }) }
  const definition = run.agentDefinition
  const goal = definition?.codexGoal === undefined ? undefined : codexGoalBindingSchema.safeParse(definition.codexGoal)
  if (goal && (!goal.success || goal.data.runId !== runId || run.retryOf || definition?.harness !== 'codex'
    || definition.followUpControl || run.questionContinuation || (run.kind !== 'implement' && run.kind !== 'fix')
    || goal.data.priorUsage && (!run.continuesRunId || (goal.data.tokenBudget !== null && goal.data.priorUsage.tokensUsed >= goal.data.tokenBudget)))) {
    return { ok: false as const, response: RouteResponse.json({ error: 'Goal admission does not match this run.', code: 'runInvalid' }, { status: 409 }) }
  }
  if (goal && (request.headers.get(CODEX_GOAL_HEADER) !== '1' || (goal.success && goal.data.priorUsage && request.headers.get(CODEX_GOAL_RESUME_HEADER) !== '1'))) {
    return { ok: false as const, response: await daemonUpgradeError('Upgrade the Mikka daemon before running a Goal.') }
  }
  const frozenControl = definition?.followUpControl
  const claudeGoal = isClaudeGoalControl(definition?.harness, frozenControl)
  if (claudeGoal && (device.kind !== 'local' || !acceptsClaudeGoal(device) || request.headers.get(CLAUDE_GOAL_HEADER) !== '1')) {
    await failRunForDaemonUpgrade(runId, deviceId, caller.userId)
    return { ok: false as const, response: await daemonUpgradeError('Upgrade the Mikka daemon before running a Goal.') }
  }
  const taskMcpVersion = request.headers.get(TASK_MCP_HEADER), previewToolFilters = taskMcpVersion === '2'
  const mcpToolFilters = previewToolFilters || request.headers.get(TASK_MCP_TOOL_FILTER_HEADER) === '1'
  if (run.agentDefinition?.customMcp?.servers.length && taskMcpVersion !== TASK_MCP_VERSION && !previewToolFilters) {
    await failRunForDaemonUpgrade(runId, deviceId, caller.userId)
    return { ok: false as const, response: await daemonUpgradeError('Upgrade the Mikka daemon before using native MCP servers.') }
  }
  const [agent] = await db.select().from(agents).where(eq(agents.id, run.agentId)).limit(1)
  const [repo] = run.deviceRepoId ? await db.select().from(deviceRepos).where(eq(deviceRepos.id, run.deviceRepoId)).limit(1) : []
  if ((agent && agent.userId !== caller.userId) || (repo && (repo.userId !== caller.userId || repo.deviceId !== deviceId)))
    return { ok: false as const, response: RouteResponse.json({ error: 'Run ownership unavailable.' }, { status: 409 }) }
  if (!agent || !repo || !run.issueId) {
    const failed = await db.update(agentRuns)
      .set({ status: 'failed', stopReason: 'error', failureDetails: serverRunFailure(runId, new Date()), error: 'Run is missing its agent, repository or issue.', finishedAt: new Date(), updatedAt: new Date() })
      .where(eq(agentRuns.id, runId)).returning({ id: agentRuns.id })
    if (failed.length) { await runListChanged(db, runId); await runChanged(db, runId) }
    await afterRunEnded(caller.userId, runId)
    return { ok: false as const, response: RouteResponse.json({ error: 'Run is missing its agent, repository or issue.' }, { status: 409 }) }
  }
  if (device.kind === 'local' && !repositoryBindingMatches(repo.repoPath, repo.remoteUrl, { allowFile: daemonTestMode(runtimeEnv()) }))
    return { ok: false as const, response: RouteResponse.json({ error: 'Repository identity must be confirmed before scheduling a new thread.' }, { status: 409 }) }
  if (repo.remoteUrl && request.headers.get(REPO_ORIGIN_HEADER) !== '1')
    return { ok: false as const, response: RouteResponse.json({ error: 'Device update required for repository verification.' }, { status: 409 }) }
  return { ok: true as const, run, agent, repo, issueId: run.issueId, harness: run.agentDefinition?.harness ?? agent.harness, goal, frozenControl, claudeGoal, mcpToolFilters }
}

async function resolveThreadResume(request: Request, caller: ClaimCaller, deviceId: string, admitted: ClaimAdmitted) {
  const { run, agent, repo, issueId, harness, goal, claudeGoal } = admitted
  const definition = run.agentDefinition, projectEnvironment = definition?.projectExecution?.environment
  if (projectEnvironment && request.headers.get(PROJECT_ENVIRONMENT_HEADER) !== '1')
    return { ok: false as const, response: RouteResponse.json({ error: 'Device update required for the selected environment.', code: 'projectEnvironmentUnavailable' }, { status: 409 }) }
  const version = !run.retryOf && run.continuesRunId && (await pool.query(
    'SELECT 1 FROM thread_reply_versions WHERE "resultRunId"=$1 AND "userId"=$2 AND "workspaceId"=$3', [run.id, caller.userId, run.workspaceId])).rowCount
  const [source] = !version && !run.retryOf && run.continuesRunId
    ? await db.select({ baseBranch: agentRuns.baseBranch, sessionId: agentRuns.sessionId, deviceId: agentRuns.deviceId, agentId: agentRuns.agentId, agentDefinition: agentRuns.agentDefinition }).from(agentRuns)
      .where(and(eq(agentRuns.id, run.continuesRunId), eq(agentRuns.userId, caller.userId), eq(agentRuns.issueId, issueId))).limit(1)
    : []
  const previousEnvironment = source?.agentDefinition?.projectExecution?.environment
  const freshEnvironmentCheckout = Boolean(source && (source.baseBranch !== run.baseBranch ||
    previousEnvironment?.id !== projectEnvironment?.id || previousEnvironment?.revision !== projectEnvironment?.revision))
  const earlier = freshEnvironmentCheckout ? undefined : source
  const earlierHarness = earlier?.agentDefinition?.harness ?? (earlier?.agentDefinition == null && earlier?.agentId === run.agentId ? agent.harness : undefined)
  const resumeSessionId = earlier?.sessionId && earlier.deviceId === deviceId && earlierHarness === harness &&
    profileNativeSessionMatches(earlier.agentDefinition, run.agentDefinition) ? earlier.sessionId : undefined
  if (goal && run.continuesRunId && !resumeSessionId)
    return { ok: false as const, response: RouteResponse.json({ error: 'The original Codex Goal session is unavailable.', code: 'runInvalid' }, { status: 409 }) }
  if (claudeGoal && (!resumeSessionId || definition?.pinnedDeviceId !== deviceId || !matchesClaudeGoalModel(earlier?.agentDefinition, definition) ||
    run.questionContinuation || run.retryOf || definition.readOnly || (run.kind !== 'implement' && run.kind !== 'fix'))) {
    return { ok: false as const, response: await rejectClaudeGoal(caller, deviceId, run.id) }
  }
  const startup = startupRepositories(projectEnvironment, repo.repoPath)
  if ((startup.length || freshEnvironmentCheckout) && request.headers.get(ENVIRONMENT_REPOSITORIES_HEADER) !== '1')
    return { ok: false as const, response: RouteResponse.json({ error: 'Device update required for environment repositories.', code: 'projectEnvironmentUnavailable' }, { status: 409 }) }
  return { ok: true as const, projectEnvironment, freshEnvironmentCheckout, earlier, resumeSessionId, startup }
}

async function admitTaskAndRetryRecovery(request: Request, caller: ClaimCaller, deviceId: string, run: ClaimRunRow, issueId: string, timings: ReturnType<typeof cloudStartupPhases>) {
  const runId = run.id
  timings.next('admission')
  const claimIssue = await issueForUser(caller.userId, issueId)
  if (!claimIssue) return { ok: false as const, response: await rejectPublication(caller, runId, new PublicationError('issue_unavailable')) }
  if (!run.workspaceId || claimIssue.ownershipState !== 'bound' || claimIssue.workspaceId !== run.workspaceId
    || caller.scopeWorkspaceId && caller.scopeWorkspaceId !== run.workspaceId
    || run.agentDefinition?.executionIdentity !== undefined && run.agentDefinition.executionIdentity?.workspaceId !== run.workspaceId)
    return { ok: false as const, response: RouteResponse.json({ error: 'Run ownership unavailable.' }, { status: 409 }) }
  // Historical generic retries cannot turn an original-session answer into a fresh execution.
  if (run.retryOf && await blockQuestionRetry(pool, caller.userId, issueId, runId) && (await afterRunEnded(caller.userId, runId), true)) return { ok: false as const, response: RouteResponse.json({ error: 'Generic retry cannot replay an original-session question answer; explicit recovery required.' }, { status: 409 }) }
  const [lost] = run.retryOf
    ? await db.select({ sessionId: agentRuns.sessionId, deviceId: agentRuns.deviceId, agentId: agentRuns.agentId, stopReason: agentRuns.stopReason, agentDefinition: agentRuns.agentDefinition, report: agentRuns.report }).from(agentRuns)
      .where(and(eq(agentRuns.id, run.retryOf), eq(agentRuns.userId, caller.userId), eq(agentRuns.issueId, issueId))).limit(1)
    : []
  const lostControl = lost?.agentDefinition?.followUpControl
  if (isClaudeGoalControl(lost?.agentDefinition?.harness, lostControl)) return { ok: false as const, response: await rejectClaudeGoal(caller, deviceId, runId) }
  const providerCheckpointUnavailable = lost?.stopReason === 'provider_failure' && lost.report?.providerCheckpoint === 'unavailable'
  const resumeFrom = run.retryOf && !providerCheckpointUnavailable ? await latestCheckpoint(run.retryOf) : null
  const recoveryError = run.retryOf
    ? providerCheckpointUnavailable ? 'A usable final recovery snapshot is unavailable. Continue in the original worktree.'
      : checkpointRecoveryError(resumeFrom) ?? (!resumeFrom ? 'No uploaded recovery snapshot is available.' : null)
    : null
  const requireWorktreeContinuation = Boolean(recoveryError && lost?.deviceId === deviceId && request.headers.get(RECOVERY_WORKTREE_HEADER) === '1')
  if (recoveryError && !requireWorktreeContinuation) {
    const { persistRunCompletion } = await import('@/lib/run-publications')
    await persistRunCompletion(caller.userId, runId, { stopReason: 'blocked', report: { summary: recoveryError, filesChanged: [], verify: { status: 'not_run' }, openQuestions: [], nextStep: null } }, caller.scopeDeviceId)
    afterJob('after:coordinator-wake', async () => { const { wakeCoordinator } = await import('@/lib/coordinator/wake'); await wakeCoordinator(caller.userId) })
    return { ok: false as const, response: RouteResponse.json({ error: recoveryError, code: 'checkpointRecoveryUnavailable' }, { status: 409 }) }
  }
  return { ok: true as const, lost, lostControl, resumeFrom, requireWorktreeContinuation }
}

async function resolveSubscriptionAndPolicy(request: Request, caller: ClaimCaller, device: ClaimDevice, deviceId: string, run: ClaimRunRow, agent: ClaimAgentRow, repo: ClaimRepoRow, harness: string) {
  const supportsSkillArtifacts = request.headers.get(SKILL_ARTIFACT_HEADER) === '1'
  const supportsTeamSkills = request.headers.get(TEAM_SKILL_HEADER) === '1'
  const receivesRunCredentials = request.headers.get(RUN_CREDENTIALS_HEADER) === '1'
  try { await skillAssignments.preflight(caller.userId, run.id, supportsSkillArtifacts, supportsTeamSkills) } catch (error) {
    if (!(error instanceof ImprovementError)) throw error
    return { ok: false as const, response: RouteResponse.json({ error: error.code }, { status: error.code === 'notFound' ? 404 : 409 }) }
  }
  const pinned = run.agentDefinition?.subscription
  let subscription: ClaimSubscription
  try {
    subscription = deploymentSwitch('byos')
      ? run.agentDefinition && !pinned ? null : device.kind === 'cloud'
        ? await nativeRunBinding(pool, caller.userId, agent.id, harness, caller.scopeWorkspaceId, pinned?.bindingId)
        : pinned ? await nativeRunBinding(pool, caller.userId, agent.id, harness, undefined, pinned.bindingId) : await localRunBinding(caller.userId, agent.id, harness)
      : null
  } catch { return { ok: false as const, response: RouteResponse.json({ error: 'Subscription unavailable.' }, { status: 409 }) } }
  if (pinned && (!subscription || subscription.id !== pinned.bindingId || subscription.modelId !== pinned.modelId || subscription.route !== pinned.route || subscription.consumerId !== agent.id))
    return { ok: false as const, response: RouteResponse.json({ error: 'Pinned subscription unavailable.' }, { status: 409 }) }
  if (subscription && !device.harnesses.some(info => info.harness === harness && info.installed && info.toolApproval && info.subscriptionBroker && !info.subscriptionPreflight)) {
    if (device.kind === 'local' && (harness === 'codex' || harness === 'claude_code')) {
      const info = device.harnesses.find(info => info.harness === harness)
      const detail = subscriptionPreflightSchema.safeParse(info?.subscriptionPreflight).data ?? (!info?.installed ? 'cli_missing' : 'adapter_start_failed')
      await failQueuedSubscriptionRuntime(run.id, deviceId, caller.userId, { harness, bindingId: subscription.id })
      return { ok: false as const, response: RouteResponse.json({ error: messages.RunErrors.subscription_local_runtime_unavailable[detail ?? 'default'], code: 'subscription_local_runtime_unavailable', ...(detail ? { detail } : {}) }, { status: 409 }) }
    }
    return { ok: false as const, response: RouteResponse.json({ error: 'Subscription requires a broker-enabled hosted runner.' }, { status: 409 }) }
  }
  if (subscription && (!receivesRunCredentials || request.headers.get(SUBSCRIPTION_GATEWAY_HEADER) !== '1')) {
    await failRunForDaemonUpgrade(run.id, deviceId, caller.userId)
    return { ok: false as const, response: await daemonUpgradeError('Upgrade the Mikka daemon before starting this thread.', false) }
  }
  if (device.kind === 'local' && (!repo.remoteUrl || !localExecutionHarnesses(device.harnesses).includes(harness)))
    return { ok: false as const, response: RouteResponse.json({ error: 'Repository or execution harness unavailable.' }, { status: 409 }) }
  if ((harness === 'codex' || harness === 'claude_code') && !device.harnesses.some(info => info.harness === harness && info.installed && info.toolApproval === true))
    return { ok: false as const, response: RouteResponse.json({ error: 'Run approval capability unavailable.' }, { status: 409 }) }
  const frozenKey = run.agentDefinition?.apiKey, frozenCredits = run.agentDefinition?.credits
  const requestUrl = new URL(request.url)
  const loopbackGateway = requestUrl.protocol === 'http:' && isLoopbackHost(requestUrl.hostname)
    && device.kind === 'local' && requestUrl.origin === resolveAppOrigin(runtimeEnv())
  if ((frozenKey || frozenCredits) && (subscription || pinned)) return { ok: false as const, response: RouteResponse.json({ error: 'Run credential unavailable.' }, { status: 409 }) }
  if ((frozenKey || frozenCredits) && (request.headers.get(MODEL_CREDENTIAL_HEADER) !== '1' || loopbackGateway && request.headers.get(MODEL_GATEWAY_LOOPBACK_HEADER) !== '1'))
    return { ok: false as const, response: await daemonUpgradeError('Upgrade the Mikka daemon before starting this thread.', false) }
  const policyResult = await loadPolicyAndDistribution(request, caller, deviceId, run, subscription)
  if (!policyResult.ok) return policyResult
  return { ok: true as const, supportsSkillArtifacts, supportsTeamSkills, receivesRunCredentials, subscription, loopbackGateway, cliPolicy: policyResult.cliPolicy, distribution: policyResult.distribution }
}

async function loadPolicyAndDistribution(request: Request, caller: ClaimCaller, deviceId: string, run: ClaimRunRow, subscription: ClaimSubscription) {
  const frozenKey = run.agentDefinition?.apiKey, frozenCredits = run.agentDefinition?.credits
  let cliPolicy: ClaimCliPolicy
  try {
    cliPolicy = await readCliRunPolicy(pool, run.id, caller.userId, undefined, { includeGitIdentity: true })
    for (const workspaceId of Array.from(new Set([...cliPolicy.workspaceIds, ...(subscription ? [subscription.workspaceId] : [])]))) {
      const scope = { workspaceId, ownerId: caller.userId }
      const model = frozenKey?.model ?? frozenCredits?.model ?? run.agentDefinition?.model ?? subscription?.modelId ?? 'native-default'
      if (subscription) await assertSubscriptionModelTransport(scope, model, subscription.route, request.signal)
      else if (frozenKey || frozenCredits) {
        const endpoint = liteLLMBaseUrl()
        if (!endpoint) throw new ModelAdmissionError('modelRouteDenied')
        await assertLiteLLMModelTransport(scope, model, endpoint, request.signal)
      } else await assertUnmanagedModelTransport(scope, model, request.signal)
    }
  } catch (error) { return { ok: false as const, response: RouteResponse.json({ error: error instanceof ModelAdmissionError ? error.code : 'Agent policy unavailable.' }, { status: 409 }) } }
  const snapshotCapability = request.headers.get(POLICY_SNAPSHOT_HEADER)
  if ((snapshotCapability !== null && snapshotCapability !== POLICY_SNAPSHOT_VERSION) || (cliPolicy.policySnapshotRequired && snapshotCapability !== POLICY_SNAPSHOT_VERSION))
    return { ok: false as const, response: RouteResponse.json({ error: 'Signed policy consumer required.', code: 'policyConsumerUpgradeRequired' }, { status: 409 }) }
  let distribution: ReturnType<typeof policyDistributionContext> | undefined
  if (snapshotCapability === POLICY_SNAPSHOT_VERSION) {
    try { distribution = policyDistributionContext(await requestDevicePolicyIssuer(request, caller, deviceId, run.id), caller.userId, deviceId, run.id, cliPolicy) }
    catch { return { ok: false as const, response: RouteResponse.json({ error: 'Policy signing unavailable.' }, { status: 503 }) } }
  }
  return { ok: true as const, cliPolicy, distribution }
}

async function resolveTaskSecretsAndMcp(request: Request, caller: ClaimCaller, deviceId: string, run: ClaimRunRow, harness: string, taskWorkspaceId: string, taskRepository: string | null, projectEnvironment: ClaimResume['projectEnvironment'], threadScopeRunId: string, mcpToolFilters: boolean) {
  let taskInjection: TaskSecretInjection
  try {
    const env = runtimeEnv()
    taskInjection = projectEnvironment
      ? await environmentSecretInjection(taskWorkspaceId, taskRepository, projectEnvironment, env, run.userId, threadScopeRunId)
      : await taskSecretInjection(taskWorkspaceId, taskRepository, env, undefined, run.userId, threadScopeRunId)
  } catch { return { ok: false as const, response: RouteResponse.json({ code: 'task_secret_unavailable', detail: 'configuration' }, { status: 409 }) } }
  if ((taskInjection.protectedSecrets.length || taskInjection.unavailable.length) && request.headers.get(TASK_SECRETS_HEADER) !== TASK_SECRETS_VERSION) {
    await failRunForDaemonUpgrade(run.id, deviceId, caller.userId)
    return { ok: false as const, response: RouteResponse.json({ error: 'Upgrade the Mikka daemon before using protected task Secrets.', code: 'daemonUpgradeRequired', daemonVersions: await daemonVersions() }, { status: 409 }) }
  }
  let servers: TaskMcpServer[] = [], mcpAuthority: McpAuthority | undefined
  if (run.agentDefinition?.customMcp && ['claude_code', 'codex', 'cursor'].includes(harness)) {
    try {
      const assignment = await (await import('@/lib/plugins/runtime')).personalPlugins.nativeMcpAssignment(caller.userId, run.agentDefinition.customMcp, run.agentDefinition.projectExecution?.environment?.id ?? null)
      servers = assignment.servers; mcpAuthority = assignment.authority
    } catch (error) {
      logCodedError(new CodedError('mcpUnavailable', { cause: error }), { runId: run.id })
      const now = new Date()
      const [failed] = await db.update(agentRuns).set({ status: 'failed', stopReason: 'error', error: 'mcpUnavailable', failureDetails: serverRunFailure(run.id, now, new CodedError('run_mcp_unavailable')), finishedAt: now, updatedAt: now })
        .where(and(eq(agentRuns.id, run.id), eq(agentRuns.userId, caller.userId), eq(agentRuns.deviceId, deviceId), eq(agentRuns.status, 'queued'), isNull(agentRuns.stopRequestedAt))).returning({ id: agentRuns.id })
      if (failed) { await Promise.all([runListChanged(db, run.id), runChanged(db, run.id)]); await afterRunEnded(caller.userId, run.id) }
      return { ok: false as const, response: RouteResponse.json({ error: 'MCP configuration unavailable.', code: 'mcpUnavailable' }, { status: 409 }) }
    }
    const compatible = taskMcpForDaemon(servers, mcpToolFilters)
    if (compatible.length !== servers.length) {
      await failRunForDaemonUpgrade(run.id, deviceId, caller.userId)
      return { ok: false as const, response: await daemonUpgradeError('Upgrade the Mikka daemon before using MCP tool filters.') }
    }
    servers = compatible
  }
  return { ok: true as const, taskInjection, servers, mcpAuthority }
}

async function openRunModelCredential(requestUrl: string, caller: ClaimCaller, run: ClaimRunRow, harness: string, loopbackGateway: boolean): Promise<{ ok: true; modelCredential?: RunModelCredential; creditsTokenHash?: string } | { ok: false; response: RouteResponse }> {
  const frozenKey = run.agentDefinition?.apiKey, frozenCredits = run.agentDefinition?.credits
  if (!frozenKey && !frozenCredits) return { ok: true }
  const [{ validateRunApiKey }, { WorkspaceError }] = await Promise.all([import('@/lib/model-api-keys'), import('@/lib/workspace-error')])
  const refuse = async (health?: import('@/lib/model-route-rejection').ModelRouteHealth) => {
    const { persistRunCompletion } = await import('@/lib/run-publications')
    await persistRunCompletion(caller.userId, run.id, { stopReason: 'blocked', report: { summary: 'API key unavailable.', filesChanged: [], verify: { status: 'not_run' }, openQuestions: [], nextStep: null } }, caller.scopeDeviceId)
    afterJob('after:coordinator-wake', async () => { const { wakeCoordinator } = await import('@/lib/coordinator/wake'); await wakeCoordinator(caller.userId) })
    return { ok: false as const, response: RouteResponse.json({ error: 'API key unavailable.', code: 'apiKeyUnavailable', ...(health ? { health } : {}) }, { status: 409 }) }
  }
  if (harness !== 'claude_code' && harness !== 'codex') return refuse()
  const { GATEWAY_PATHS } = await import('@/lib/model-gateway/config')
  const gatewayUrl = new URL(withBasePath(harness === 'claude_code' ? GATEWAY_PATHS.anthropic : GATEWAY_PATHS.openai), requestUrl)
  if (gatewayUrl.protocol !== 'https:' && !loopbackGateway) return refuse()
  if (frozenKey) {
    try { await validateRunApiKey(pool, run.id, frozenKey.keyId) } catch (error) {
      if (error instanceof WorkspaceError) {
        if (error.code === 'apiKeyNotFound') return refuse()
        if (error.code === 'apiKeyInvalid') return refuse((await import('@/lib/model-route-rejection')).modelRouteRejection('keyRefused')?.health)
      }
      return { ok: false, response: RouteResponse.json({ error: 'API key unavailable.' }, { status: 409 }) }
    }
  }
  const { hashGatewayToken, mintGatewayToken } = await import('@/lib/model-gateway/token')
  const { token } = await mintGatewayToken(pool, { runId: run.id, ownerId: caller.userId, workspaceId: run.workspaceId ?? null, harness,
    model: frozenKey?.model ?? frozenCredits!.model, source: frozenKey ? { kind: 'api_key', keyId: frozenKey.keyId } : { kind: 'credits' } })
  const parsed = runModelCredentialSchema.safeParse({ kind: 'provider', protocol: harness === 'claude_code' ? 'anthropic' : 'openai', baseUrl: gatewayUrl.toString(), key: token })
  if (!parsed.success) return refuse()
  return { ok: true, modelCredential: parsed.data, ...(frozenKey ? {} : { creditsTokenHash: hashGatewayToken(token) }) }
}

async function acquireRunLease(ctx: ClaimProjectContext, policy: ClaimPolicy, projectEnvironment: ClaimResume['projectEnvironment'], cloudDesktop: boolean, githubWriteAllowed: boolean, leaseExpiresAt: string) {
  const { request, caller, device, deviceId, runId, admitted } = ctx
  const { run, agent, repo, harness } = admitted
  let factoryClaim: Record<string, unknown> = {}, factoryToken: Awaited<ReturnType<typeof issueRunToken>> | undefined
  let portableTaskWorkspace: ReturnType<typeof portableTaskWorkspaceReceiptSchema.parse> | undefined, fromEnvironmentSnapshot = false
  const portableTask = device.kind === 'cloud' && Boolean(repo.remoteUrl)
  const canCapturePortableTask = portableTask && !run.agentDefinition?.readOnly && (await import('@/lib/cloud-computer/e2b-task-workspace-archive')).portableTaskArchiveEnabled()
  const beforeClaim = async (tx: import('pg').PoolClient) => {
    if (!await deviceSessionHeld(tx, deviceId)) return false
    if (policy.subscription && !await nativeRunBinding(tx, caller.userId, agent.id, harness, policy.subscription.workspaceId, policy.subscription.id)) return false
    if (deploymentSwitch('factoryRouting') && deploymentSwitch('factoryLifecycle')) {
      const { guardFactoryClaim } = await import('@/lib/factory/runtime')
      try { factoryClaim = await guardFactoryClaim(tx, caller.userId, deviceId, runId, leaseExpiresAt) }
      catch (error) { if (error instanceof FactoryError) return false; throw error }
    }
    if (portableTask) {
      await tx.query('SELECT id FROM agent_runs WHERE id=$1 AND "userId"=$2 FOR UPDATE', [runId, caller.userId])
      const { rows: [machine] } = await tx.query<{ receipt: unknown; restorePending: boolean; capture: string | null; captureUntil: string | null }>(
        `SELECT lifecycle->'portableWorkspaceRestore' AS receipt, lifecycle ? 'portableWorkspaceRestorePending' AS "restorePending",
           lifecycle->>'portableWorkspaceCapture' AS capture, lifecycle->>'portableWorkspaceCaptureUntil' AS "captureUntil" FROM thread_machines
         WHERE "runId"=$1 AND "deviceId"=$2 AND "ownerId"=$3 AND "workspaceId"=$4 AND state<>'ended' FOR UPDATE`, [runId, deviceId, caller.userId, run.workspaceId])
      if (machine?.restorePending || (machine?.capture === 'pending' && Number(machine.captureUntil) > Date.now())) return false
      if (machine?.receipt != null) {
        if (request.headers.get(PORTABLE_TASK_WORKSPACE_HEADER) !== '1') return false
        portableTaskWorkspace = portableTaskWorkspaceReceiptSchema.parse(machine.receipt)
      }
    }
    return true
  }
  const afterClaim = async (tx: import('pg').PoolClient) => {
    await tx.query('UPDATE agent_runs SET "deviceTokenId"=$2,"machineAuthority"=$4 WHERE id=$1 AND "userId"=$3', [runId, caller.tokenId, caller.userId, policy.receivesRunCredentials])
    if (canCapturePortableTask) {
      await tx.query(`UPDATE thread_machines SET lifecycle=(lifecycle-'portableWorkspaceCaptureId'-'portableWorkspaceCaptureUntil')||'{"portableWorkspaceCapture":"writing"}'::jsonb
        WHERE "runId"=$1 AND "deviceId"=$2 AND "ownerId"=$3 AND "workspaceId"=$4 AND "snapshotId"<>'cloudflare-task-v1' AND state<>'ended'`, [runId, deviceId, caller.userId, run.workspaceId])
    }
    if (device.kind === 'cloud' && projectEnvironment && request.headers.get(ENVIRONMENT_SNAPSHOT_HEADER) === '1') {
      const source = await tx.query(`SELECT 1 FROM thread_machines WHERE "runId"=$1 AND "deviceId"=$2 AND "ownerId"=$3 AND "workspaceId"=$4 AND "environmentSnapshotId" IS NOT NULL`, [runId, deviceId, caller.userId, run.workspaceId])
      fromEnvironmentSnapshot = Boolean(source.rowCount)
    }
    if (factoryClaim.preserveQuestionWorktree === true) factoryToken = await (await import('@/lib/db')).withDatabaseClient(tx, () => issueRunToken(run))
  }
  let publication: ClaimPublication | null = null
  if (githubWriteAllowed && !run.agentDefinition?.readOnly && (device.kind !== 'cloud' || run.agentDefinition?.repositoryAdmission)) {
    try { publication = await (await import('@/lib/run-publications')).prepareRunPublication(run, repo.remoteUrl!) }
    catch (error) { if (!(error instanceof PublicationError)) throw error; return { ok: false as const, response: await rejectPublication(caller, runId, error) } }
  }
  const keyResult = await openRunModelCredential(request.url, caller, run, harness, policy.loopbackGateway)
  if (!keyResult.ok) return keyResult
  let computer: Awaited<ReturnType<typeof claimCloudRun>> = null
  if (device.kind === 'cloud') {
    const useComputer = cloudDesktop && run.agentDefinition?.readOnly !== true
    let claimed: Awaited<ReturnType<typeof claimCloudRun>>
    try { claimed = await claimCloudRun(pool, { userId: caller.userId, workspaceId: caller.scopeWorkspaceId! }, runId, deviceId, new Date(leaseExpiresAt), policy.subscription?.id ?? null, beforeClaim, afterClaim, useComputer, keyResult.creditsTokenHash) }
    catch (error) { if (error instanceof AgentProfileAdmissionError) return { ok: false as const, response: await rejectProfile(caller, deviceId, runId, error) }; throw error }
    if (!claimed) return { ok: false as const, response: RouteResponse.json({ error: 'Cloud computer run unavailable.' }, { status: 409 }) }
    computer = useComputer ? claimed : null
  } else {
    if (policy.subscription) await refreshProfileQuota(pool, { ownerId: caller.userId, workspaceId: policy.subscription.workspaceId, agentId: agent.id,
      model: run.agentDefinition?.model, subscriptionBindingId: policy.subscription.id, selection: run.agentDefinition?.agentProfile })
    let claim: Awaited<ReturnType<typeof claimLocalRun>>
    try { claim = await claimLocalRun(pool, runId, deviceId, new Date(leaseExpiresAt), policy.subscription?.id, beforeClaim, afterClaim) }
    catch (error) { if (error instanceof AgentProfileAdmissionError) return { ok: false as const, response: await rejectProfile(caller, deviceId, runId, error) }; throw error }
    if (claim !== 'claimed') return { ok: false as const, response: RouteResponse.json({ error: claim === 'cloud-required' ? 'Cloud computer worker required.' : 'Run is no longer queued for this device.' }, { status: 409 }) }
  }
  let localComputer: Awaited<ReturnType<typeof localComputerAuthority>> = null
  if (device.kind !== 'cloud' && device.computerUseEnabled !== false && device.computerUse?.installed) {
    const current = await localComputerAuthority(pool, caller.userId, deviceId, runId)
    if (current && (!caller.scopeWorkspaceId || caller.scopeWorkspaceId === current.workspaceId)) localComputer = current
  }
  return { ok: true as const, publication, computer, localComputer, factoryClaim, factoryToken, portableTaskWorkspace, fromEnvironmentSnapshot, initialModelCredential: keyResult.modelCredential }
}

function startPreparedCredentials(request: Request, caller: ClaimCaller, device: ClaimDevice, deviceId: string, run: ClaimRunRow, repo: ClaimRepoRow, harness: string, subscription: ClaimSubscription, loopbackGateway: boolean, leaseExpiresAt: string, githubRepository: boolean) {
  const startupAttributes = cloudStartupRunAttributes(run.id)
  return Promise.allSettled([
    cloudStartupSpan('cloud.worker.claim.native_credentials', startupAttributes, async (): Promise<{ context: NativeBrokerContext; credential: RunModelCredential } | undefined> => {
      if (!subscription) return undefined
      if (!leaseDevice(device, deviceId, caller.scopeDeviceId) || (harness !== 'claude_code' && harness !== 'codex'))
        throw new CodedError('run_credentials_unavailable', { detail: 'device_unavailable' })
      try {
        const { gatewayLiteLlm, GATEWAY_PATHS } = await import('@/lib/model-gateway/config')
        if (!gatewayLiteLlm()) throw new Error('model gateway unavailable')
        const protocol = harness === 'claude_code' ? 'anthropic' : 'openai'
        const gatewayUrl = new URL(withBasePath(GATEWAY_PATHS[protocol]), request.url)
        if (gatewayUrl.protocol !== 'https:' && !loopbackGateway) throw new Error('model gateway unavailable')
        const runtime = subscriptionRuntime(true)
        const context = await runtime.nativeContext(await runtime.nativeRun(caller.userId, deviceId, run.id), request.signal)
        const { mintGatewayToken } = await import('@/lib/model-gateway/token')
        const { token } = await mintGatewayToken(pool, { runId: run.id, ownerId: caller.userId, workspaceId: run.workspaceId ?? subscription.workspaceId, harness,
          model: context.modelId, source: { kind: 'subscription', deviceId } }, { subscriptionLeaseExpiresAt: leaseExpiresAt })
        return { context, credential: runModelCredentialSchema.parse({ kind: 'provider', protocol, baseUrl: gatewayUrl.toString(), key: token }) }
      } catch (error) { throw new CodedError('run_credentials_unavailable', { detail: nativeCredentialDetail(error), cause: error }) }
    }),
    cloudStartupSpan('cloud.worker.claim.github_credentials', startupAttributes, async () => {
      if (!githubRepository || !await githubMachineConfigured(caller.userId)) return undefined
      try {
        const issued = await githubMachineCredential(caller.userId, { remoteKey: repo.repoPath })
        return { token: issued.token, expiresAt: issued.expiresAt?.toISOString() ?? null }
      } catch (error) { throw new CodedError('run_credentials_unavailable', { detail: 'github_credentials', cause: error }) }
    }),
  ] as const)
}

async function awaitPreparedCredentials(preparedCredentials: ReturnType<typeof startPreparedCredentials> | undefined, caller: ClaimCaller, deviceId: string, runId: string, leaseExpiresAt: string, initialModelCredential?: RunModelCredential) {
  if (!preparedCredentials) return { ok: true as const, subscriptionContext: undefined, modelCredential: initialModelCredential, githubCredential: undefined }
  const [native, github] = await preparedCredentials
  const failures = [native, github].filter((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (failures.length) {
    const reason = failures[0].reason
    const failure = reason instanceof CodedError && reason.code === 'run_credentials_unavailable' ? reason
      : new CodedError('run_credentials_unavailable', { detail: 'native_credentials', cause: reason })
    console.warn(JSON.stringify({ msg: 'run_claim_credentials_failed', runId, failures: failures.map(result => causeFields(result.reason)) }))
    return { ok: false as const, response: await failPreparingClaim(caller, deviceId, runId, leaseExpiresAt, failure, 'Run credentials unavailable.') }
  }
  return {
    ok: true as const,
    subscriptionContext: native.status === 'fulfilled' ? native.value?.context : undefined,
    modelCredential: native.status === 'fulfilled' && native.value ? native.value.credential : initialModelCredential,
    githubCredential: github.status === 'fulfilled' ? github.value : undefined,
  }
}

async function provisionRunMcp(requestUrl: string, caller: ClaimCaller, run: ClaimRunRow, harness: string, servers: TaskMcpServer[], factoryToken: Awaited<ReturnType<typeof issueRunToken>> | undefined) {
  return (factoryToken ? Promise.resolve(factoryToken) : issueRunToken(run))
    .then(async ({ token }) => {
      const tools = personalMailboxEnabled() ? await (await import('@/lib/personal-mailbox-runtime')).personalWorkerMailboxAdvertised(caller.userId, run.id) : []
      // Connected apps, one MCP entry each on the device; best effort, never blocking the run.
      const apps = harness === 'claude_code' || harness === 'codex'
        ? await (await import('@/lib/app-tools-server')).runAppToolkits(caller.userId, run.botId ?? null).catch(() => {
          // boundary-fallback: optional connected-app MCP toolkits fail soft without blocking run claim
          return []
        })
        : []
      return { url: mcpResourceURL ?? new URL(withBasePath('/api/mcp'), requestUrl).toString(), token,
        decisionCatalogue: RUN_DECISION_CATALOGUE,
        mailboxCatalogue: { version: 1 as const, transport: 'mikka-stateless-2025-06-18' as const, tools },
        ...(tools.length ? { mailbox: true as const } : {}), ...(apps.length ? { apps } : {}), ...(servers.length ? { servers } : {}) }
    })
    .catch((error: unknown) => {
      if (servers.length) throw new CodedError('mcpUnavailable', { cause: error })
      console.error('Could not issue a run token', { name: error instanceof Error ? error.name : typeof error })
      return undefined
    })
}

async function composeAssignmentPolicy(caller: ClaimCaller, device: ClaimDevice, run: ClaimRunRow, cliPolicy: ClaimCliPolicy, publication: ClaimPublication | null, githubWriteAllowed: boolean, computer: Awaited<ReturnType<typeof claimCloudRun>>, localComputer: Awaited<ReturnType<typeof localComputerAuthority>>, benchmarkAssignment: Awaited<ReturnType<typeof claimBenchmarkAssignment>>, factoryClaim: Record<string, unknown>) {
  const push = publication && githubWriteAllowed && !cliPolicy.policy.readOnly && publication.policy.permissions.git_push === 'allow' ? 'allow' as const : 'deny' as const
  const resolvedPolicy = { ...cliPolicy.policy, permissions: { ...cliPolicy.policy.permissions, git_push: push } }
  const executionPolicy = run.agentDefinition?.readOnly ? readOnlyRunPolicy(resolvedPolicy) : resolvedPolicy
  const claimedComputer = computer?.permission ?? localComputer?.permission
  const computerPermission = device.computerUseEnabled === false ? 'deny' as const : claimedComputer
  const policy = computerPermission
    ? { ...executionPolicy, permissions: { ...executionPolicy.permissions, computer_use: executionPolicy.readOnly ? 'deny' as const : computerPermission } }
    : executionPolicy
  try {
    return { ok: true as const, assignmentPolicy: constrainedAssignmentPolicy(intersectRunPolicy(policy, run.agentDefinition?.policyCeiling), benchmarkAssignment?.policy ?? factoryClaim.policy) }
  } catch {
    const { persistRunCompletion } = await import('@/lib/run-publications')
    await persistRunCompletion(caller.userId, run.id, { stopReason: 'error', report: { summary: 'Frozen execution policy no longer fits the current owner policy.', filesChanged: [], verify: { status: 'not_run' }, openQuestions: [], nextStep: null } }, caller.scopeDeviceId)
    return { ok: false as const, response: RouteResponse.json({ error: 'Frozen execution policy is no longer permitted.' }, { status: 409 }) }
  }
}

function buildClaimPayload(current: ClaimCurrent, args: ClaimPayloadArgs) {
  const { request, caller, device, deviceId, run, repo, harness, leaseExpiresAt, cliPolicy, assignmentPolicy, distribution, taskWorkspaceId, taskRepository, taskInjection, settings, verifyCommand, publication, githubWriteAllowed, githubConnected, githubRepository, githubCredential, mcp, modelCredential, subscription, subscriptionContext, computer, localComputer, portableTaskWorkspace, projectEnvironment, fromEnvironmentSnapshot, startup, freshEnvironmentCheckout, threadContinuation, retry, goal, claudeGoal, frozenControl, planControl, factoryClaim, skillAssignment, benchmarkAssignment } = args
  const taskSecrets = issueTaskSecretAccess({ injection: taskInjection,
    endpoint: new URL(withBasePath(`/v1/task-secrets/${run.id}`), request.url).toString(), leaseExpiresAt,
    binding: { ownerId: current.userId, workspaceId: taskWorkspaceId, repository: taskRepository, runId: current.id, deviceId, deviceTokenId: caller.tokenId, attempt: current.attempt } })
  const assignedEnv = cloudStartupDiagnosticEnv(taskInjection.env, { deviceKind: device.kind, run: current, repository: remoteRepositoryRef(repo.remoteUrl), harness, subscriptionBindingId: subscription?.id })
  const initialRepository = device.kind === 'cloud' && repo.remoteUrl && !current.retryOf && !current.continuesRunId && !current.sessionId && request.headers.get(INITIAL_REPOSITORY_HEADER) === '1'
    ? deviceRepoSchema.safeParse({ repoId: repo.id, path: repo.repoPath, name: repo.repoPath.split('/').filter(Boolean).pop() ?? repo.repoPath, remoteUrl: repo.remoteUrl,
      ...(settings?.setup ? { setup: runnableSetup(settings.setup) } : {}), ...(settings?.networkAllow ? { networkAllow: settings.networkAllow } : {}) }).data : undefined
  const subscribesToPr = Boolean(!goal && mcp && current.botId && eveEventSubscriptionsEnabled() && request.headers.get(NATIVE_PR_SUBSCRIPTIONS_HEADER) === '1' && ['claude_code', 'codex'].includes(harness))
  const effort = !run.agentDefinition?.modelDispatch?.pro ? (run.agentDefinition?.modelDispatch?.effort ?? run.agentDefinition?.agentProfile?.effort ?? run.agentDefinition?.modelDispatch?.routing?.effort) : undefined
  return RouteResponse.json({
    ...(publication?.pushBranch ? { pushBranch: publication.pushBranch } : {}), acceptsModelObservations: true,
    ...(initialRepository ? { repo: initialRepository } : {}),
    ...profileSkillRunAssignment(current.agentDefinition?.agentProfile?.skills ?? []),
    runId: run.id, issueId: run.issueId, deviceId, repoId: repo.id,
    ...(run.agentDefinition?.traceContext ? { traceContext: { ...run.agentDefinition.traceContext, runId: run.id } } : {}),
    ...(repo.remoteUrl ? { remoteUrl: repo.remoteUrl, expectedRepoRemote: repo.remoteUrl } : {}),
    ...(run.baseBranch ? { baseBranch: run.baseBranch } : {}), harness, prompt: current.prompt,
    kind: current.kind, leaseExpiresAt, policyRevision: cliPolicy.revision,
    ...(runTestFixture(harness) ? { fixture: runTestFixture(harness) } : {}),
    ...(verifyCommand ? { verifyCommand } : {}), ...(cliPolicy.gitIdentity ? { gitIdentity: cliPolicy.gitIdentity } : {}), ...(mcp ? { mcp } : {}),
    ...((mcp || githubCredential) && githubConnected && githubRepository
      ? { github: { endpoint: (mcp?.url ?? new URL(withBasePath('/api/mcp'), request.url).toString()).replace(/\/api\/mcp\/?$/, '/api/runs/github-token'), repository: repo.repoPath.slice('v2/github.com/'.length), ...githubCredential,
        ...(publication?.pushBranch && githubWriteAllowed && (!publication.defaultDraft || subscribesToPr) && ['implement', 'fix'].includes(current.kind) && !assignmentPolicy.readOnly &&
          (request.headers.get(CUSTOM_TASK_BRANCH_HEADER) === '1' || /^mikka\/[a-z0-9-]+-[1-9][0-9]*$/.test(publication.pushBranch))
          ? { branch: publication.pushBranch, ...(subscribesToPr ? { subscribePr: true, draft: publication.defaultDraft } : {}) } : {}) } } : {}),
    ...(run.agentDefinition?.model ? { model: run.agentDefinition.model } : {}), ...(effort ? { effort } : {}),
    ...(run.agentDefinition?.modelDispatch?.serviceTier ? { serviceTier: run.agentDefinition.modelDispatch.serviceTier } : {}),
    ...(modelCredential ? { modelCredential } : {}),
    ...(subscription ? { ...(run.agentDefinition?.cliModelSelection ? {} : { model: subscription.modelId }), subscriptionBinding: { bindingId: subscription.id, ownerId: subscription.ownerId, workspaceId: subscription.workspaceId, consumerId: subscription.consumerId, route: subscription.route } } : {}),
    ...(subscriptionContext ? { subscriptionContext, model: subscriptionContext.modelId } : {}),
    ...(computer && assignmentPolicy.permissions.computer_use !== 'deny' ? { computer: { botId: computer.botId, ownerId: computer.ownerId, display: computer.display, policyVersion: computer.policyVersion } } : {}),
    ...(localComputer ? { localComputer } : {}), ...(portableTaskWorkspace ? { portableTaskWorkspace } : {}),
    ...(projectEnvironment ? { projectEnvironment: { id: projectEnvironment.id, revision: projectEnvironment.revision, ...(fromEnvironmentSnapshot ? { fromSnapshot: true } : {}), ...(startup.length ? { startupRepositories: startup } : {}), ...(projectEnvironment.setup ? { setup: runnableSetup(projectEnvironment.setup) } : {}) } } : {}),
    ...(Object.keys(assignedEnv).length ? { taskEnv: assignedEnv } : {}), ...(taskInjection.secretNames.length ? { taskSecretNames: taskInjection.secretNames } : {}),
    ...(taskSecrets ? { taskSecrets } : {}), ...(freshEnvironmentCheckout ? { freshEnvironmentCheckout: true as const } : {}),
    ...threadContinuation, ...retry, ...(goal?.success ? { codexGoal: goal.data } : {}),
    ...(claudeGoal ? { followUpControl: frozenControl } : planControl ? { followUpControl: planControl } : {}),
    ...withFactoryQuestionDeliveryContext(factoryClaim, {
      issueId: run.issueId, kind: current.kind, readOnly: assignmentPolicy.readOnly, gitPush: assignmentPolicy.permissions.git_push,
      repository: githubConnected && githubRepository ? repo.repoPath.slice('v2/github.com/'.length) : undefined, branch: publication?.pushBranch, baseBranch: run.baseBranch ?? undefined,
    }),
    ...skillAssignment, ...benchmarkAssignment, policy: assignmentPolicy,
    ...(distribution ? { policySnapshotRequired: distribution.required, policySnapshot: issuePolicySnapshot(distribution, assignmentPolicy) } : {}),
  }, { headers: PRIVATE_NO_STORE })
}

async function verifyClaimFence(current: ClaimCurrent, tx: ClaimFenceTx, refuse: (kind: 'requeue' | 'revoked') => false, args: ClaimFenceArgs) {
  const { caller, deviceId, run, repo, taskWorkspaceId, taskRepository, threadScopeRunId, goal, claudeGoal, frozenControl, earlier, resumeSessionId, projectEnvironment, mcpAuthority, mcp, mcpToolFilters, taskInjection } = args
  const currentGoal = current.agentDefinition?.codexGoal
  if (goal?.success ? !currentGoal || currentGoal.id !== goal.data.id || currentGoal.runId !== run.id
    || currentGoal.objective !== goal.data.objective || currentGoal.tokenBudget !== goal.data.tokenBudget
    || currentGoal.priorUsage?.tokensUsed !== goal.data.priorUsage?.tokensUsed || currentGoal.priorUsage?.timeUsedSeconds !== goal.data.priorUsage?.timeUsedSeconds
    || current.agentDefinition?.harness !== 'codex' || current.agentDefinition.followUpControl || current.questionContinuation
    || current.retryOf || current.kind !== run.kind || current.continuesRunId !== run.continuesRunId || current.sessionId && current.sessionId !== resumeSessionId
    : currentGoal !== undefined) return refuse('requeue')
  const currentControl = current.agentDefinition?.followUpControl, currentClaudeGoal = isClaudeGoalControl(current.agentDefinition?.harness, currentControl)
  const frozenSlash = frozenControl?.kind === 'slash' ? frozenControl : undefined
  if (currentClaudeGoal !== claudeGoal || (claudeGoal && (!currentClaudeGoal || currentControl.name !== frozenSlash?.name || currentControl.args !== frozenSlash?.args
    || current.continuesRunId !== run.continuesRunId || current.retryOf || current.questionContinuation || !matchesClaudeGoalModel(earlier?.agentDefinition, current.agentDefinition)
    || current.agentDefinition?.pinnedDeviceId !== deviceId || current.agentDefinition?.readOnly || current.kind !== run.kind || current.sessionId && current.sessionId !== resumeSessionId))) return refuse('requeue')
  const currentEnvironment = current.agentDefinition?.projectExecution?.environment, workspaceId = current.workspaceId
  if (!workspaceId || workspaceId !== taskWorkspaceId || current.deviceTokenId !== caller.tokenId || current.attempt !== run.attempt
    || current.agentDefinition?.executionIdentity?.workspaceId !== run.agentDefinition?.executionIdentity?.workspaceId
    || current.agentDefinition?.executionIdentity !== undefined && current.agentDefinition.executionIdentity?.workspaceId !== workspaceId
    || caller.scopeWorkspaceId && caller.scopeWorkspaceId !== workspaceId) return refuse('revoked')
  if (Boolean(currentEnvironment) !== Boolean(projectEnvironment) || currentEnvironment && (currentEnvironment.id !== projectEnvironment?.id || currentEnvironment.revision !== projectEnvironment?.revision || current.agentDefinition?.projectExecution?.workspaceId !== workspaceId)) return refuse('requeue')
  if (mcpAuthority?.servers.length) {
    try {
      const [{ lockNativeMcpAuthority }, { withLockedToolSwitches }] = await Promise.all([import('@/lib/plugins/workspace-mcp'), import('@/lib/plugins/native-mcp')])
      const locked = await lockNativeMcpAuthority(captureDatabaseQuery(tx), current.userId, mcpAuthority)
      if (mcp?.servers) mcp.servers = withLockedToolSwitches(mcp.servers, locked, mcpToolFilters)
    } catch (error) {
      if (!(error instanceof PluginError)) throw new McpValidationError('connection_lock', error)
      if (error.code !== 'mcpUnavailable') return refuse('revoked')
      throw error
    }
  }
  if (taskInjection.snapshot !== undefined) {
    if (workspaceId && !current.agentDefinition?.executionIdentity && !await executionMembersActive(workspaceId, [current.userId])) return refuse('revoked')
    const [currentRepo] = await tx.select({ remoteUrl: deviceRepos.remoteUrl }).from(deviceRepos).where(eq(deviceRepos.id, repo.id)).limit(1)
    if (!currentRepo || remoteRepositoryRef(currentRepo.remoteUrl) !== taskRepository) return refuse('requeue')
    try {
      const snapshot = currentEnvironment && workspaceId
        ? await environmentSecretSnapshot(workspaceId, taskRepository, currentEnvironment, current.userId, tx, threadScopeRunId)
        : await taskSecretSnapshot(workspaceId, taskRepository, current.userId, tx, undefined, undefined, threadScopeRunId)
      if (snapshot !== taskInjection.snapshot) return refuse('requeue')
    } catch (error) {
      if (error instanceof CodedError && error.code === 'task_secret_unavailable') return refuse('requeue')
      throw error
    }
  }
  if (goal?.success && resumeSessionId && !current.sessionId) await tx.update(agentRuns).set({ sessionId: resumeSessionId }).where(eq(agentRuns.id, run.id))
  return true
}

async function settleRefusedClaim(refusal: 'requeue' | 'revoked' | undefined, caller: ClaimCaller, device: ClaimDevice, deviceId: string, runId: string, leaseExpiresAt: string, factoryClaim: Record<string, unknown>) {
  if (refusal === 'requeue' && device.kind !== 'cloud' && !Object.keys(factoryClaim).length) {
    const { requeueLocalClaim, CLAIM_REQUEUE_LIMIT } = await import('@/lib/computer/claim')
    const requeued = await requeueLocalClaim(pool, { runId, userId: caller.userId, deviceId, leaseExpiresAt })
    if (requeued === 'requeued') {
      await revokeRunTokens(runId); notifyDeviceWork(deviceId)
      return RouteResponse.json({ error: 'Run changed before claim response.', code: 'runRequeued' }, { status: 409, headers: PRIVATE_NO_STORE })
    }
    if (requeued === 'limit') return failPreparingClaim(caller, deviceId, runId, leaseExpiresAt, new CodedError('run_failed', { detail: 'claim_requeue_limit' }), `The run kept changing while it was being claimed and stopped after ${CLAIM_REQUEUE_LIMIT} tries.`)
    if (requeued === 'receipted') return failPreparingClaim(caller, deviceId, runId, leaseExpiresAt, new CodedError('run_failed', { detail: 'claim_receipt_bound' }), 'The run changed while it was being claimed, and its skill assignment is bound to that claim.')
  }
  if (refusal) return failPreparingClaim(caller, deviceId, runId, leaseExpiresAt, new CodedError('run_access_denied'), 'Run access changed before claim response.')
  return RouteResponse.json({ error: 'Run access changed before claim response.' }, { status: 409 })
}

async function claimAuthorizedProject(ctx: ClaimProjectContext) {
  const { request, caller, device, deviceId, runId, taskWorkspaceId, admitted, timings } = ctx
  const { run, agent, repo, issueId, harness, goal, frozenControl, claudeGoal, mcpToolFilters } = admitted
  const resume = await resolveThreadResume(request, caller, deviceId, admitted)
  if (!resume.ok) return resume.response
  const recovery = await admitTaskAndRetryRecovery(request, caller, deviceId, run, issueId, timings)
  if (!recovery.ok) return recovery.response
  const policy = await resolveSubscriptionAndPolicy(request, caller, device, deviceId, run, agent, repo, harness)
  if (!policy.ok) return policy.response
  const taskRepository = remoteRepositoryRef(repo.remoteUrl)
  if (resume.projectEnvironment && run.agentDefinition?.projectExecution?.workspaceId !== taskWorkspaceId)
    return RouteResponse.json({ error: 'Environment workspace unavailable.', code: 'projectEnvironmentUnavailable' }, { status: 409 })
  const cloudDesktop = device.kind === 'cloud' && device.harnesses.some(info => info.harness === harness && info.computerBroker)
  if (device.kind === 'cloud' && (!cloudComputerTasksEnabled() || !caller.scopeWorkspaceId || caller.scopeDeviceId !== deviceId
    || !(policy.subscription ? policy.subscription.workspaceId === caller.scopeWorkspaceId : run.agentDefinition?.apiKey || run.agentDefinition?.credits)
    || !cloudDesktop && !repo.remoteUrl || taskWorkspaceId !== caller.scopeWorkspaceId))
    return RouteResponse.json({ error: 'Cloud computer worker unavailable.' }, { status: 409 })
  const threadScopeRunId = (await readRunChain(pool, run.userId, run.id))?.rootRunId ?? run.id
  const secretsAndMcp = await resolveTaskSecretsAndMcp(request, caller, deviceId, run, harness, taskWorkspaceId, taskRepository, resume.projectEnvironment, threadScopeRunId, mcpToolFilters)
  if (!secretsAndMcp.ok) return secretsAndMcp.response
  timings.next('acquire_lease')
  const leaseExpiresAt = new Date(Date.now() + SESSION_LEASE_MS).toISOString()
  const githubWriteAllowed = run.agentDefinition?.factoryExecution?.githubWriteAllowed !== false
  const leased = await acquireRunLease(ctx, policy, resume.projectEnvironment, cloudDesktop, githubWriteAllowed, leaseExpiresAt)
  if (!leased.ok) return leased.response
  timings.next('provenance')
  let skillAssignment, benchmarkAssignment
  try {
    skillAssignment = await skillAssignments.recordClaim(caller.userId, deviceId, runId, leaseExpiresAt, policy.supportsSkillArtifacts, policy.supportsTeamSkills)
    benchmarkAssignment = await claimBenchmarkAssignment(caller.userId, deviceId, runId, leaseExpiresAt)
  } catch (error) {
    const failed = await db.update(agentRuns).set({ status: 'failed', stopReason: 'blocked', failureDetails: serverRunFailure(runId, new Date(), new CodedError('run_failed', { cause: error })), error: 'Skill assignment provenance unavailable.', finishedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, caller.userId), eq(agentRuns.status, 'preparing'), eq(agentRuns.leaseExpiresAt, new Date(leaseExpiresAt)))).returning({ id: agentRuns.id })
    if (failed.length) { await runListChanged(db, runId); await runChanged(db, runId) }
    await afterRunEnded(caller.userId, runId)
    if (!(error instanceof ImprovementError)) throw error
    return RouteResponse.json({ error: error.code }, { status: 409 })
  }
  timings.next('assignment_context')
  const githubRepository = /^v2\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repo.repoPath) && harness !== 'mock'
  const preparedCredentials = policy.receivesRunCredentials ? startPreparedCredentials(request, caller, device, deviceId, run, repo, harness, policy.subscription, policy.loopbackGateway, leaseExpiresAt, githubRepository) : undefined
  const mcp = await provisionRunMcp(request.url, caller, run, harness, secretsAndMcp.servers, leased.factoryToken)
  const retryHarness = recovery.lost?.agentDefinition?.harness ?? (recovery.lost?.agentDefinition == null && recovery.lost?.agentId === run.agentId ? agent.harness : undefined)
  const planControl = frozenControl?.kind === 'plan' ? frozenControl : recovery.lostControl?.kind === 'plan' ? recovery.lostControl : undefined
  const retry = run.retryOf ? {
    continuesRunId: run.retryOf, followUp: planControl?.task ?? (recovery.lost?.stopReason === 'provider_failure' ? providerContinuationNote() : recovery.lost?.stopReason === 'quota_exhausted' ? quotaContinuationNote() : retryNote(run.attempt)),
    ...(recovery.lost?.sessionId && recovery.lost.deviceId === deviceId && retryHarness === harness && profileNativeSessionMatches(recovery.lost.agentDefinition, run.agentDefinition) ? { resumeSessionId: recovery.lost.sessionId } : {}),
    ...(recovery.resumeFrom && !recovery.requireWorktreeContinuation ? { resumeFrom: recovery.resumeFrom } : {}),
    ...(recovery.requireWorktreeContinuation ? { requireWorktreeContinuation: true as const } : {}),
  } : {}
  const followUp = resume.earlier ? run.agentDefinition?.workspaceReview ? await (await import('@/lib/coding-workspace/diff/feedback-brief')).reviewBatchFollowUp(pool, run) : continuationFollowUp(run.prompt) : null
  const threadContinuation = resume.earlier && run.continuesRunId ? {
    continuesRunId: run.continuesRunId, ...(followUp ? { followUp } : {}),
    ...(run.agentDefinition?.followUpControl ? { followUpControl: run.agentDefinition.followUpControl } : {}), ...(resume.resumeSessionId ? { resumeSessionId: resume.resumeSessionId } : {}),
  } : {}
  const settings = repo.remoteUrl ? await readRepositorySettings(caller.userId, repo.remoteUrl) : null
  const verifyCommand = settings ? settings.verifyCommand : device.kind === 'cloud' ? repo.verifyCommand : null
  const composed = await composeAssignmentPolicy(caller, device, run, policy.cliPolicy, leased.publication, githubWriteAllowed, leased.computer, leased.localComputer, benchmarkAssignment, leased.factoryClaim)
  if (!composed.ok) return composed.response
  timings.next('credentials_wait')
  const creds = await awaitPreparedCredentials(preparedCredentials, caller, deviceId, runId, leaseExpiresAt, leased.initialModelCredential)
  if (!creds.ok) return creds.response
  const githubConnected = policy.receivesRunCredentials ? Boolean(creds.githubCredential) : repo.repoPath.startsWith('v2/github.com/') && await githubMachineConfigured(caller.userId)
  timings.next('response_fence')
  let refusal: 'requeue' | 'revoked' | undefined
  const refuse = (kind: 'requeue' | 'revoked'): false => { refusal = kind; return false }
  const response = await authorizedClaimResponse(caller.userId, run, leaseExpiresAt, current => buildClaimPayload(current, {
    request, caller, device, deviceId, run, repo, harness, leaseExpiresAt, cliPolicy: policy.cliPolicy, assignmentPolicy: composed.assignmentPolicy,
    distribution: policy.distribution, taskWorkspaceId, taskRepository, taskInjection: secretsAndMcp.taskInjection, settings, verifyCommand,
    publication: leased.publication, githubWriteAllowed, githubConnected, githubRepository, githubCredential: creds.githubCredential, mcp,
    modelCredential: creds.modelCredential, subscription: policy.subscription, subscriptionContext: creds.subscriptionContext, computer: leased.computer,
    localComputer: leased.localComputer, portableTaskWorkspace: leased.portableTaskWorkspace, projectEnvironment: resume.projectEnvironment,
    fromEnvironmentSnapshot: leased.fromEnvironmentSnapshot, startup: resume.startup, freshEnvironmentCheckout: resume.freshEnvironmentCheckout,
    threadContinuation, retry, goal, claudeGoal, frozenControl, planControl, factoryClaim: leased.factoryClaim, skillAssignment, benchmarkAssignment,
  }), async (current, tx) => {
    refusal = undefined
    return verifyClaimFence(current, tx, refuse, {
      caller, deviceId, run, repo, taskWorkspaceId, taskRepository, threadScopeRunId, goal, claudeGoal, frozenControl, earlier: resume.earlier,
      resumeSessionId: resume.resumeSessionId, projectEnvironment: resume.projectEnvironment, mcpAuthority: secretsAndMcp.mcpAuthority, mcp, mcpToolFilters, taskInjection: secretsAndMcp.taskInjection,
    })
  }, kind => { refusal = kind }).catch((error: unknown) => {
    if (error instanceof McpValidationError || error instanceof ExecutionMcpAuthorityError || error instanceof PluginError && error.code === 'mcpUnavailable') {
      const failure = new CodedError('mcpUnavailable', { cause: error })
      logCodedError(failure, { runId, detail: error instanceof McpValidationError ? error.stage : undefined })
      return failPreparingClaim(caller, deviceId, runId, leaseExpiresAt, failure, 'MCP configuration unavailable.', new CodedError('run_mcp_unavailable'),
        error instanceof McpValidationError ? { stopReason: 'error', error: 'mcpUnavailable' } : undefined)
    }
    throw error
  })
  return response ?? settleRefusedClaim(refusal, caller, device, deviceId, runId, leaseExpiresAt, leased.factoryClaim)
}

/**
 * `POST /v1/devices/:deviceId/runs/:runId/claim`: hands the daemon everything
 * it needs to run. 409 means the run is not queued for this device — the
 * daemon's `RunNotPinnedHereError`, and it stops asking. A subscription
 * precondition failure closes its queued run with durable upgrade guidance.
 */
async function handlePOST(request: Request, { params }: { params: Promise<{ deviceId: string; runId: string }> }) {
  const { runId } = await params
  const attributes = cloudStartupRunAttributes(runId)
  return cloudStartupSpan('cloud.worker.claim', attributes, async () => {
    const timings = cloudStartupPhases(attributes, 'cloud.worker.claim')
    try { return await claimRun(request, { params }, timings) }
    finally { timings.end() }
  })
}

async function claimRun(request: Request, { params }: { params: Promise<{ deviceId: string; runId: string }> }, timings: ReturnType<typeof cloudStartupPhases>) {
  timings.next('authorize')
  const { deviceId, runId } = await params
  const authResult = await authenticateClaimDevice(request, deviceId, runId)
  if (!authResult.ok) return authResult.response
  const { caller, device } = authResult
  timings.next('identity')
  const admitted = await admitQueuedRun(request, caller, device, deviceId, runId)
  if (!admitted.ok) return admitted.response
  const { run, repo, harness } = admitted
  if (!run.workspaceId) return RouteResponse.json({ error: 'Run ownership unavailable.' }, { status: 409, headers: PRIVATE_NO_STORE })
  try {
    return await withRunProjectExecution({
      userId: caller.userId, botId: run.botId, workspaceId: run.workspaceId, issueId: admitted.issueId,
      repositoryKey: repo.remoteUrl ? repo.repoPath : null, baseBranch: run.baseBranch, runtime: device.kind === 'cloud' ? 'cloud' : 'local', harness,
    }, run.agentDefinition?.projectExecution, () => claimAuthorizedProject({
      request, caller, device, deviceId, runId, taskWorkspaceId: run.workspaceId!, admitted, timings,
    }))
  } catch (error) {
    if (!(error instanceof ActionFailureError)) throw error
    if (error.code === 'workspaceAccessDenied') {
      const unavailable = new PublicationError('issue_unavailable')
      return RouteResponse.json({ error: unavailable.message, code: unavailable.code }, { status: 409, headers: PRIVATE_NO_STORE })
    }
    return RouteResponse.json({ error: error.code, code: error.code }, { status: 409, headers: PRIVATE_NO_STORE })
  }
}

export const POST = withDeviceRoute(handlePOST)

/** The run owner's own subscription only (decision 2026-11-17: a subscription serves its owner only). */
async function localRunBinding(userId: string, agentId: string, harness: string) {
  return subscriptionRuntime().repository.nativeBinding(userId, agentId, harness)
}

/** Why the owner's own subscription gave no credential, as one closed detail. */
function nativeCredentialDetail(error: unknown): 'credential_missing' | 'credential_expired' | 'quota_exhausted' | 'native_credentials' {
  const code = error instanceof CodedError ? error.code : undefined
  if (code === 'binding_required' || code === 'account_unavailable' || code === 'disconnected' || code === 'binding_mismatch' || code === 'stale_binding') return 'credential_missing'
  if (code === 'reconnect_required' || code === 'pending_auth') return 'credential_expired'
  if (code === 'quota_exhausted') return 'quota_exhausted'
  return 'native_credentials'
}
