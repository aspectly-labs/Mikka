import { eveEventSubscriptionsEnabled } from '@/lib/eve/subscription-release'
import { deploymentSwitch } from '@/lib/deployment-switches'
import { isDeepStrictEqual } from 'node:util'
import { CodedError, causeFields, logCodedError } from '@mikka/protocol/coded-error'
import { withDeviceRoute } from '@/lib/device-route'
import { RouteResponse } from '@/lib/server-runtime/server'
import { eq } from 'drizzle-orm'
import { readOnlyRunPolicy } from '@mikka/protocol/agent-policy'
import { readRepositorySettings } from '@/lib/device-repositories'
import { runTestFixture } from '@/lib/run-test-fixture'
import {
  STANDALONE_PRELAUNCH_HEADER, ENVIRONMENT_SNAPSHOT_HEADER, PORTABLE_TASK_WORKSPACE_HEADER,
  portableTaskWorkspaceReceiptSchema, INITIAL_REPOSITORY_HEADER, CUSTOM_TASK_BRANCH_HEADER,
  NATIVE_PR_SUBSCRIPTIONS_HEADER, RUN_INPUT_CONTEXT_HEADER, runInputBlockLimit, deviceRepoSchema, runnableSetup, runModelCredentialSchema,
} from '@mikka/protocol/device'
import { safeErrorSummary } from '@/lib/primitives/cleanup'
import { isClaudeGoalControl } from '@mikka/protocol/slash-commands'
import { matchesClaudeGoalModel } from '@/lib/thread-goal-device'
import { issuePolicySnapshot } from '@/lib/agent-tool-approval/policy-distribution'
import { pool, withDatabaseClient } from '@/lib/db'
import { captureDatabaseQuery } from '@/lib/db/commit-effects'
import { McpValidationError, PluginError } from '@/lib/plugins/contracts'
import { agentRuns, deviceRepos } from '@/lib/db/schema'
import { withBasePath } from '@/lib/base-path'
import { mcpResourceURL } from '@/lib/mcp/resource'
import { issueRunToken, revokeRunTokens } from '@/lib/mcp/worker'
import { notifyDeviceWork } from '@/lib/device-gateway-notify'
import { ownerReferences, readFactoryInput } from '@/lib/factory/worker-input'
import { recoveryNote } from '@/lib/run-retry'
import { constrainedAssignmentPolicy, intersectRunPolicy } from '@/lib/run-assignment-policy'
import { localComputerAuthority } from '@/lib/computer/local-authority'
import { profileSkillRunAssignment } from '@/lib/factory/agent-profile-skills'
import { claimBenchmarkAssignment, skillAssignments } from '@/lib/self-improvement/server'
import { ImprovementError } from '@/lib/self-improvement/contract'
import { claimCloudRun, claimLocalRun } from '@/lib/computer/claim'
import { AgentProfileAdmissionError, refreshProfileQuota } from '@/lib/factory/profile-admission'
import { hasClaimExecutionAccount } from '@/lib/factory/profile-native-session'
import { nativeRunBinding } from '@/lib/computer/native-run-binding'
import { FactoryError } from '@/lib/factory/contract'
import { subscriptionRuntime } from '@/lib/subscription-runtime'
import { leaseDevice } from '@/lib/subscription-native-device'
import { githubMachineConfigured, githubMachineCredential } from '@/lib/github/machine-credential'
import { authorizedClaimResponse } from '@/lib/run-claim-response'
import { personalMailboxEnabled } from '@/lib/personal-mailbox-config'
import { remoteRepositoryRef, taskSecretSnapshot, environmentSecretSnapshot } from '@/lib/secrets/runtime'
import { issueTaskSecretAccess } from '@/lib/secrets/task-access'
import { executionMembersActive, ExecutionMcpAuthorityError } from '@/lib/execution-identity'
import { cloudStartupPhases, cloudStartupRunAttributes, cloudStartupSpan } from '@/lib/computer/startup-tracing'
import { cloudStartupDiagnosticEnv } from '@/lib/computer/startup-diagnostics'
import { deviceSessionHeld } from '@/lib/device-session'
import {
  withAdmittedClaim, completeRejectedClaim, conflict, failClaim, PRIVATE_NO_STORE, type AdmittedClaim,
} from '@/lib/computer/claim-admission'

type LeasedClaim = Exclude<Awaited<ReturnType<typeof acquireRunLease>>, Response>
type PreparedClaim = Exclude<Awaited<ReturnType<typeof prepareAssignment>>, Response>

