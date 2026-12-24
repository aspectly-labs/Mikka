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
import { and, desc, eq, isNotNull, isNull, ne, or, sql } from 'drizzle-orm'
import { isDeepStrictEqual } from 'node:util'
import { workerDefinitionDigest } from '@/lib/agent-kit/worker-digest'
import { DAEMON_PROTOCOL_VERSION } from '@mikka/protocol/daemon'
import { readOnlyRunPolicy } from '@mikka/protocol/agent-policy'
import { readRepositorySettings } from '@/lib/device-repositories'
import { daemonTestMode, repositoryBindingMatches } from '@mikka/protocol/repository'
import { localExecutionHarnesses } from '@/lib/device-agents'
import { runTestFixture } from '@/lib/run-test-fixture'
import { STANDALONE_THREAD_HEADER, STANDALONE_PRELAUNCH_HEADER, MIN_DAEMON_VERSION, SESSION_LEASE_MS, isDeviceOnline, REPO_ORIGIN_HEADER, PROJECT_ENVIRONMENT_HEADER, ENVIRONMENT_SNAPSHOT_HEADER, PORTABLE_TASK_WORKSPACE_HEADER, portableTaskWorkspaceReceiptSchema, ENVIRONMENT_REPOSITORIES_HEADER, RECOVERY_WORKTREE_HEADER, MODEL_CREDENTIAL_HEADER, MODEL_GATEWAY_LOOPBACK_HEADER, RUN_CREDENTIALS_HEADER, INITIAL_REPOSITORY_HEADER, CUSTOM_TASK_BRANCH_HEADER, CODEX_GOAL_HEADER, CODEX_GOAL_RESUME_HEADER, CLAUDE_GOAL_HEADER, NATIVE_PR_SUBSCRIPTIONS_HEADER, deviceRepoSchema, runnableSetup, runModelCredentialSchema, type RunModelCredential } from '@mikka/protocol/device'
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
import { readRunChain } from '@/lib/run-chain'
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
import { standaloneRunBound } from '@/lib/tenant-data/thread-bindings'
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
import { standaloneGitHubReadOnly } from '@/lib/github/run-token-exchange'
import { GitHubAccessError } from '@/lib/github/user-access-error'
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
  const caller = await authenticateDevice(request)
  if (!caller) return RouteResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { deviceId, runId } = await params
  if (caller.scopeDeviceId && caller.scopeDeviceId !== deviceId) return RouteResponse.json({ error: 'Unknown device.' }, { status: 404 })
  const device = await ownedDeviceWithReport(deviceId, caller.userId)
  if (!device) return RouteResponse.json({ error: 'Unknown device.' }, { status: 404 })
  if ((device.kind === 'local' && (device.protocolVersion ?? 0) < DAEMON_PROTOCOL_VERSION) || daemonTooOld(device)) {
    await failRunForDaemonUpgrade(runId, deviceId, caller.userId)
    return RouteResponse.json({ error: 'Upgrade the Mikka daemon before starting this thread.', code: 'daemonUpgradeRequired', protocolVersion: DAEMON_PROTOCOL_VERSION, minVersion: MIN_DAEMON_VERSION, daemonVersions: await daemonVersions() }, { status: 409 })
  }
  if (!device.enabled) return RouteResponse.json({ error: 'Scheduling is off for this device.' }, { status: 409 })
  // A run is leased for as long as the session that claims it (decision
  // 2026-11-17-2215); without an open session there is nothing to lease it to.
  // The claim transaction checks again under the device row lock (beforeClaim).
  if (!isDeviceOnline(device)) return RouteResponse.json({ error: 'Open the device session before claiming.', code: 'deviceSessionRequired' }, { status: 409 })
  timings.next('identity')
  const [run] = await db
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.deviceId, deviceId), eq(agentRuns.status, 'queued'), eq(agentRuns.userId, caller.userId),
      isNull(agentRuns.stopRequestedAt), isNull(agentRuns.deletedAt)))
    .limit(1)
  if (!run) return RouteResponse.json({ error: 'Run is not queued for this device.' }, { status: 409 })
  const definition = run.agentDefinition
  const goal = definition?.codexGoal === undefined ? undefined : codexGoalBindingSchema.safeParse(definition.codexGoal)
  if (goal && (!goal.success || goal.data.runId !== runId || run.retryOf || definition?.harness !== 'codex'
    || definition.followUpControl || run.questionContinuation || (run.kind !== 'implement' && run.kind !== 'fix')
    || goal.data.priorUsage && (!run.continuesRunId || (goal.data.tokenBudget !== null && goal.data.priorUsage.tokensUsed >= goal.data.tokenBudget)))) {
    return RouteResponse.json({ error: 'Goal admission does not match this run.', code: 'runInvalid' }, { status: 409 })
  }
  if (goal && (request.headers.get(CODEX_GOAL_HEADER) !== '1' ||
    (goal.success && goal.data.priorUsage && request.headers.get(CODEX_GOAL_RESUME_HEADER) !== '1'))) {
    return RouteResponse.json({ error: 'Upgrade the Mikka daemon before running a Goal.', code: 'daemonUpgradeRequired', protocolVersion: DAEMON_PROTOCOL_VERSION, minVersion: MIN_DAEMON_VERSION, daemonVersions: await daemonVersions() }, { status: 409 })
  }
  const frozenControl = definition?.followUpControl
  const claudeGoal = isClaudeGoalControl(definition?.harness, frozenControl)
  if (claudeGoal && (device.kind !== 'local' || !acceptsClaudeGoal(device) || request.headers.get(CLAUDE_GOAL_HEADER) !== '1')) {
    await failRunForDaemonUpgrade(runId, deviceId, caller.userId)
    return RouteResponse.json({ error: 'Upgrade the Mikka daemon before running a Goal.', code: 'daemonUpgradeRequired', protocolVersion: DAEMON_PROTOCOL_VERSION, minVersion: MIN_DAEMON_VERSION, daemonVersions: await daemonVersions() }, { status: 409 })
  }
  const taskMcpVersion = request.headers.get(TASK_MCP_HEADER)
  const previewToolFilters = taskMcpVersion === '2'
  const mcpToolFilters = previewToolFilters || request.headers.get(TASK_MCP_TOOL_FILTER_HEADER) === '1'
  if (run.agentDefinition?.customMcp?.servers.length && taskMcpVersion !== TASK_MCP_VERSION && !previewToolFilters) {
    await failRunForDaemonUpgrade(runId,deviceId,caller.userId)
    return RouteResponse.json({error:'Upgrade the Mikka daemon before using native MCP servers.',code:'daemonUpgradeRequired',protocolVersion:DAEMON_PROTOCOL_VERSION,minVersion:MIN_DAEMON_VERSION,daemonVersions:await daemonVersions()},{status:409})
  }

  const [agent] = await db.select().from(agents).where(eq(agents.id, run.agentId)).limit(1)
  const [repo] = run.deviceRepoId
    ? await db.select().from(deviceRepos).where(eq(deviceRepos.id, run.deviceRepoId)).limit(1)
    : []
  if ((agent && agent.userId !== caller.userId) || (repo && (repo.userId !== caller.userId || repo.deviceId !== deviceId)))
    return RouteResponse.json({ error: 'Run ownership unavailable.' }, { status: 409 })
  const standalone = !run.issueId && run.workspaceId && run.threadId &&
    await standaloneRunBound(pool, caller.userId, run.workspaceId, run.id) === run.threadId
  if (!agent || !repo || (!run.issueId && !standalone)) {
    const failed = await db.update(agentRuns)
      .set({ status: 'failed', stopReason: 'error', failureDetails: serverRunFailure(runId, new Date()), error: 'Run is missing its agent, repository or issue.', finishedAt: new Date(), updatedAt: new Date() })
      .where(eq(agentRuns.id, runId)).returning({ id: agentRuns.id })
    if (failed.length) { await runListChanged(db, runId); await runChanged(db, runId) }
    await afterRunEnded(caller.userId, runId)
    return RouteResponse.json({ error: 'Run is missing its agent, repository or issue.' }, { status: 409 })
  }
  if (run.userId !== caller.userId || agent.userId !== caller.userId || repo.userId !== caller.userId || repo.deviceId !== deviceId) return RouteResponse.json({ error: 'Run owner mismatch.' }, { status: 409 })
  if (standalone && request.headers.get(STANDALONE_THREAD_HEADER) !== '1') {
    await failRunForDaemonUpgrade(runId, deviceId, caller.userId)
    return RouteResponse.json({ error: 'Upgrade the Mikka daemon before starting this thread.', code: 'daemonUpgradeRequired', protocolVersion: DAEMON_PROTOCOL_VERSION, minVersion: MIN_DAEMON_VERSION, daemonVersions: await daemonVersions() }, { status: 409 })
  }
  const isolated = standalone && !repo.remoteUrl && !repo.localPath && repo.repoPath === `thread:${run.threadId}`
  if ((standalone && !repo.remoteUrl && !isolated) ||
    (device.kind === 'local' && !isolated && !repositoryBindingMatches(repo.repoPath, repo.remoteUrl, { allowFile: daemonTestMode(runtimeEnv()) })))
    return RouteResponse.json({ error: 'Repository identity must be confirmed before scheduling a new thread.' }, { status: 409 })
  if (repo.remoteUrl && request.headers.get(REPO_ORIGIN_HEADER) !== '1') return RouteResponse.json({ error: 'Device update required for repository verification.' }, { status: 409 })
  const issueId = run.issueId
  const sourceScope = issueId ? eq(agentRuns.issueId, issueId) : and(isNull(agentRuns.issueId),
    eq(agentRuns.threadId, run.threadId!), eq(agentRuns.workspaceId, run.workspaceId!), isNull(agentRuns.deletedAt))
  const harness = run.agentDefinition?.harness ?? agent.harness
  const claimAuthorizedProject = async () => {
  const projectEnvironment = run.agentDefinition?.projectExecution?.environment
  if (projectEnvironment && request.headers.get(PROJECT_ENVIRONMENT_HEADER) !== '1') return RouteResponse.json({ error: 'Device update required for the selected environment.', code: 'projectEnvironmentUnavailable' }, { status: 409 })
  const version = !run.retryOf && run.continuesRunId && (await pool.query(
    'SELECT 1 FROM thread_reply_versions WHERE "resultRunId"=$1 AND "userId"=$2 AND "workspaceId"=$3',
    [run.id,caller.userId,run.workspaceId])).rowCount
  // #4072. Claim timestamps already exist before a workspace is prepared.
  // Only an acknowledged cancellation can supersede that evidence.
  const prelaunchWorkspace = sql<string | null>`CASE WHEN
    ${agentRuns.status} = 'cancelled' AND ${agentRuns.stopReason} = 'cancelled'
    AND ${agentRuns.stopRequestedAt} IS NOT NULL AND ${agentRuns.sessionId} IS NULL
    AND ${agentRuns.report} #>> '{safePoint,session}' = 'not_started'
    AND ${agentRuns.report} #>> '{safePoint,checkpoint}' = 'unavailable'
    THEN ${agentRuns.report} #>> '{safePoint,workspace}' END`
  const sourceFields = {
    id: agentRuns.id, baseBranch: agentRuns.baseBranch, sessionId: agentRuns.sessionId, deviceId: agentRuns.deviceId,
    agentId: agentRuns.agentId, agentDefinition: agentRuns.agentDefinition, deviceRepoId: agentRuns.deviceRepoId,
    startedAt: agentRuns.startedAt, deviceTokenId: agentRuns.deviceTokenId, worktreePath: agentRuns.worktreePath,
    status: agentRuns.status,
  }
  const [parent] = !version && !run.retryOf && run.continuesRunId
    ? await db.select({ ...sourceFields, prelaunchWorkspace }).from(agentRuns)
      .where(and(eq(agentRuns.id, run.continuesRunId), eq(agentRuns.userId, caller.userId), sourceScope)).limit(1)
    : []
  if (standalone && !run.retryOf && run.continuesRunId && !parent)
    return RouteResponse.json({ error: 'Thread source unavailable.' }, { status: 409 })
  // A cancelled queue entry or failed provisioning never reached a daemon.
  // Keep its history, but resume only the last workspace that actually ran.
  const unclaimed = standalone && parent && (parent.status === 'failed' || parent.status === 'stopped' || parent.status === 'cancelled') &&
    !parent.startedAt && !parent.deviceTokenId && !parent.sessionId && !parent.worktreePath
  // A ready first checkout is itself a resume target. Later preparations
  // use that same checkout, so prefer the last executed run (and its own
  // session ID), falling back to the earliest ready checkout if none ran.
  const revisitSource = standalone && (unclaimed || parent?.prelaunchWorkspace === 'absent' || parent?.prelaunchWorkspace === 'ready')
  const ready = sql`${prelaunchWorkspace} = 'ready'`
  const [source] = revisitSource
    ? await db.select(sourceFields).from(agentRuns).where(and(sourceScope, eq(agentRuns.userId, caller.userId),
      ne(agentRuns.id, run.id), sql`${prelaunchWorkspace} IS DISTINCT FROM 'absent'`,
      or(ready, isNotNull(agentRuns.startedAt), isNotNull(agentRuns.deviceTokenId),
        isNotNull(agentRuns.sessionId), isNotNull(agentRuns.worktreePath), eq(agentRuns.status, 'succeeded'))))
      .orderBy(sql`CASE WHEN ${ready} THEN ${agentRuns.createdAt} END ASC NULLS FIRST`,
        desc(agentRuns.createdAt), desc(agentRuns.id)).limit(1)
    : [parent]
  const canResume = (previous: typeof run.agentDefinition) => standalone
    ? Boolean(previous?.executionIdentity && definition?.executionIdentity &&
      isDeepStrictEqual(previous.executionIdentity, definition.executionIdentity) &&
      workerDefinitionDigest(previous) === workerDefinitionDigest(definition))
    : profileNativeSessionMatches(previous, definition)
  // Keep the recorded thread ancestry. A different environment or base needs its
  // own checkout and setup; an earlier worktree can still contain uncommitted work.
  const previousEnvironment = source?.agentDefinition?.projectExecution?.environment
  const freshEnvironmentCheckout = Boolean(source && (source.baseBranch !== run.baseBranch ||
    previousEnvironment?.id !== projectEnvironment?.id || previousEnvironment?.revision !== projectEnvironment?.revision))
  if (standalone && source && (freshEnvironmentCheckout || source.deviceId !== deviceId || source.deviceRepoId !== run.deviceRepoId))
    return RouteResponse.json({ error: 'Original thread workspace unavailable.', code: 'checkpointRecoveryUnavailable' }, { status: 409 })
  const earlier = freshEnvironmentCheckout ? undefined : source
  const earlierHarness = earlier?.agentDefinition?.harness ?? (earlier?.agentDefinition == null && earlier?.agentId === run.agentId ? agent.harness : undefined)
  const resumeSessionId = earlier?.sessionId && earlier.deviceId === deviceId && earlierHarness === harness &&
    canResume(earlier.agentDefinition) ? earlier.sessionId : undefined
  if (goal && run.continuesRunId && !resumeSessionId) {
    return RouteResponse.json({ error: 'The original Codex Goal session is unavailable.', code: 'runInvalid' }, { status: 409 })
  }
  const rejectClaudeGoal = async () => {
    const error = 'The original Claude Code Goal session is unavailable.'
    const now = new Date()
    const failed = await db.update(agentRuns)
      .set({ status: 'failed', stopReason: 'error', failureDetails: serverRunFailure(runId, now), error, finishedAt: now, updatedAt: now })
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, caller.userId), eq(agentRuns.deviceId, deviceId),
        eq(agentRuns.status, 'queued'), isNull(agentRuns.stopRequestedAt), isNull(agentRuns.deletedAt))).returning({ id: agentRuns.id })
    if (failed.length) { await runListChanged(db, runId); await runChanged(db, runId); await afterRunEnded(caller.userId, runId) }
    return RouteResponse.json({ error, code: 'runInvalid' }, { status: 409 })
  }
  if (claudeGoal && (!resumeSessionId || definition?.pinnedDeviceId !== deviceId || !matchesClaudeGoalModel(earlier?.agentDefinition, definition) ||
    run.questionContinuation || run.retryOf || definition.readOnly || (run.kind !== 'implement' && run.kind !== 'fix'))) return rejectClaudeGoal()
  const startup = startupRepositories(projectEnvironment, repo.repoPath)
  if ((startup.length || freshEnvironmentCheckout) && request.headers.get(ENVIRONMENT_REPOSITORIES_HEADER) !== '1')
    return RouteResponse.json({ error: 'Device update required for environment repositories.', code: 'projectEnvironmentUnavailable' }, { status: 409 })
  const rejectProfile = async (error: AgentProfileAdmissionError) => {
    logCodedError(error, { runId })
    const summary = 'The selected Agent Profile changed or is no longer available. Select an available Profile for a new run.'
    // The claim transaction has rolled back. Only its still-unclaimed row may
    // be settled; a concurrent claim/stop must never be overwritten.
    const rejected = await db.update(agentRuns).set({ status: 'failed', stopReason: 'blocked', error: summary, failureDetails: serverRunFailure(runId, new Date(), new CodedError('run_failed', { cause: error })),
      report: { summary, filesChanged: [], verify: { status: 'not_run' }, openQuestions: [], nextStep: null }, finishedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, caller.userId), eq(agentRuns.deviceId, deviceId), eq(agentRuns.status, 'queued'), isNull(agentRuns.stopRequestedAt)))
      .returning({ id: agentRuns.id })
    if (rejected.length) await afterRunEnded(caller.userId, runId)
    return RouteResponse.json({ error: summary, code: 'agentProfileUnavailable' }, { status: 409 })
  }
  const rejectPublication = async (error: PublicationError) => {
    const { persistRunCompletion } = await import('@/lib/run-publications')
    await persistRunCompletion(caller.userId, runId, { stopReason: 'error', report: { summary: error.message, filesChanged: [], verify: { status: 'not_run' }, openQuestions: [], nextStep: null } })
    afterJob('after:coordinator-wake', async () => { const { wakeCoordinator } = await import('@/lib/coordinator/wake'); await wakeCoordinator(caller.userId) })
    return RouteResponse.json({ error: error.message, code: error.code }, { status: 409 })
  }
  // Preserve the task-access denial before narrower policy parsing or any
  // claim preparation. Publication and the final response recheck it later.
  timings.next('admission')
  const claimIssue = issueId ? await issueForUser(caller.userId, issueId) : null
  if (issueId && !claimIssue) return rejectPublication(new PublicationError('issue_unavailable'))
  // Task and Run ownership is persisted host data. Neither a claim token nor
  // an old frozen execution scope can assign the task to another workspace.
  if (!run.workspaceId || (claimIssue && (claimIssue.ownershipState !== 'bound' || claimIssue.workspaceId !== run.workspaceId))
    || caller.scopeWorkspaceId && caller.scopeWorkspaceId !== run.workspaceId
    || run.agentDefinition?.executionIdentity !== undefined && run.agentDefinition.executionIdentity?.workspaceId !== run.workspaceId)
    return RouteResponse.json({ error: 'Run ownership unavailable.' }, { status: 409 })
  // Historical generic retries cannot turn an original-session answer into
  // a fresh execution, even when their Factory attempt is no longer present.
  if (run.retryOf && issueId && await blockQuestionRetry(pool, caller.userId, issueId, runId) && (await afterRunEnded(caller.userId, runId), true)) return RouteResponse.json({ error: 'Generic retry cannot replay an original-session question answer; explicit recovery required.' }, { status: 409 })
  const [lost] = run.retryOf
    ? await db.select({ ...sourceFields, stopReason: agentRuns.stopReason, report: agentRuns.report }).from(agentRuns)
      .where(and(eq(agentRuns.id, run.retryOf), eq(agentRuns.userId, caller.userId), sourceScope)).limit(1)
    : []
  if (standalone && run.retryOf && !lost) return RouteResponse.json({ error: 'Retry source unavailable.' }, { status: 409 })
  const lostControl = lost?.agentDefinition?.followUpControl
  if (isClaudeGoalControl(lost?.agentDefinition?.harness, lostControl)) return rejectClaudeGoal()
  const providerCheckpointUnavailable = lost?.stopReason === 'provider_failure' && lost.report?.providerCheckpoint === 'unavailable'
  // A failed final upload supersedes any older patch. Only the original
  // worktree may continue; another device must never replay an older tree.
  const resumeFrom = run.retryOf && !providerCheckpointUnavailable ? await latestCheckpoint(run.retryOf) : null
  const recoveryError = run.retryOf
    ? providerCheckpointUnavailable ? 'A usable final recovery snapshot is unavailable. Continue in the original worktree.'
      : checkpointRecoveryError(resumeFrom) ?? (!resumeFrom ? 'No uploaded recovery snapshot is available.' : null)
    : null
  const sameWorkspace = lost?.deviceId === deviceId && (!standalone ||
    (lost.deviceRepoId === run.deviceRepoId && lost.baseBranch === run.baseBranch &&
      isDeepStrictEqual(lost.agentDefinition?.projectExecution, definition?.projectExecution)))
  const requireWorktreeContinuation = Boolean(recoveryError && sameWorkspace && request.headers.get(RECOVERY_WORKTREE_HEADER) === '1')
  if (recoveryError && !requireWorktreeContinuation) {
    const { persistRunCompletion } = await import('@/lib/run-publications')
    await persistRunCompletion(caller.userId, runId, { stopReason: 'blocked', report: { summary: recoveryError, filesChanged: [], verify: { status: 'not_run' }, openQuestions: [], nextStep: null } }, caller.scopeDeviceId)
    afterJob('after:coordinator-wake', async () => { const { wakeCoordinator } = await import('@/lib/coordinator/wake'); await wakeCoordinator(caller.userId) })
    return RouteResponse.json({ error: recoveryError, code: 'checkpointRecoveryUnavailable' }, { status: 409 })
  }
  const supportsSkillArtifacts = request.headers.get(SKILL_ARTIFACT_HEADER) === '1'
  const supportsTeamSkills = request.headers.get(TEAM_SKILL_HEADER) === '1'
  const receivesRunCredentials = request.headers.get(RUN_CREDENTIALS_HEADER) === '1'
  try { await skillAssignments.preflight(caller.userId, runId, supportsSkillArtifacts, supportsTeamSkills) } catch (error) {
    if (!(error instanceof ImprovementError)) throw error
    return RouteResponse.json({ error: error.code }, { status: error.code === 'notFound' ? 404 : 409 })
  }
  const pinned = run.agentDefinition?.subscription
  let subscription: Awaited<ReturnType<ReturnType<typeof subscriptionRuntime>['repository']['nativeBinding']>>
  try { subscription = deploymentSwitch('byos')
    ? run.agentDefinition && !pinned ? null : device.kind === 'cloud'
      ? await nativeRunBinding(pool, caller.userId, agent.id, harness, caller.scopeWorkspaceId, pinned?.bindingId)
      : pinned ? await nativeRunBinding(pool, caller.userId, agent.id, harness, undefined, pinned.bindingId) : await localRunBinding(caller.userId, agent.id, harness) : null
  } catch { return RouteResponse.json({ error:'Subscription unavailable.' },{ status:409 }) }
  if (pinned && (!subscription || subscription.id !== pinned.bindingId || subscription.modelId !== pinned.modelId || subscription.route !== pinned.route || subscription.consumerId !== agent.id)) return RouteResponse.json({ error:'Pinned subscription unavailable.' },{ status:409 })
  if (subscription && !device.harnesses.some(info => info.harness === harness && info.installed && info.toolApproval && info.subscriptionBroker && !info.subscriptionPreflight)) {
    if (device.kind === 'local' && (harness === 'codex' || harness === 'claude_code')) {
      const info = device.harnesses.find(info => info.harness === harness)
      const detail = subscriptionPreflightSchema.safeParse(info?.subscriptionPreflight).data ?? (!info?.installed ? 'cli_missing' : 'adapter_start_failed')
      await failQueuedSubscriptionRuntime(runId, deviceId, caller.userId, { harness, bindingId: subscription.id })
      return RouteResponse.json({ error: messages.RunErrors.subscription_local_runtime_unavailable[detail ?? 'default'], code: 'subscription_local_runtime_unavailable', ...(detail ? { detail } : {}) }, { status: 409 })
    }
    return RouteResponse.json({ error: 'Subscription requires a broker-enabled hosted runner.' }, { status: 409 })
  }
  if (subscription && (!receivesRunCredentials || request.headers.get(SUBSCRIPTION_GATEWAY_HEADER) !== '1')) {
    // Released daemons decode upgrade metadata through the 409 claim contract.
    await failRunForDaemonUpgrade(runId, deviceId, caller.userId)
    return RouteResponse.json({ error: 'Upgrade the Mikka daemon before starting this thread.', code: 'daemonUpgradeRequired', protocolVersion: DAEMON_PROTOCOL_VERSION, daemonVersions: await daemonVersions() }, { status: 409 })
  }
  if (device.kind === 'local' && ((!repo.remoteUrl && !isolated) || !localExecutionHarnesses(device.harnesses).includes(harness))) return RouteResponse.json({ error: 'Repository or execution harness unavailable.' }, { status: 409 })
  if ((harness === 'codex' || harness === 'claude_code') && !device.harnesses.some(info => info.harness === harness && info.installed && info.toolApproval === true)) return RouteResponse.json({ error: 'Run approval capability unavailable.' }, { status: 409 })
  // A run frozen on the person's API key goes only to a daemon that injects it; nothing is opened yet.
  const frozenKey = run.agentDefinition?.apiKey
  // Paid by Mikka 额度: the CLI reaches the model only through the Mikka model gateway (decision 2026-11-15-2000).
  const frozenCredits = run.agentDefinition?.credits
  const requestUrl = new URL(request.url)
  const loopbackGateway = requestUrl.protocol === 'http:' && isLoopbackHost(requestUrl.hostname)
    && device.kind === 'local' && requestUrl.origin === resolveAppOrigin(runtimeEnv())
  if ((frozenKey || frozenCredits) && (subscription || pinned)) return RouteResponse.json({ error: 'Run credential unavailable.' }, { status: 409 })
  if ((frozenKey || frozenCredits) && (request.headers.get(MODEL_CREDENTIAL_HEADER) !== '1'
    || loopbackGateway && request.headers.get(MODEL_GATEWAY_LOOPBACK_HEADER) !== '1')) return RouteResponse.json({ error: 'Upgrade the Mikka daemon before starting this thread.', code: 'daemonUpgradeRequired', protocolVersion: DAEMON_PROTOCOL_VERSION, daemonVersions: await daemonVersions() }, { status: 409 })
  let cliPolicy: Awaited<ReturnType<typeof readCliRunPolicy>>
  try {
    cliPolicy = await readCliRunPolicy(pool, runId, caller.userId, undefined, { includeGitIdentity: true })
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
  }
  catch (error) { return RouteResponse.json({ error: error instanceof ModelAdmissionError ? error.code : 'Agent policy unavailable.' }, { status: 409 }) }
  const snapshotCapability = request.headers.get(POLICY_SNAPSHOT_HEADER)
  if ((snapshotCapability !== null && snapshotCapability !== POLICY_SNAPSHOT_VERSION) || (cliPolicy.policySnapshotRequired && snapshotCapability !== POLICY_SNAPSHOT_VERSION)) return RouteResponse.json({error:'Signed policy consumer required.',code:'policyConsumerUpgradeRequired'},{status:409})
  let distribution: ReturnType<typeof policyDistributionContext> | undefined
  if (snapshotCapability === POLICY_SNAPSHOT_VERSION) {
    try { distribution = policyDistributionContext(await requestDevicePolicyIssuer(request,caller,deviceId,runId),caller.userId,deviceId,runId,cliPolicy) }
    catch { return RouteResponse.json({error:'Policy signing unavailable.'},{status:503}) }
  }
  timings.next('acquire_lease')
  // Upper bound only: `disconnected` ends the lease (lib/device-session.ts).
  const leaseExpiresAt = new Date(Date.now() + SESSION_LEASE_MS).toISOString()
  let factoryClaim: Record<string, unknown> = {}
  let factoryToken: Awaited<ReturnType<typeof issueRunToken>> | undefined
  let portableTaskWorkspace: ReturnType<typeof portableTaskWorkspaceReceiptSchema.parse> | undefined
  const portableTask = Boolean(issueId) && device.kind === 'cloud' && Boolean(repo.remoteUrl)
  const canCapturePortableTask = portableTask && !run.agentDefinition?.readOnly &&
    (await import('@/lib/cloud-computer/e2b-task-workspace-archive')).portableTaskArchiveEnabled()
  const beforeClaim = async (tx: import('pg').PoolClient) => {
    // Same lock order as a `disconnected` report (device, then run): either it
    // waits for this claim and ends its lease, or this claim sees the session closed.
    if (!await deviceSessionHeld(tx, deviceId)) return false
    // Scope may change while publication/policy preparation awaits. Recheck the same frozen
    // binding, including both members and the share, before taking the lease.
    if (subscription && !await nativeRunBinding(tx, caller.userId, agent.id, harness, subscription.workspaceId, subscription.id)) return false
    if (deploymentSwitch('factoryRouting') && deploymentSwitch('factoryLifecycle')) {
      const { guardFactoryClaim } = await import('@/lib/factory/runtime')
      try { factoryClaim = await guardFactoryClaim(tx,caller.userId,deviceId,runId,leaseExpiresAt) }
      catch (error) { if (error instanceof FactoryError) return false; throw error }
    }
    if (portableTask) {
      // Park locks the run before its machine. Take those locks in that
      // order before returning a receipt or authorizing a new writer.
      await tx.query('SELECT id FROM agent_runs WHERE id=$1 AND "userId"=$2 FOR UPDATE', [runId, caller.userId])
      const { rows: [machine] } = await tx.query<{ receipt: unknown; restorePending: boolean; capture: string | null; captureUntil: string | null }>(
        `SELECT lifecycle->'portableWorkspaceRestore' AS receipt, lifecycle ? 'portableWorkspaceRestorePending' AS "restorePending",
           lifecycle->>'portableWorkspaceCapture' AS capture,
           lifecycle->>'portableWorkspaceCaptureUntil' AS "captureUntil" FROM thread_machines
         WHERE "runId"=$1 AND "deviceId"=$2 AND "ownerId"=$3 AND "workspaceId"=$4
           AND state<>'ended' FOR UPDATE`, [runId, deviceId, caller.userId, run.workspaceId])
      if (machine?.restorePending || (machine?.capture === 'pending' && Number(machine.captureUntil) > Date.now())) return false
      if (machine?.receipt != null) {
        if (request.headers.get(PORTABLE_TASK_WORKSPACE_HEADER) !== '1') return false
        portableTaskWorkspace = portableTaskWorkspaceReceiptSchema.parse(machine.receipt)
      }
    }
    return true
  }
  let fromEnvironmentSnapshot = false
  const afterClaim = async (tx: import('pg').PoolClient) => {
    await tx.query('UPDATE agent_runs SET "deviceTokenId"=$2,"machineAuthority"=$4 WHERE id=$1 AND "userId"=$3', [runId, caller.tokenId, caller.userId, receivesRunCredentials])
    if (canCapturePortableTask) {
      await tx.query(`UPDATE thread_machines SET lifecycle=(lifecycle-'portableWorkspaceCaptureId'-'portableWorkspaceCaptureUntil')
          ||'{"portableWorkspaceCapture":"writing"}'::jsonb
        WHERE "runId"=$1 AND "deviceId"=$2 AND "ownerId"=$3 AND "workspaceId"=$4
          AND "snapshotId"<>'cloudflare-task-v1' AND state<>'ended'`, [runId, deviceId, caller.userId, run.workspaceId])
    }
    if (device.kind === 'cloud' && projectEnvironment && request.headers.get(ENVIRONMENT_SNAPSHOT_HEADER) === '1') {
      const source = await tx.query(`SELECT 1 FROM thread_machines WHERE "runId"=$1 AND "deviceId"=$2
        AND "ownerId"=$3 AND "workspaceId"=$4 AND "environmentSnapshotId" IS NOT NULL`, [runId, deviceId, caller.userId, run.workspaceId])
      fromEnvironmentSnapshot = Boolean(source.rowCount)
    }
    if (factoryClaim.preserveQuestionWorktree === true) {
      const { withDatabaseClient } = await import('@/lib/db')
      factoryToken = await withDatabaseClient(tx, () => issueRunToken(run))
    }
  }
  // The gateway token is minted at claim for this run only. Key validation records the run so
  // withdrawing the key stops it. The provider key stays on the server.
  let modelCredential: RunModelCredential | undefined
  let creditsTokenHash: string | undefined
  const openRunKey = async (): Promise<RouteResponse | null> => {
    if (!frozenKey && !frozenCredits) return null
    const [{ validateRunApiKey }, { WorkspaceError }] = await Promise.all([import('@/lib/model-api-keys'), import('@/lib/workspace-error')])
    const refuse = async (health?: import('@/lib/model-route-rejection').ModelRouteHealth) => {
      const { persistRunCompletion } = await import('@/lib/run-publications')
      await persistRunCompletion(caller.userId, runId, { stopReason: 'blocked', report: { summary: 'API key unavailable.', filesChanged: [], verify: { status: 'not_run' }, openQuestions: [], nextStep: null } }, caller.scopeDeviceId)
      afterJob('after:coordinator-wake', async () => { const { wakeCoordinator } = await import('@/lib/coordinator/wake'); await wakeCoordinator(caller.userId) })
      return RouteResponse.json({ error: 'API key unavailable.', code: 'apiKeyUnavailable', ...(health ? { health } : {}) }, { status: 409 })
    }
    if (harness !== 'claude_code' && harness !== 'codex') return refuse()
    // HTTP is only for a local runner on this server's configured loopback origin.
    const { GATEWAY_PATHS } = await import('@/lib/model-gateway/config')
    const gatewayUrl = new URL(withBasePath(harness === 'claude_code' ? GATEWAY_PATHS.anthropic : GATEWAY_PATHS.openai), request.url)
    if (gatewayUrl.protocol !== 'https:' && !loopbackGateway) return refuse()
    if (frozenKey) {
      try { await validateRunApiKey(pool, runId, frozenKey.keyId) }
      catch (error) {
        if (error instanceof WorkspaceError) {
          if (error.code === 'apiKeyNotFound') return refuse()
          if (error.code === 'apiKeyInvalid') {
            const { modelRouteRejection } = await import('@/lib/model-route-rejection')
            return refuse(modelRouteRejection('keyRefused')?.health)
          }
        }
        return RouteResponse.json({ error: 'API key unavailable.' }, { status: 409 })
      }
    }
    const { hashGatewayToken, mintGatewayToken } = await import('@/lib/model-gateway/token')
    const { token } = await mintGatewayToken(pool, { runId, ownerId: caller.userId, workspaceId: run.workspaceId ?? null, harness,
      model: frozenKey?.model ?? frozenCredits!.model, source: frozenKey ? { kind: 'api_key', keyId: frozenKey.keyId } : { kind: 'credits' } })
    const parsed = runModelCredentialSchema.safeParse({ kind: 'provider', protocol: harness === 'claude_code' ? 'anthropic' : 'openai', baseUrl: gatewayUrl.toString(), key: token })
    if (!parsed.success) return refuse()
    modelCredential = parsed.data
    if (!frozenKey) creditsTokenHash = hashGatewayToken(token)
    return null
  }
  let computer: Awaited<ReturnType<typeof claimCloudRun>> = null
  let publication: Awaited<ReturnType<typeof import('@/lib/run-publications')['prepareRunPublication']>> | null = null
  let localComputer: Awaited<ReturnType<typeof localComputerAuthority>> = null
  let taskEnv: Record<string, string> = {}
  let taskSecretNames: string[] = []
  const taskWorkspaceId = run.workspaceId
  const taskRepository = remoteRepositoryRef(repo.remoteUrl)
  if (projectEnvironment && (!taskWorkspaceId || taskWorkspaceId !== run.workspaceId
    || run.agentDefinition?.projectExecution?.workspaceId !== taskWorkspaceId)) return RouteResponse.json({ error: 'Environment workspace unavailable.', code: 'projectEnvironmentUnavailable' }, { status: 409 })
  const cloudDesktop = device.kind === 'cloud' && device.harnesses.some(info => info.harness === harness && info.computerBroker)
  if (device.kind === 'cloud' && (!cloudComputerTasksEnabled() || !caller.scopeWorkspaceId || caller.scopeDeviceId !== deviceId
    || !(subscription ? subscription.workspaceId === caller.scopeWorkspaceId : frozenKey || frozenCredits) || !cloudDesktop && !repo.remoteUrl && !isolated
    || taskWorkspaceId && taskWorkspaceId !== caller.scopeWorkspaceId)) return RouteResponse.json({ error: 'Cloud computer worker unavailable.' }, { status: 409 })
  let taskInjection: TaskSecretInjection
  const threadScopeRunId = (await readRunChain(pool, run.userId, run.id))?.rootRunId ?? run.id
  try {
    const env = runtimeEnv()
    taskInjection = projectEnvironment
      ? await environmentSecretInjection(taskWorkspaceId!, taskRepository, projectEnvironment, env, run.userId, threadScopeRunId)
      : await taskSecretInjection(taskWorkspaceId, taskRepository, env, undefined, run.userId, threadScopeRunId)
    taskEnv = taskInjection.env
    taskSecretNames = taskInjection.secretNames
  } catch { return RouteResponse.json({ code: 'task_secret_unavailable', detail: 'configuration' }, { status: 409 }) }
  if ((taskInjection.protectedSecrets.length || taskInjection.unavailable.length)
    && request.headers.get(TASK_SECRETS_HEADER) !== TASK_SECRETS_VERSION) {
    await failRunForDaemonUpgrade(runId, deviceId, caller.userId)
    return RouteResponse.json({ error: 'Upgrade the Mikka daemon before using protected task Secrets.', code: 'daemonUpgradeRequired', daemonVersions: await daemonVersions() }, { status: 409 })
  }
  let servers: TaskMcpServer[] = []
  let mcpAuthority: McpAuthority | undefined
  if (run.agentDefinition?.customMcp && ['claude_code','codex','cursor'].includes(harness)) {
    try {
      const assignment = await (await import('@/lib/plugins/runtime')).personalPlugins.nativeMcpAssignment(caller.userId, run.agentDefinition.customMcp, run.agentDefinition.projectExecution?.environment?.id ?? null)
      servers = assignment.servers
      mcpAuthority = assignment.authority
    }
    catch (error) {
      logCodedError(new CodedError('mcpUnavailable',{cause:error}),{runId:run.id})
      const now = new Date()
      const [failed] = await db.update(agentRuns).set({status:'failed',stopReason:'error',error:'mcpUnavailable',failureDetails:serverRunFailure(runId,now,new CodedError('run_mcp_unavailable')),finishedAt:now,updatedAt:now})
        .where(and(eq(agentRuns.id,run.id),eq(agentRuns.userId,caller.userId),eq(agentRuns.deviceId,deviceId),eq(agentRuns.status,'queued'),isNull(agentRuns.stopRequestedAt)))
        .returning({ id: agentRuns.id })
      if (failed) {
        await Promise.all([runListChanged(db,run.id),runChanged(db,run.id)])
        await afterRunEnded(caller.userId,run.id)
      }
      return RouteResponse.json({error:'MCP configuration unavailable.',code:'mcpUnavailable'},{status:409})
    }
    const compatible = taskMcpForDaemon(servers, mcpToolFilters)
    if (compatible.length !== servers.length) {
      await failRunForDaemonUpgrade(runId, deviceId, caller.userId)
      return RouteResponse.json({ error: 'Upgrade the Mikka daemon before using MCP tool filters.', code: 'daemonUpgradeRequired', protocolVersion: DAEMON_PROTOCOL_VERSION, minVersion: MIN_DAEMON_VERSION, daemonVersions: await daemonVersions() }, { status: 409 })
    }
    servers = compatible
  }
  if (device.kind === 'cloud') {
    // A task machine (E2B's claude or codex template, decision 2026-11-01-2335) has no desktop: its
    // worker reports no computer broker. It takes repository tasks only; a computer task stays queued.
    const desktop = cloudDesktop
    // A cloud run with a task branch gets its publication like a local run,
    // before the lease, so a refusal leaves it queued.
    if (issueId && run.agentDefinition?.repositoryAdmission && !run.agentDefinition.readOnly) {
      const { prepareRunPublication } = await import('@/lib/run-publications')
      try { publication = await prepareRunPublication(run, repo.remoteUrl!) }
      catch (error) {
        if (!(error instanceof PublicationError)) throw error
        return rejectPublication(error)
      }
    }
    const refused = await openRunKey()
    if (refused) return refused
    // Read-only checks inspect the retained files; they cannot use an
    // interactive desktop. Its policy must not gate their file-only claim.
    const useComputer = !standalone && desktop && run.agentDefinition?.readOnly !== true
    let claimed: Awaited<ReturnType<typeof claimCloudRun>>
    try { claimed = await claimCloudRun(pool, { userId: caller.userId, workspaceId: caller.scopeWorkspaceId! }, runId, deviceId, new Date(leaseExpiresAt), subscription?.id ?? null, beforeClaim, afterClaim, useComputer, creditsTokenHash) }
    catch (error) { if (error instanceof AgentProfileAdmissionError) return rejectProfile(error); throw error }
    if (!claimed) return RouteResponse.json({ error: 'Cloud computer run unavailable.' }, { status: 409 })
    // Without a desktop the run gets none (the daemon refuses a `computer` it cannot serve).
    computer = useComputer ? claimed : null
  } else {
    // A read-only run (an investigation) publishes nothing: no task branch.
    if (issueId && !run.agentDefinition?.readOnly) {
      const { prepareRunPublication } = await import('@/lib/run-publications')
      try { publication = await prepareRunPublication(run, repo.remoteUrl!) }
      catch (error) {
        if (!(error instanceof PublicationError)) throw error
        return rejectPublication(error)
      }
    }
    const refused = await openRunKey()
    if (refused) return refused
    if (subscription) await refreshProfileQuota(pool, { ownerId: caller.userId, workspaceId: subscription.workspaceId, agentId: agent.id,
      model: run.agentDefinition?.model, subscriptionBindingId: subscription.id, selection: run.agentDefinition?.agentProfile })
    let claim: Awaited<ReturnType<typeof claimLocalRun>>
    try { claim = await claimLocalRun(pool, runId, deviceId, new Date(leaseExpiresAt), subscription?.id, beforeClaim, afterClaim) }
    catch (error) { if (error instanceof AgentProfileAdmissionError) return rejectProfile(error); throw error }
    if (claim !== 'claimed') return RouteResponse.json({ error: claim === 'cloud-required' ? 'Cloud computer worker required.' : 'Run is no longer queued for this device.' }, { status: 409 })
  }
  if (!standalone && device.kind !== 'cloud' && device.computerUseEnabled !== false && device.computerUse?.installed) {
    const current = await localComputerAuthority(pool, caller.userId, deviceId, runId)
    if (current && (!caller.scopeWorkspaceId || caller.scopeWorkspaceId === current.workspaceId)) localComputer = current
  }
  timings.next('provenance')
  let skillAssignment
  let benchmarkAssignment
  try {
    skillAssignment = await skillAssignments.recordClaim(caller.userId, deviceId, runId, leaseExpiresAt, supportsSkillArtifacts, supportsTeamSkills)
    benchmarkAssignment = await claimBenchmarkAssignment(caller.userId, deviceId, runId, leaseExpiresAt)
  } catch (error) {
    const failed = await db.update(agentRuns).set({ status: 'failed', stopReason: 'blocked', failureDetails: serverRunFailure(runId, new Date(), new CodedError('run_failed', { cause: error })), error: 'Skill assignment provenance unavailable.', finishedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, caller.userId), eq(agentRuns.status, 'preparing'), eq(agentRuns.leaseExpiresAt, new Date(leaseExpiresAt)))).returning({ id: agentRuns.id })
    if (failed.length) { await runListChanged(db, runId); await runChanged(db, runId) }
    await afterRunEnded(caller.userId, runId)
    if (!(error instanceof ImprovementError)) throw error
    return RouteResponse.json({ error: error.code }, { status: 409 })
  }
  // A task machine receives its credentials once during preparation (#1505).
  // These existing credential lookups overlap the remaining claim setup. The
  // final claim-response transaction still checks the owner/run/device before
  // returning any prompt or credential. Older daemons keep their original
  // response shape until they advertise the capability.
  timings.next('assignment_context')
  const startupAttributes = cloudStartupRunAttributes(runId)
  const githubRepository = /^v2\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repo.repoPath) && harness !== 'mock'
  const githubReadOnly = Boolean(standalone && (standaloneGitHubReadOnly(run) || cliPolicy.policy.readOnly))
  const preparedCredentials = receivesRunCredentials ? Promise.allSettled([
    // Each phase fails with its own code, so a refused claim names which
    // credential failed and keeps the provider's own code as its cause.
    cloudStartupSpan('cloud.worker.claim.native_credentials', startupAttributes, async (): Promise<{
      context: NativeBrokerContext; credential: RunModelCredential
    } | undefined> => {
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
        const context = await runtime.nativeContext(await runtime.nativeRun(caller.userId, deviceId, runId), request.signal)
        const { mintGatewayToken } = await import('@/lib/model-gateway/token')
        const { token } = await mintGatewayToken(pool, { runId, ownerId: caller.userId, workspaceId: run.workspaceId ?? subscription.workspaceId, harness,
          model: context.modelId, source: { kind: 'subscription', deviceId } }, { subscriptionLeaseExpiresAt: leaseExpiresAt })
        const credential = runModelCredentialSchema.parse({ kind: 'provider', protocol, baseUrl: gatewayUrl.toString(), key: token })
        return { context, credential }
      } catch (error) { throw new CodedError('run_credentials_unavailable', { detail: nativeCredentialDetail(error), cause: error }) }
    }),
    cloudStartupSpan('cloud.worker.claim.github_credentials', startupAttributes, async () => {
      if (!githubRepository || !await githubMachineConfigured(caller.userId)) return undefined
      try {
        const issued = await githubMachineCredential(caller.userId, { remoteKey:repo.repoPath, ...(githubReadOnly ? { readOnly:true as const } : {}) })
        return { token: issued.token, expiresAt: issued.expiresAt?.toISOString() ?? null }
      } catch (error) {
        // A public or already available checkout can still proceed without
        // provider authority. Never replace a missing restricted issuer with OAuth.
        if (githubReadOnly && error instanceof GitHubAccessError && error.code === 'githubNotConfigured') return undefined
        throw new CodedError('run_credentials_unavailable', { detail:'github_credentials', cause:error })
      }
    }),
  ] as const) : undefined
  // Tool provisioning is best effort, but it never authorizes the response.
  // A retirement during this await must still suppress the prompt below.
  const mcp = await (factoryToken ? Promise.resolve(factoryToken) : issueRunToken(run))
      .then(async ({ token }) => {
        const tools = personalMailboxEnabled() ? await (await import('@/lib/personal-mailbox-runtime')).personalWorkerMailboxAdvertised(caller.userId, run.id) : []
        // Connected apps, one MCP entry each on the device; best effort, never blocking the run.
        let apps = harness === 'claude_code' || harness === 'codex'
          ? await (await import('@/lib/app-tools-server')).runAppToolkits(caller.userId, run.botId ?? null).catch(() => [])
          : []
        return { url: mcpResourceURL ?? new URL(withBasePath('/api/mcp'), request.url).toString(), token,
          decisionCatalogue: RUN_DECISION_CATALOGUE,
          mailboxCatalogue: { version: 1 as const, transport: 'mikka-stateless-2025-06-18' as const, tools },
          ...(tools.length ? { mailbox: true as const } : {}), ...(apps.length ? { apps } : {}),
          ...(servers.length ? { servers } : {}) }
      })
      .catch((error: unknown) => { if (servers.length) throw new CodedError('mcpUnavailable',{cause:error}); console.error('Could not issue a run token', { name:error instanceof Error ? error.name : typeof error }); return undefined })
  // A retry after a lost lease works on in the lost attempt's worktree and,
  // when the harness can, its session; the daemon falls back to `prompt`.
  // Another machine has no such worktree and starts from the latest
  // checkpoint instead.
  // Historical runs have no frozen definition. Only the same owned Agent
  // proves their harness; an unknown source on another Agent cannot resume.
  const retryHarness = lost?.agentDefinition?.harness
    ?? (lost?.agentDefinition == null && lost?.agentId === run.agentId ? agent.harness : undefined)
  const planControl = frozenControl?.kind === 'plan' ? frozenControl : lostControl?.kind === 'plan' ? lostControl : undefined
  const retry = run.retryOf
    ? {
      // A continuation after a used-up quota (lib/run-quota.ts) is told that, not a lost machine.
      continuesRunId: run.retryOf, followUp: planControl?.task ?? (lost?.stopReason === 'provider_failure' ? providerContinuationNote() : lost?.stopReason === 'quota_exhausted' ? quotaContinuationNote() : retryNote(run.attempt)),
      // A fallback keeps the worktree across harnesses, but native session
      // identifiers belong only to the harness that created them.
      ...(lost?.sessionId && sameWorkspace && retryHarness === harness && canResume(lost.agentDefinition) ? { resumeSessionId: lost.sessionId } : {}),
      ...(resumeFrom && !requireWorktreeContinuation ? { resumeFrom } : {}),
      ...(requireWorktreeContinuation ? { requireWorktreeContinuation: true as const } : {}),
    }
    : {}
  // The next run of a thread after a new dispatch (lib/thread-dispatch.ts) goes on in the thread's last worktree and,
  // on the same device, its session, sent only the new note; elsewhere it starts fresh with the full brief.
  // A historical version keeps its conversation lineage but starts a fresh
  // native session and worktree. Resuming the latest session would leak later
  // turns back into the historical prefix or overwrite its working files.
  const followUp = standalone ? run.prompt : earlier ? run.agentDefinition?.workspaceReview
    ? await (await import('@/lib/coding-workspace/diff/feedback-brief')).reviewBatchFollowUp(pool, run)
    : continuationFollowUp(run.prompt) : null
  const threadContinuation = earlier && run.continuesRunId
    ? {
      continuesRunId: standalone ? earlier.id : run.continuesRunId,
      ...(followUp ? { followUp } : {}),
      ...(run.agentDefinition?.followUpControl ? { followUpControl: run.agentDefinition.followUpControl } : {}),
      ...(resumeSessionId ? { resumeSessionId } : {}),
    }
    : {}
  const settings = repo.remoteUrl ? await readRepositorySettings(caller.userId, repo.remoteUrl) : null
  const verifyCommand = settings ? settings.verifyCommand : device.kind === 'cloud' ? repo.verifyCommand : null
  // Whether the daemon itself pushes the verified task branch: a run with a
  // task branch does. The agent's own push is never withheld; it works with the
  // owner's own GitHub credential (decision 2026-11-02-1600). `ask` is never forwarded.
  const push = publication && !cliPolicy.policy.readOnly && publication.policy.permissions.git_push === 'allow' ? 'allow' as const : 'deny' as const
  const resolvedPolicy = { ...cliPolicy.policy, permissions: { ...cliPolicy.policy.permissions, git_push: push } }
  // A read-only run cannot change its worktree.
  const executionPolicy = run.agentDefinition?.readOnly ? readOnlyRunPolicy(resolvedPolicy) : resolvedPolicy
  // A computer grant is used at once: nobody is asked (ADR 2026-11-27-1720).
  // The device's own computer-use setting can still block it.
  const claimedComputer = computer?.permission ?? localComputer?.permission
  const computerPermission = device.computerUseEnabled === false ? 'deny' as const : claimedComputer
  // Computer authority comes from its persisted claim; retain every trusted
  // CLI restriction and its revision when attaching that independent grant.
  const policy = computerPermission
    ? { ...executionPolicy, permissions: { ...executionPolicy.permissions, computer_use: executionPolicy.readOnly ? 'deny' as const : computerPermission } }
    : executionPolicy
  let assignmentPolicy: typeof policy
  try {
    // Publication/computer grants are composed above. They cannot restore a
    // capability the original provider execution explicitly withheld.
    assignmentPolicy = constrainedAssignmentPolicy(intersectRunPolicy(policy, run.agentDefinition?.policyCeiling), benchmarkAssignment?.policy ?? factoryClaim.policy)
  }
  catch {
    const { persistRunCompletion } = await import('@/lib/run-publications')
    await persistRunCompletion(caller.userId, runId, { stopReason: 'error', report: { summary: 'Frozen execution policy no longer fits the current owner policy.', filesChanged: [], verify: { status: 'not_run' }, openQuestions: [], nextStep: null } }, caller.scopeDeviceId)
    return RouteResponse.json({ error: 'Frozen execution policy is no longer permitted.' }, { status: 409 })
  }
  const failPreparingClaim = async (failure: CodedError, message: string, diagnostic = failure,
    terminal: { stopReason: 'blocked' | 'error'; error: string } = { stopReason: 'blocked', error: message }) => {
    const now = new Date()
    const failed = await db.update(agentRuns).set({ status: 'failed', ...terminal, failureDetails: serverRunFailure(runId, now, diagnostic), finishedAt: now, updatedAt: now })
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, caller.userId), eq(agentRuns.deviceId, deviceId), eq(agentRuns.status, 'preparing'), eq(agentRuns.leaseExpiresAt, new Date(leaseExpiresAt)), isNull(agentRuns.stopRequestedAt))).returning({ id: agentRuns.id })
    if (failed.length) { await runListChanged(db, runId); await runChanged(db, runId); await afterRunEnded(caller.userId, runId) }
    return RouteResponse.json({ error: message, code: failure.code, ...(failure.detail ? { detail: failure.detail } : {}) }, { status: 409, headers: { 'cache-control': 'private, no-store' } })
  }
  let subscriptionContext: NativeBrokerContext | undefined
  let githubCredential: { token: string; expiresAt: string | null } | undefined
  timings.next('credentials_wait')
  if (preparedCredentials) {
    const [native, github] = await preparedCredentials
    const failures = [native, github].filter(result => result.status === 'rejected')
    if (failures.length) {
      const reason = (failures[0] as PromiseRejectedResult).reason
      const failure = reason instanceof CodedError && reason.code === 'run_credentials_unavailable' ? reason
        : new CodedError('run_credentials_unavailable', { detail: 'native_credentials', cause: reason })
      // A credential failure must not strand an already claimed run. Complete
      // only this claim's still-preparing lease, never a concurrent stop/retry.
      console.warn(JSON.stringify({ msg: 'run_claim_credentials_failed', runId,
        failures: failures.map(result => causeFields((result as PromiseRejectedResult).reason)) }))
      return failPreparingClaim(failure, 'Run credentials unavailable.')
    }
    if (native.status === 'fulfilled' && native.value) {
      subscriptionContext = native.value.context
      modelCredential = native.value.credential
    }
    if (github.status === 'fulfilled') githubCredential = github.value
  }
  const githubConnected = !(standalone && assignmentPolicy.readOnly && !githubReadOnly) &&
    (receivesRunCredentials ? Boolean(githubCredential) : !githubReadOnly && githubRepository && await githubMachineConfigured(caller.userId))
  timings.next('response_fence')
  // Why the final authorization refused this claim's run: 'requeue' when a fresh claim can still go
  // ahead (secrets, repository or environment changed during preparation, scheduling paused);
  // 'revoked' when access itself changed.
  let refusal: 'requeue' | 'revoked' | undefined
  const refuse = (kind: 'requeue' | 'revoked') => { refusal = kind; return false }
  const response = await authorizedClaimResponse(caller.userId, run, leaseExpiresAt, current => {
    const taskSecrets = issueTaskSecretAccess({ injection: taskInjection,
      endpoint: new URL(withBasePath(`/v1/task-secrets/${runId}`), request.url).toString(), leaseExpiresAt,
      binding: { ownerId: current.userId, workspaceId: taskWorkspaceId, repository: taskRepository,
        runId: current.id, deviceId, deviceTokenId: caller.tokenId, attempt: current.attempt } })
    const assignedEnv = cloudStartupDiagnosticEnv(taskEnv, { deviceKind: device.kind, run: current,
      repository: remoteRepositoryRef(repo.remoteUrl), harness, subscriptionBindingId: subscription?.id })
    // Reuse the same owner/remote settings already read for this assignment.
    // No discovery, authorization or provider work is added inside the fence.
    const initialRepository = device.kind === 'cloud' && repo.remoteUrl &&
      !current.retryOf && !current.continuesRunId && !current.sessionId &&
      request.headers.get(INITIAL_REPOSITORY_HEADER) === '1'
      ? deviceRepoSchema.safeParse({ repoId: repo.id, path: repo.repoPath,
        name: repo.repoPath.split('/').filter(Boolean).pop() ?? repo.repoPath, remoteUrl: repo.remoteUrl,
        ...(settings?.setup ? { setup: runnableSetup(settings.setup) } : {}),
        ...(settings?.networkAllow ? { networkAllow: settings.networkAllow } : {}) }).data : undefined
    const subscribesToPr = Boolean(!goal && mcp && current.botId && eveEventSubscriptionsEnabled() &&
      request.headers.get(NATIVE_PR_SUBSCRIPTIONS_HEADER) === '1' && ['claude_code', 'codex'].includes(harness))
    return RouteResponse.json({
    ...(publication?.pushBranch ? { pushBranch: publication.pushBranch } : {}),
    acceptsModelObservations: true,
    ...(initialRepository ? { repo: initialRepository } : {}),
    // Profile Skills: the frozen pinned bodies for the owner's daemon and the
    // repository names it pins from its own checkout. Only the daemon sees the
    // text; the brief carries metadata only.
    ...profileSkillRunAssignment(current.agentDefinition?.agentProfile?.skills ?? []),
    runId, issueId: run.issueId, deviceId, repoId: repo.id,
    ...(standalone ? { threadId: current.threadId } : {}),
    ...(standalone && request.headers.get(STANDALONE_PRELAUNCH_HEADER) === '1' &&
      !current.sessionId && !current.worktreePath && !current.questionContinuation && !goal?.success
      ? { acceptsPrelaunchCancellation: true } : {}),
    ...(run.agentDefinition?.traceContext ? { traceContext: { ...run.agentDefinition.traceContext, runId } } : {}),
    ...(repo.remoteUrl ? { remoteUrl: repo.remoteUrl, expectedRepoRemote: repo.remoteUrl } : {}),
    ...(run.baseBranch ? { baseBranch: run.baseBranch } : {}), harness, prompt: current.prompt,
    kind: current.kind, leaseExpiresAt, policyRevision: cliPolicy.revision,
    ...(runTestFixture(harness) ? { fixture: runTestFixture(harness) } : {}),
    ...(verifyCommand ? { verifyCommand } : {}),
    ...(cliPolicy.gitIdentity ? { gitIdentity: cliPolicy.gitIdentity } : {}),
    ...(mcp ? { mcp } : {}),
    // Read-only Work Threads carry only a verified repository checkout
    // credential. The same authority applies on natural-expiry refresh.
    ...((mcp || githubCredential) && githubConnected && githubRepository
      ? { github: { endpoint: (mcp?.url ?? new URL(withBasePath('/api/mcp'), request.url).toString()).replace(/\/api\/mcp\/?$/, '/api/runs/github-token'), repository: repo.repoPath.slice('v2/github.com/'.length),
        ...githubCredential,
        // Released daemons only accept mikka/* in this optional field. They
        // still push a configured branch through the unchanged pushBranch
        // assignment and native publishRun, followed by server PR publication.
        ...(publication?.pushBranch && (!publication.defaultDraft || subscribesToPr) && ['implement', 'fix'].includes(current.kind) && !assignmentPolicy.readOnly &&
          (request.headers.get(CUSTOM_TASK_BRANCH_HEADER) === '1' || /^mikka\/[a-z0-9-]+-[1-9][0-9]*$/.test(publication.pushBranch))
          ? { branch: publication.pushBranch, ...(subscribesToPr ? { subscribePr: true, draft: publication.defaultDraft } : {}) } : {}) } } : {}),
    ...(run.agentDefinition?.model ? {model:run.agentDefinition.model} : {}),
    ...(!run.agentDefinition?.modelDispatch?.pro && (run.agentDefinition?.modelDispatch?.effort ?? run.agentDefinition?.agentProfile?.effort ?? run.agentDefinition?.modelDispatch?.routing?.effort)
      ? { effort: run.agentDefinition?.modelDispatch?.effort ?? run.agentDefinition?.agentProfile?.effort ?? run.agentDefinition?.modelDispatch?.routing?.effort } : {}),
    ...(run.agentDefinition?.modelDispatch?.serviceTier ? { serviceTier: run.agentDefinition.modelDispatch.serviceTier } : {}),
    ...(modelCredential ? { modelCredential } : {}),
    ...(subscription ? { ...(run.agentDefinition?.cliModelSelection ? {} : {model:subscription.modelId}), subscriptionBinding: { bindingId: subscription.id, ownerId: subscription.ownerId, workspaceId: subscription.workspaceId, consumerId: subscription.consumerId, route: subscription.route } } : {}),
    ...(subscriptionContext ? { subscriptionContext, model: subscriptionContext.modelId } : {}),
    ...(computer && assignmentPolicy.permissions.computer_use !== 'deny' ? { computer: { botId: computer.botId, ownerId: computer.ownerId, display: computer.display, policyVersion: computer.policyVersion } } : {}),
    ...(localComputer ? { localComputer } : {}),
    ...(portableTaskWorkspace ? { portableTaskWorkspace } : {}),
    ...(projectEnvironment ? { projectEnvironment: { id: projectEnvironment.id, revision: projectEnvironment.revision, ...(fromEnvironmentSnapshot ? { fromSnapshot: true } : {}), ...(startup.length ? { startupRepositories: startup } : {}), ...(projectEnvironment.setup ? { setup: runnableSetup(projectEnvironment.setup) } : {}) } } : {}),
    ...(Object.keys(assignedEnv).length ? { taskEnv: assignedEnv } : {}),
    ...(taskSecretNames.length ? { taskSecretNames } : {}),
    ...(taskSecrets ? { taskSecrets } : {}),
    ...(freshEnvironmentCheckout ? { freshEnvironmentCheckout: true as const } : {}),
    ...threadContinuation,
    ...retry,
    ...(goal?.success ? { codexGoal: goal.data } : {}),
    ...(claudeGoal ? { followUpControl: frozenControl } : planControl ? { followUpControl: planControl } : {}),
    ...(issueId ? withFactoryQuestionDeliveryContext(factoryClaim, {
      issueId, kind: current.kind, readOnly: assignmentPolicy.readOnly,
      gitPush: assignmentPolicy.permissions.git_push,
      repository: githubConnected && githubRepository ? repo.repoPath.slice('v2/github.com/'.length) : undefined,
      branch: publication?.pushBranch, baseBranch: run.baseBranch ?? undefined,
    }) : factoryClaim.factoryCheck ? { factoryCheck: factoryClaim.factoryCheck } : {}),
    ...skillAssignment,
    ...benchmarkAssignment,
    policy: assignmentPolicy,
    ...(distribution ? {policySnapshotRequired:distribution.required,policySnapshot:issuePolicySnapshot(distribution,assignmentPolicy)} : {}),
    }, { headers: { 'cache-control': 'private, no-store' } })
  }, async (current, tx) => {
    refusal = undefined
    const currentGoal = current.agentDefinition?.codexGoal
    if (goal?.success ? !currentGoal || currentGoal.id !== goal.data.id || currentGoal.runId !== runId
      || currentGoal.objective !== goal.data.objective || currentGoal.tokenBudget !== goal.data.tokenBudget
      || currentGoal.priorUsage?.tokensUsed !== goal.data.priorUsage?.tokensUsed
      || currentGoal.priorUsage?.timeUsedSeconds !== goal.data.priorUsage?.timeUsedSeconds
      || current.agentDefinition?.harness !== 'codex' || current.agentDefinition.followUpControl || current.questionContinuation
      || current.retryOf || current.kind !== run.kind || current.continuesRunId !== run.continuesRunId
      || current.sessionId && current.sessionId !== resumeSessionId
      : currentGoal !== undefined) return refuse('requeue')
    const currentControl = current.agentDefinition?.followUpControl
    const currentClaudeGoal = isClaudeGoalControl(current.agentDefinition?.harness, currentControl)
    if (currentClaudeGoal !== claudeGoal || (claudeGoal && (!currentClaudeGoal || currentControl.name !== frozenControl.name ||
      currentControl.args !== frozenControl.args || current.continuesRunId !== run.continuesRunId ||
      current.retryOf || current.questionContinuation || !matchesClaudeGoalModel(earlier?.agentDefinition, current.agentDefinition) ||
      current.agentDefinition?.pinnedDeviceId !== deviceId || current.agentDefinition?.readOnly || current.kind !== run.kind ||
      current.sessionId && current.sessionId !== resumeSessionId))) return refuse('requeue')
    const currentEnvironment = current.agentDefinition?.projectExecution?.environment
    if (standalone && (current.threadId !== run.threadId || current.continuesRunId !== run.continuesRunId ||
      current.retryOf !== run.retryOf || current.agentDefinition?.projectExecution?.repositoryKey !== (repo.remoteUrl ? repo.repoPath : null)))
      return refuse('revoked')
    if (standalone && standaloneGitHubReadOnly(current) !== standaloneGitHubReadOnly(run)) return refuse('requeue')
    const workspaceId = current.workspaceId
    if (!workspaceId || workspaceId !== taskWorkspaceId || current.deviceTokenId !== caller.tokenId || current.attempt !== run.attempt
      || current.agentDefinition?.executionIdentity?.workspaceId !== run.agentDefinition?.executionIdentity?.workspaceId
      || current.agentDefinition?.executionIdentity !== undefined && current.agentDefinition.executionIdentity?.workspaceId !== workspaceId
      || caller.scopeWorkspaceId && caller.scopeWorkspaceId !== workspaceId) return refuse('revoked')
    if (Boolean(currentEnvironment) !== Boolean(projectEnvironment) || currentEnvironment &&
      (currentEnvironment.id !== projectEnvironment?.id || currentEnvironment.revision !== projectEnvironment?.revision
        || current.agentDefinition?.projectExecution?.workspaceId !== workspaceId)) return refuse('requeue')
    if (mcpAuthority?.servers.length) {
      try {
        const [{ lockNativeMcpAuthority }, { withLockedToolSwitches }] = await Promise.all([import('@/lib/plugins/workspace-mcp'), import('@/lib/plugins/native-mcp')])
        const locked = await lockNativeMcpAuthority(captureDatabaseQuery(tx), current.userId, mcpAuthority)
        // A tool switched since the export is delivered as it is now, never stale; the run is not refused.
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
    if (goal?.success && resumeSessionId && !current.sessionId) {
      await tx.update(agentRuns).set({ sessionId: resumeSessionId }).where(eq(agentRuns.id, runId))
    }
    return true
  }, kind => { refusal = kind }).catch((error: unknown) => {
    if (error instanceof McpValidationError || error instanceof ExecutionMcpAuthorityError || error instanceof PluginError && error.code === 'mcpUnavailable') {
      const failure = new CodedError('mcpUnavailable', { cause: error })
      logCodedError(failure, { runId, detail: error instanceof McpValidationError ? error.stage : undefined })
      return failPreparingClaim(failure, 'MCP configuration unavailable.', new CodedError('run_mcp_unavailable'),
        error instanceof McpValidationError ? { stopReason: 'error', error: 'mcpUnavailable' } : undefined)
    }
    throw error
  })
  if (response) return response
  // The final fence refused this claim after it leased the run. The claim lookup only takes queued
  // runs and an open device session keeps extending the lease, so never leave it `preparing`.
  if (refusal === 'requeue' && device.kind !== 'cloud' && !Object.keys(factoryClaim).length) {
    const { requeueLocalClaim, CLAIM_REQUEUE_LIMIT } = await import('@/lib/computer/claim')
    const requeued = await requeueLocalClaim(pool, { runId, userId: caller.userId, deviceId, leaseExpiresAt })
    if (requeued === 'requeued') {
      await revokeRunTokens(runId)
      notifyDeviceWork(deviceId)
      return RouteResponse.json({ error: 'Run changed before claim response.', code: 'runRequeued' }, { status: 409, headers: { 'cache-control': 'private, no-store' } })
    }
    if (requeued === 'limit') return failPreparingClaim(new CodedError('run_failed', { detail: 'claim_requeue_limit' }),
      `The run kept changing while it was being claimed and stopped after ${CLAIM_REQUEUE_LIMIT} tries.`)
    if (requeued === 'receipted') return failPreparingClaim(new CodedError('run_failed', { detail: 'claim_receipt_bound' }),
      'The run changed while it was being claimed, and its skill assignment is bound to that claim.')
  }
  if (refusal) return failPreparingClaim(new CodedError('run_access_denied'), 'Run access changed before claim response.')
  return RouteResponse.json({ error: 'Run access changed before claim response.' }, { status: 409 })
  }
  if (!run.workspaceId) {
    return RouteResponse.json({ error: 'Run ownership unavailable.' }, { status: 409, headers: { 'cache-control': 'private, no-store' } })
  }
  try {
    return await withRunProjectExecution({ userId: caller.userId, botId: run.botId, workspaceId: run.workspaceId, issueId: run.issueId,
      repositoryKey: repo.remoteUrl ? repo.repoPath : null, baseBranch: run.baseBranch, runtime: device.kind === 'cloud' ? 'cloud' : 'local',
      harness: run.agentDefinition?.harness ?? agent.harness }, run.agentDefinition?.projectExecution, claimAuthorizedProject)
  } catch (error) {
    if (!(error instanceof ActionFailureError)) throw error
    if (error.code === 'workspaceAccessDenied') {
      // Resource admission runs before the existing task read. Preserve that
      // read's public denial while issuing no lease, token or completion.
      const unavailable = new PublicationError('issue_unavailable')
      return RouteResponse.json({ error: unavailable.message, code: unavailable.code }, { status: 409, headers: { 'cache-control': 'private, no-store' } })
    }
    return RouteResponse.json({ error: error.code, code: error.code }, { status: 409, headers: { 'cache-control': 'private, no-store' } })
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