async function failPreparingClaim(ctx: LeasedClaim, failure: CodedError, message: string, diagnostic = failure,
  terminal: { stopReason: 'blocked' | 'error'; error: string } = { stopReason: 'blocked', error: message }) {
  await failClaim(ctx, { ...terminal, diagnostic, leaseExpiresAt: ctx.leaseExpiresAt })
  return RouteResponse.json({ error: message, code: failure.code, ...(failure.detail ? { detail: failure.detail } : {}) }, { status: 409, headers: PRIVATE_NO_STORE })
}

async function acquireRunLease(ctx: AdmittedClaim) {
  const { request, caller, device, deviceId, runId, run, agent, harness, standalone, policy, projectEnvironment,
    cloudDesktop, leaseExpiresAt, portableTask, canCapturePortableTask, creditsTokenHash } = ctx
  const inputDigest = run.agentDefinition?.inputDigest
  // A standalone turn without a brief already stores its literal message.
  // Every issue-bound attempt must claim its frozen Factory input.
  if (!standalone && !inputDigest) return conflict('Task input is unavailable.', 'runInvalid')
  if ((inputDigest || run.retryOf) && request.headers.get(RUN_INPUT_CONTEXT_HEADER) !== '1')
    return conflict('Update the worker to receive structured task input.')
  let nativeInput: Awaited<ReturnType<typeof readFactoryInput>>
  let factoryClaim: Record<string, unknown> = {}, factoryToken: Awaited<ReturnType<typeof issueRunToken>> | undefined
  let portableTaskWorkspace: ReturnType<typeof portableTaskWorkspaceReceiptSchema.parse> | undefined, fromEnvironmentSnapshot = false, checkoutReady = false
  const beforeClaim = async (tx: import('pg').PoolClient, blueprint: AdmittedClaim['blueprint']) => {
    if (!isDeepStrictEqual(blueprint, ctx.blueprint)) return false
    if (!await deviceSessionHeld(tx, deviceId)) return false
    if (policy.subscription && !await nativeRunBinding(tx, caller.userId, agent.id, harness, policy.subscription.workspaceId, policy.subscription.id)) return false
    if (run.issueId) {
      if (!deploymentSwitch('factoryRouting') || !deploymentSwitch('factoryLifecycle')) return false
      const { guardFactoryClaim } = await import('@/lib/factory/runtime')
      try { factoryClaim = await guardFactoryClaim(tx, caller.userId, deviceId, runId) }
      catch (error) { if (error instanceof FactoryError) return false; throw error }
    }
    if (inputDigest) {
      if (!blueprint) return false
      try { nativeInput = await readFactoryInput(tx, blueprint.taskId, inputDigest) }
      catch (error) { if (error instanceof FactoryError) return false; throw error }
      if (!nativeInput || (run.retryOf && nativeInput.inputContext.length >= runInputBlockLimit)) return false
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
    return { definition: ctx.definition }
  }
  const afterClaim = async (tx: import('pg').PoolClient) => {
    await tx.query('UPDATE agent_runs SET "deviceTokenId"=$2,"machineAuthority"=$4 WHERE id=$1 AND "userId"=$3', [runId, caller.tokenId, caller.userId, policy.receivesRunCredentials])
    if (canCapturePortableTask) {
      await tx.query(`UPDATE thread_machines SET lifecycle=(lifecycle-'portableWorkspaceCaptureId'-'portableWorkspaceCaptureUntil')||'{"portableWorkspaceCapture":"writing"}'::jsonb
        WHERE "runId"=$1 AND "deviceId"=$2 AND "ownerId"=$3 AND "workspaceId"=$4 AND "snapshotId"<>'cloudflare-task-v1' AND state<>'ended'`, [runId, deviceId, caller.userId, run.workspaceId])
    }
    if (device.kind === 'cloud' && projectEnvironment && request.headers.get(ENVIRONMENT_SNAPSHOT_HEADER) === '1')
      fromEnvironmentSnapshot = Boolean((await tx.query(`SELECT 1 FROM thread_machines WHERE "runId"=$1 AND "deviceId"=$2 AND "ownerId"=$3 AND "workspaceId"=$4 AND "environmentSnapshotId" IS NOT NULL`, [runId, deviceId, caller.userId, run.workspaceId])).rowCount)
    else if (device.kind === 'local' && projectEnvironment?.threadScoped && run.threadId)
      checkoutReady = await (await import('@/lib/threads/thread-checkout')).isThreadCheckoutReady(tx, { threadId: run.threadId, deviceId, ownerId: caller.userId, requiredKeys: new Set([...ctx.startup.map(item => item.key), ...(ctx.repo.remoteUrl ? [ctx.repo.repoPath] : [])]) })
    if (factoryClaim.preserveQuestionWorktree === true) factoryToken = await withDatabaseClient(tx, () => issueRunToken(run))
  }
  let computer: Awaited<ReturnType<typeof claimCloudRun>> = null
  try {
    if (device.kind === 'cloud') {
      const useComputer = !standalone && cloudDesktop && run.agentDefinition?.readOnly !== true
      const claimed = await claimCloudRun(pool, { userId: caller.userId, workspaceId: ctx.taskWorkspaceId }, runId, deviceId, new Date(leaseExpiresAt), policy.subscription?.id ?? null, beforeClaim, afterClaim, useComputer, creditsTokenHash)
      if (!claimed) return conflict('Cloud computer run unavailable.')
      computer = useComputer ? claimed : null
    } else {
      if (policy.subscription) await refreshProfileQuota(pool, { ownerId: caller.userId, workspaceId: policy.subscription.workspaceId, agentId: agent.id,
        model: run.agentDefinition?.model, subscriptionBindingId: policy.subscription.id, selection: run.agentDefinition?.agentProfile })
      const claim = await claimLocalRun(pool, runId, deviceId, new Date(leaseExpiresAt), policy.subscription?.id, beforeClaim, afterClaim)
      if (claim !== 'claimed') return conflict(claim === 'cloud-required' ? 'Cloud computer worker required.' : 'Run is no longer queued for this device.')
    }
  } catch (error) {
    if (!(error instanceof AgentProfileAdmissionError)) throw error
    logCodedError(error, { runId })
    const summary = 'The selected Agent Profile changed or is no longer available. Select an available Profile for a new run.'
    await failClaim(ctx, { stopReason: 'blocked', error: summary, diagnostic: new CodedError('run_failed', { cause: error }), report: true })
    return conflict(summary, 'agentProfileUnavailable')
  }
  let localComputer: Awaited<ReturnType<typeof localComputerAuthority>> = null
  if (!standalone && device.kind !== 'cloud' && device.computerUseEnabled !== false && device.computerUse?.installed) {
    const current = await localComputerAuthority(pool, caller.userId, deviceId, runId)
    if (current && (!caller.scopeWorkspaceId || caller.scopeWorkspaceId === current.workspaceId)) localComputer = current
  }
  return { ...ctx, computer, localComputer, nativeInput, factoryClaim, factoryToken, portableTaskWorkspace, fromEnvironmentSnapshot, checkoutReady }
}

async function prepareCredentials(ctx: LeasedClaim, githubRepository: boolean) {
  const { request, caller, device, deviceId, run, repo, harness, policy, leaseExpiresAt, initialModelCredential } = ctx
  if (!policy.receivesRunCredentials) return { modelCredential: initialModelCredential, subscriptionContext: undefined, githubCredential: undefined }
  const { subscription } = policy
  const startupAttributes = cloudStartupRunAttributes(run.id)
  const [native, github] = await Promise.allSettled([
    cloudStartupSpan('cloud.worker.claim.native_credentials', startupAttributes, async () => {
      if (!subscription) return undefined
      if (!leaseDevice(device, deviceId, caller.scopeDeviceId) || (harness !== 'claude_code' && harness !== 'codex'))
        throw new CodedError('run_credentials_unavailable', { detail: 'device_unavailable' })
      try {
        const { gatewayLiteLlm } = await import('@/lib/model-gateway/config')
        if (!gatewayLiteLlm() || !policy.gateway) throw new Error('model gateway unavailable')
        const runtime = subscriptionRuntime(true)
        const context = await runtime.nativeContext(await runtime.nativeRun(caller.userId, deviceId, run.id), request.signal)
        const { mintGatewayToken } = await import('@/lib/model-gateway/token')
        const { token } = await mintGatewayToken(pool, { runId: run.id, ownerId: caller.userId, workspaceId: ctx.taskWorkspaceId, harness,
          model: context.modelId, source: { kind: 'subscription', deviceId } }, { subscriptionLeaseExpiresAt: leaseExpiresAt })
        return { context, credential: runModelCredentialSchema.parse({ ...policy.gateway, key: token }) }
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
  if (native.status === 'fulfilled' && github.status === 'fulfilled') {
    return { subscriptionContext: native.value?.context, modelCredential: native.value?.credential ?? initialModelCredential, githubCredential: github.value }
  }
  const failures = [native, github].filter(result => result.status === 'rejected')
  const reason = failures[0].reason
  const failure = reason instanceof CodedError && reason.code === 'run_credentials_unavailable' ? reason
    : new CodedError('run_credentials_unavailable', { detail: 'native_credentials', cause: reason })
  console.warn(JSON.stringify({ msg: 'run_claim_credentials_failed', runId: run.id, failures: failures.map(result => causeFields(result.reason)) }))
  return failure
}

async function provisionRunMcp({ request, caller, run, harness, servers, factoryToken }: LeasedClaim) {
  try {
    const { token } = factoryToken ?? await issueRunToken(run)
    const tools = personalMailboxEnabled() ? await (await import('@/lib/personal-mailbox-runtime')).personalWorkerMailboxAdvertised(caller.userId, run.id) : []
    // Connected apps, one MCP entry each on the device; best effort, never blocking the run.
    const apps = harness === 'claude_code' || harness === 'codex'
      ? await (await import('@/lib/app-tools-server')).runAppToolkits(caller.userId, run.botId ?? null).catch((error: unknown) => {
        console.warn('[devices/claim] Optional app toolkits unavailable', { runId: run.id, ...safeErrorSummary(error) }); return []
      }) : []
    const legacyCatalogue = request.headers.get('x-mikka-worker-mcp-decoupled') === '1' ? undefined : { version: 1 as const, tool: { name: 'record_decision' as const, title: 'Deprecated no-op', description: 'Retired compatibility placeholder; do not call.', inputSchema: { type: 'object' as const, properties: {}, additionalProperties: false }, annotations: { idempotentHint: true as const } } }
    return { url: mcpResourceURL ?? new URL(withBasePath('/api/mcp'), request.url).toString(), token,
      ...(legacyCatalogue ? { decisionCatalogue: legacyCatalogue } : {}),
      mailboxCatalogue: { version: 1 as const, transport: 'mikka-stateless-2025-06-18' as const, tools },
      ...(tools.length ? { mailbox: true as const } : {}), ...(apps.length ? { apps } : {}), ...(servers.length ? { servers } : {}) }
  } catch (error) {
    if (servers.length) throw new CodedError('mcpUnavailable', { cause: error })
    console.error('Could not issue a run token', { name: error instanceof Error ? error.name : typeof error })
    return undefined
  }
}

async function prepareAssignment(ctx: LeasedClaim) {
  const { caller, device, deviceId, run, runId, repo, harness, leaseExpiresAt, policy, factoryClaim,
    computer, localComputer, earlier, recovery, requireWorktreeContinuation, timings } = ctx
  const { cliPolicy } = policy
  timings.next('provenance')
  let skillAssignment, benchmarkAssignment
  try {
    skillAssignment = await skillAssignments.recordClaim(caller.userId, deviceId, runId, leaseExpiresAt, policy.supportsSkillArtifacts, policy.supportsTeamSkills)
    benchmarkAssignment = await claimBenchmarkAssignment(caller.userId, deviceId, runId, leaseExpiresAt)
  } catch (error) {
    await failClaim(ctx, { stopReason: 'blocked', leaseExpiresAt, diagnostic: new CodedError('run_failed', { cause: error }),
      error: 'Skill assignment provenance unavailable.' })
    if (!(error instanceof ImprovementError)) throw error
    return conflict(error.code)
  }
  timings.next('assignment_context')
  const githubRepository = /^v2\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repo.repoPath) && harness !== 'mock'
  const credentials = prepareCredentials(ctx, githubRepository)
  const mcp = await provisionRunMcp(ctx)
  const frozenControl = run.agentDefinition?.followUpControl
  const planControl = frozenControl?.kind === 'plan' ? frozenControl : recovery.lostControl?.kind === 'plan' ? recovery.lostControl : undefined
  // A fresh session needs the full request. A resumed one gets only
  // the current message and its own brief/references.
  const references = ctx.standalone ? await ownerReferences(caller.userId, run.workspaceId, run.prompt) : []
  const fresh = ctx.nativeInput?.inputContext ?? []
  const followUp = ctx.nativeInput?.followUpContext ?? []
  const delta = run.retryOf ? recoveryNote(run.attempt, recovery.lost?.stopReason) : undefined
  const inputContext = delta || references.length
    ? [...fresh, ...references, ...(delta ? [{ kind: 'recovery' as const, text: delta }] : [])]
    : ctx.nativeInput?.inputContext
  const continuation = run.retryOf ? {
    continuesRunId: run.retryOf,
    followUp: planControl?.task ?? delta,
    resumeSessionId: recovery.resumeSessionId,
    resumeFrom: requireWorktreeContinuation ? undefined : recovery.resumeFrom ?? undefined,
    requireWorktreeContinuation: requireWorktreeContinuation || undefined,
  } : earlier && run.continuesRunId ? {
    continuesRunId: ctx.standalone ? earlier.id : run.continuesRunId,
    ...(!ctx.standalone && run.agentDefinition?.workspaceReview
      ? await (await import('@/lib/coding-workspace/diff/feedback-brief')).reviewBatchFollowUp(pool, run)
      : { followUp: (ctx.standalone ? run.prompt : ctx.nativeInput?.followUp) || undefined,
        ...(followUp.length || references.length ? { followUpContext: [...followUp, ...references] } : {}) }),
    resumeSessionId: ctx.resumeSessionId,
  } : {}
  const settings = repo.remoteUrl ? await readRepositorySettings(caller.userId, repo.remoteUrl) : null
  // Independent review reads the pinned snapshot. Repository defaults apply
  // to the producer and must never grant the reviewer a command or branch.
  const publication = factoryClaim.factoryCheck ? undefined : ctx.publication
  const verifyCommand = factoryClaim.factoryCheck ? null : settings ? settings.verifyCommand : device.kind === 'cloud' ? repo.verifyCommand : null
  const permissions = { ...cliPolicy.policy.permissions }
  permissions.git_push = publication && !cliPolicy.policy.readOnly && publication.policy.permissions.git_push === 'allow' ? 'allow' : 'deny'
  const computerPermission = device.computerUseEnabled === false ? 'deny' : computer?.permission ?? localComputer?.permission
  if (computerPermission) permissions.computer_use = cliPolicy.policy.readOnly ? 'deny' : computerPermission
  const resolved = { ...cliPolicy.policy, permissions }
  const livePolicy = run.agentDefinition?.readOnly ? readOnlyRunPolicy(resolved) : resolved
  let assignmentPolicy
  try {
    assignmentPolicy = constrainedAssignmentPolicy(intersectRunPolicy(livePolicy, run.agentDefinition?.policyCeiling), benchmarkAssignment?.policy ?? factoryClaim.policy)
  } catch {
    await completeRejectedClaim(ctx, 'error', 'Frozen execution policy no longer fits the current owner policy.')
    return conflict('Frozen execution policy is no longer permitted.')
  }
  timings.next('credentials_wait')
  const creds = await credentials
  if (creds instanceof CodedError) return failPreparingClaim(ctx, creds, 'Run credentials unavailable.')
  const connected = policy.receivesRunCredentials ? Boolean(creds.githubCredential) : repo.repoPath.startsWith('v2/github.com/') && await githubMachineConfigured(caller.userId)
  const repository = connected && githubRepository ? repo.repoPath.slice('v2/github.com/'.length) : undefined
  const followUpControl = ctx.claudeGoal || earlier && run.continuesRunId ? frozenControl : planControl
  return { ...ctx, ...creds, publication, skillAssignment, benchmarkAssignment, mcp, continuation, followUpControl, inputContext,
    settings, verifyCommand, assignmentPolicy, repository }
}

function buildClaimPayload(current: PreparedClaim['run'], ctx: PreparedClaim) {
  const { request, caller, device, deviceId, run, repo, harness, leaseExpiresAt, assignmentPolicy, taskWorkspaceId, taskRepository,
    taskInjection, settings, verifyCommand, publication, repository, githubCredential, mcp, modelCredential,
    subscriptionContext, computer, localComputer, portableTaskWorkspace, projectEnvironment, fromEnvironmentSnapshot, checkoutReady, startup,
    freshEnvironmentCheckout, continuation, goal, followUpControl, factoryClaim, skillAssignment, benchmarkAssignment } = ctx
  const { cliPolicy, distribution, subscription } = ctx.policy
  const taskSecrets = issueTaskSecretAccess({ injection: taskInjection,
    endpoint: new URL(withBasePath(`/v1/task-secrets/${run.id}`), request.url).toString(), leaseExpiresAt,
    binding: { ownerId: current.userId, workspaceId: taskWorkspaceId, repository: taskRepository, runId: current.id, deviceId, deviceTokenId: caller.tokenId, attempt: current.attempt } })
  const assignedEnv = cloudStartupDiagnosticEnv(taskInjection.env, { deviceKind: device.kind, run: current, repository: taskRepository, harness, subscriptionBindingId: subscription?.id })
  const initialRepository = device.kind === 'cloud' && repo.remoteUrl && !current.retryOf && !current.continuesRunId && !current.sessionId && request.headers.get(INITIAL_REPOSITORY_HEADER) === '1'
    ? deviceRepoSchema.safeParse({ repoId: repo.id, path: repo.repoPath, name: repo.repoPath.split('/').filter(Boolean).pop() ?? repo.repoPath, remoteUrl: repo.remoteUrl,
      ...(settings?.setup ? { setup: runnableSetup(settings.setup) } : {}), ...(settings?.networkAllow ? { networkAllow: settings.networkAllow } : {}) }).data : undefined
  const subscribesToPr = Boolean(!goal && mcp && current.botId && eveEventSubscriptionsEnabled() && request.headers.get(NATIVE_PR_SUBSCRIPTIONS_HEADER) === '1' && ['claude_code', 'codex'].includes(harness))
  const effort = !run.agentDefinition?.modelDispatch?.pro ? (run.agentDefinition?.modelDispatch?.effort ?? run.agentDefinition?.agentProfile?.effort ?? run.agentDefinition?.modelDispatch?.routing?.effort) : undefined
  return RouteResponse.json({
    ...(publication?.pushBranch ? { pushBranch: publication.pushBranch } : {}), acceptsModelObservations: true,
    repo: initialRepository,
    ...profileSkillRunAssignment(current.agentDefinition?.agentProfile?.skills ?? []),
    runId: run.id, issueId: run.issueId, deviceId, repoId: repo.id,
    threadId: current.threadId ?? undefined,
    ...(!run.issueId && request.headers.get(STANDALONE_PRELAUNCH_HEADER) === '1' &&
      !current.sessionId && !current.worktreePath && !current.questionContinuation && !goal
      ? { acceptsPrelaunchCancellation: true } : {}),
    ...(run.agentDefinition?.traceContext ? { traceContext: { ...run.agentDefinition.traceContext, runId: run.id } } : {}),
    ...(repo.remoteUrl ? { remoteUrl: repo.remoteUrl, expectedRepoRemote: repo.remoteUrl } : {}),
    ...(run.baseBranch ? { baseBranch: run.baseBranch } : {}), harness, prompt: ctx.standalone ? current.prompt : ctx.nativeInput!.prompt,
    inputContext: ctx.inputContext,
    kind: current.kind, leaseExpiresAt, policyRevision: cliPolicy.revision,
    fixture: runTestFixture(harness),
    ...(verifyCommand ? { verifyCommand } : {}), ...(cliPolicy.gitIdentity ? { gitIdentity: cliPolicy.gitIdentity } : {}), mcp,
    ...((mcp || githubCredential) && repository
      ? { github: { endpoint: (mcp?.url ?? new URL(withBasePath('/api/mcp'), request.url).toString()).replace(/\/api\/mcp\/?$/, '/api/runs/github-token'), repository, ...githubCredential,
        ...(publication?.pushBranch && (!publication.defaultDraft || subscribesToPr) && ['implement', 'fix'].includes(current.kind) && !assignmentPolicy.readOnly &&
          (request.headers.get(CUSTOM_TASK_BRANCH_HEADER) === '1' || /^mikka\/[a-z0-9-]+-[1-9][0-9]*$/.test(publication.pushBranch))
          ? { branch: publication.pushBranch, ...(subscribesToPr ? { subscribePr: true, draft: publication.defaultDraft } : {}) } : {}) } } : {}),
    ...(run.agentDefinition?.model ? { model: run.agentDefinition.model } : {}), ...(effort ? { effort } : {}),
    serviceTier: run.agentDefinition?.modelDispatch?.serviceTier,
    modelCredential,
    ...(current.agentDefinition?.modelSource === 'local_cli' ? { localCli: true as const } : {}),
    ...(subscription ? { ...(run.agentDefinition?.cliModelSelection ? {} : { model: subscription.modelId }), subscriptionBinding: { bindingId: subscription.id, ownerId: subscription.ownerId, workspaceId: subscription.workspaceId, consumerId: subscription.consumerId, route: subscription.route } } : {}),
    ...(subscriptionContext ? { subscriptionContext, model: subscriptionContext.modelId } : {}),
    ...(computer && assignmentPolicy.permissions.computer_use !== 'deny' ? { computer: { botId: computer.botId, ownerId: computer.ownerId, display: computer.display, policyVersion: computer.policyVersion } } : {}),
    ...(localComputer ? { localComputer } : {}), portableTaskWorkspace,
    ...(projectEnvironment ? { projectEnvironment: { id: projectEnvironment.id, revision: projectEnvironment.revision, ...(projectEnvironment.threadScoped ? { threadScoped: true as const } : {}), ...(checkoutReady ? { checkoutReady: true as const } : {}), ...(fromEnvironmentSnapshot ? { fromSnapshot: true } : {}), ...(startup.length ? { startupRepositories: startup } : {}), ...(projectEnvironment.setup ? { setup: runnableSetup(projectEnvironment.setup) } : {}) } } : {}),
    ...(Object.keys(assignedEnv).length ? { taskEnv: assignedEnv } : {}), ...(taskInjection.secretNames.length ? { taskSecretNames: taskInjection.secretNames } : {}),
    ...(taskSecrets ? { taskSecrets } : {}), ...(freshEnvironmentCheckout ? { freshEnvironmentCheckout: true as const } : {}),
    ...continuation, codexGoal: goal,
    followUpControl,
    ...(run.issueId ? factoryClaim : {}),
    ...skillAssignment, ...benchmarkAssignment, policy: assignmentPolicy, blueprint: ctx.blueprint,
    ...(distribution ? { policySnapshotRequired: distribution.required, policySnapshot: issuePolicySnapshot(distribution, assignmentPolicy) } : {}),
  }, { headers: PRIVATE_NO_STORE })
}

type ClaimFenceTx = Parameters<NonNullable<Parameters<typeof authorizedClaimResponse>[4]>>[1]

async function verifyClaimFence(current: PreparedClaim['run'], tx: ClaimFenceTx, refuse: (kind: 'requeue' | 'revoked') => false, ctx: PreparedClaim) {
  const { caller, deviceId, run, repo, taskWorkspaceId, taskRepository, threadScopeRunId, goal, claudeGoal,
    earlier, resumeSessionId, projectEnvironment, mcpAuthority, mcp, mcpToolFilters, taskInjection } = ctx
  const definition = current.agentDefinition
  if (!hasClaimExecutionAccount(definition, ctx.definition)) return refuse('revoked')
  const currentClaudeGoal = isClaudeGoalControl(definition?.harness, definition?.followUpControl)
  if (!isDeepStrictEqual(definition?.codexGoal, goal) || currentClaudeGoal !== claudeGoal) return refuse('requeue')
  if ((goal || claudeGoal) && (current.retryOf || current.questionContinuation || current.kind !== run.kind
    || current.continuesRunId !== run.continuesRunId || current.sessionId && current.sessionId !== resumeSessionId)) return refuse('requeue')
  if (goal && (definition?.harness !== 'codex' || definition.followUpControl)) return refuse('requeue')
  if (claudeGoal && (!isDeepStrictEqual(definition?.followUpControl, run.agentDefinition?.followUpControl)
    || !matchesClaudeGoalModel(earlier?.agentDefinition, definition) || definition?.pinnedDeviceId !== deviceId || definition.readOnly)) return refuse('requeue')
  if (current.threadId !== run.threadId || current.retryOf !== run.retryOf || definition?.inputDigest !== run.agentDefinition?.inputDigest ||
      !run.issueId && (current.continuesRunId !== run.continuesRunId || definition?.projectExecution?.repositoryKey !== (repo.remoteUrl ? repo.repoPath : null)))
      return refuse('revoked')
  const currentEnvironment = definition?.projectExecution?.environment, workspaceId = current.workspaceId
  if (!workspaceId || workspaceId !== taskWorkspaceId || current.deviceTokenId !== caller.tokenId || current.attempt !== run.attempt
    || definition?.executionIdentity?.workspaceId !== run.agentDefinition?.executionIdentity?.workspaceId
    || definition?.executionIdentity !== undefined && definition.executionIdentity?.workspaceId !== workspaceId
    || caller.scopeWorkspaceId && caller.scopeWorkspaceId !== workspaceId) return refuse('revoked')
  if (Boolean(currentEnvironment) !== Boolean(projectEnvironment) || currentEnvironment && (currentEnvironment.id !== projectEnvironment?.id || currentEnvironment.revision !== projectEnvironment?.revision || definition?.projectExecution?.workspaceId !== workspaceId)) return refuse('requeue')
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
    if (!definition?.executionIdentity && !await executionMembersActive(workspaceId, [current.userId])) return refuse('revoked')
    const [currentRepo] = await tx.select({ remoteUrl: deviceRepos.remoteUrl }).from(deviceRepos).where(eq(deviceRepos.id, repo.id)).limit(1)
    if (!currentRepo || remoteRepositoryRef(currentRepo.remoteUrl) !== taskRepository) return refuse('requeue')
    try {
      const snapshot = currentEnvironment
        ? await environmentSecretSnapshot(workspaceId, taskRepository, currentEnvironment, current.userId, tx, threadScopeRunId)
        : await taskSecretSnapshot(workspaceId, taskRepository, current.userId, tx, undefined, undefined, threadScopeRunId)
      if (snapshot !== taskInjection.snapshot) return refuse('requeue')
    } catch (error) {
      if (error instanceof CodedError && error.code === 'task_secret_unavailable') return refuse('requeue')
      throw error
    }
  }
  if (goal && resumeSessionId && !current.sessionId) await tx.update(agentRuns).set({ sessionId: resumeSessionId }).where(eq(agentRuns.id, run.id))
  return true
}

async function settleRefusedClaim(refusal: 'requeue' | 'revoked' | undefined, ctx: LeasedClaim) {
  const { caller, device, deviceId, runId, leaseExpiresAt, blueprint, run } = ctx
  // Execution metadata is present on every Factory claim. A local execution
  // can requeue with the same assignment, which the next claim checks again.
  if (refusal === 'requeue' && device.kind !== 'cloud' && blueprint.stage === 'execute' && !run.questionContinuation) {
    const { requeueLocalClaim, CLAIM_REQUEUE_LIMIT } = await import('@/lib/computer/claim')
    const requeued = await requeueLocalClaim(pool, { runId, userId: caller.userId, deviceId, leaseExpiresAt })
    if (requeued === 'requeued') {
      await revokeRunTokens(runId); notifyDeviceWork(deviceId)
      return RouteResponse.json({ error: 'Run changed before claim response.', code: 'runRequeued' }, { status: 409, headers: PRIVATE_NO_STORE })
    }
    if (requeued === 'limit') return failPreparingClaim(ctx, new CodedError('run_failed', { detail: 'claim_requeue_limit' }), `The run kept changing while it was being claimed and stopped after ${CLAIM_REQUEUE_LIMIT} tries.`)
    if (requeued === 'receipted') return failPreparingClaim(ctx, new CodedError('run_failed', { detail: 'claim_receipt_bound' }), 'The run changed while it was being claimed, and its skill assignment is bound to that claim.')
  }
  if (refusal) return failPreparingClaim(ctx, new CodedError('run_access_denied'), 'Run access changed before claim response.')
  return RouteResponse.json({ error: 'Run access changed before claim response.' }, { status: 409 })
}

async function claimAdmittedRun(admitted: AdmittedClaim) {
  const leased = await acquireRunLease(admitted)
  if (leased instanceof Response) return leased
  const prepared = await prepareAssignment(leased)
  if (prepared instanceof Response) return prepared
  const { caller, run, runId, leaseExpiresAt, timings } = prepared
  timings.next('response_fence')
  let refusal: 'requeue' | 'revoked' | undefined
  const refuse = (kind: 'requeue' | 'revoked'): false => { refusal = kind; return false }
  const response = await authorizedClaimResponse(caller.userId, run, leaseExpiresAt, current => buildClaimPayload(current, prepared),
    (current, tx, blueprint) => {
      refusal = undefined
      if (!isDeepStrictEqual(blueprint, prepared.blueprint)) return Promise.resolve(refuse('revoked'))
      return verifyClaimFence(current, tx, refuse, prepared)
    }, refuse).catch((error: unknown) => {
    if (error instanceof McpValidationError || error instanceof ExecutionMcpAuthorityError || error instanceof PluginError && error.code === 'mcpUnavailable') {
      const failure = new CodedError('mcpUnavailable', { cause: error })
      logCodedError(failure, { runId, detail: error instanceof McpValidationError ? error.stage : undefined })
      return failPreparingClaim(leased, failure, 'MCP configuration unavailable.', new CodedError('run_mcp_unavailable'),
        error instanceof McpValidationError ? { stopReason: 'error', error: 'mcpUnavailable' } : undefined)
    }
    throw error
  })
  return response ?? settleRefusedClaim(refusal, leased)
}

/** A 409 ends polling for this run. Failed subscription preconditions leave upgrade guidance on the queued run. */
async function handlePOST(request: Request, { params }: { params: Promise<{ deviceId: string; runId: string }> }) {
  const { deviceId, runId } = await params
  const attributes = cloudStartupRunAttributes(runId)
  return cloudStartupSpan('cloud.worker.claim', attributes, async () => {
    const timings = cloudStartupPhases(attributes, 'cloud.worker.claim')
    try { return await withAdmittedClaim(request, deviceId, runId, timings, claimAdmittedRun) }
    finally { timings.end() }
  })
}

export const POST = withDeviceRoute(handlePOST)

/** Why the owner's own subscription gave no credential, as one closed detail. */
function nativeCredentialDetail(error: unknown): 'credential_missing' | 'credential_expired' | 'quota_exhausted' | 'native_credentials' {
  const code = error instanceof CodedError ? error.code : undefined
  if (code === 'binding_required' || code === 'account_unavailable' || code === 'disconnected' || code === 'binding_mismatch' || code === 'stale_binding') return 'credential_missing'
  if (code === 'reconnect_required' || code === 'pending_auth') return 'credential_expired'
  if (code === 'quota_exhausted') return 'quota_exhausted'
  return 'native_credentials'
}
