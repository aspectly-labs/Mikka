import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import test, { mock, type TestContext } from 'node:test'
import { gzipSync } from 'node:zlib'
import { defaultRunPolicy } from '@mikka/protocol/agent-policy'
import { CodedError } from '@mikka/protocol/coded-error'
import { DAEMON_PROTOCOL_VERSION } from '@mikka/protocol/daemon'
import { REPO_ORIGIN_HEADER, PROJECT_ENVIRONMENT_HEADER, INITIAL_REPOSITORY_HEADER, ENVIRONMENT_REPOSITORIES_HEADER, PORTABLE_TASK_WORKSPACE_HEADER, RECOVERY_WORKTREE_HEADER, RUN_INPUT_CONTEXT_HEADER, runInputBlockLimit, RUN_CREDENTIALS_HEADER, MODEL_CREDENTIAL_HEADER, CUSTOM_TASK_BRANCH_HEADER, CODEX_GOAL_HEADER, CODEX_GOAL_RESUME_HEADER, CLAUDE_GOAL_HEADER, deviceClaimSchema, runAssignmentSchema, type RunCheckpoint } from '@mikka/protocol/device'
import { SUBSCRIPTION_GATEWAY_HEADER } from '@mikka/protocol/subscription'
import { normalizeRepository } from '@mikka/protocol/repository'
import { SKILL_ARTIFACT_HEADER } from '@mikka/protocol/skill'
import { POLICY_SNAPSHOT_HEADER } from '@mikka/protocol/policy-snapshot'
import { TASK_SECRETS_HEADER, TASK_SECRETS_VERSION } from '@mikka/protocol/task-secrets'
import { TASK_MCP_HEADER, TASK_MCP_TOOL_FILTER_HEADER, TASK_MCP_VERSION, type TaskMcpServer } from '@mikka/protocol'
import { policyDistributionContext } from '../lib/agent-tool-approval/policy-distribution'
import { verifyPolicySnapshot } from '@mikka/protocol/node-policy-snapshot'
import { POST } from '../app/v1/devices/[deviceId]/runs/[runId]/claim/route'
import { overrideDeploymentSwitch } from '../lib/deployment-switches'
import { digest } from '../lib/agent-kit/definition'
import { factoryEventId } from '../lib/factory/event-id'
import { freezeWorkerDefinition } from '../lib/agent-kit/worker'
import { AgentProfileAdmissionError } from '../lib/factory/profile-admission'
import { AgentProfileError, builtinAgentProfileSelection } from '../lib/factory/agent-profile-definition'
import { profileNativeSessionMatches } from '../lib/factory/profile-native-session'
import { resolveBlueprintIntake } from '../lib/factory/blueprint-engine'
import { blueprintDigest, CORE_FACTORY_BLUEPRINT } from '../lib/factory/blueprint-spec'
import type { ProjectExecutionSnapshot } from '../lib/project-resources/contracts'
import type { ProjectExecutionInput } from '../lib/project-resources/store'
import { resolveAppOrigin } from '../lib/auth-config'
import { withBasePath } from '../lib/base-path'
import { openEgressCapability, EGRESS_CAPABILITY_TTL_MS } from '../lib/secrets/egress-capability'
import type { TaskSecretInjection } from '../lib/secrets/runtime'
import type { ExecutionIdentity } from '../lib/execution-identity'

const workspaceId = '53100000-0000-4000-8000-000000000002'
const credits = { model: 'fixture/model' }
const claimRequestURL = 'https://127.0.0.1/mikka/v1/devices/device/runs/run/claim'
const preparedClaim = ['skill-preflight', 'policy', 'secrets', 'publication', 'claim', 'skill-claim', 'benchmark-claim', 'token', 'settings']
const preparedLocalSubscription = ['skill-preflight', 'policy', 'model-admission', 'secrets', 'publication', 'claim', 'skill-claim', 'benchmark-claim', 'token', 'settings']
const preparedCloudClaim = preparedLocalSubscription.filter(step => step !== 'publication')

const fixtureGatewayToken = 'mkg_' + 'a'.repeat(43)
const cloudEnvironment = { MIKKA_CLOUD_COMPUTER_TASKS: '1', MIKKA_BYOS_ENABLED: '1', MIKKA_BYO_E2B_KEY: '1' }

function claimEnvironment(t: TestContext, values: Record<string, string>) {
  const saved = Object.keys(values).map(key => [key, process.env[key]] as const)
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  Object.assign(process.env, values)
}

function assignment(needsSpec = false) {
  const { stage, transitionIds } = resolveBlueprintIntake(CORE_FACTORY_BLUEPRINT, { needsSpec })
  return { taskId: randomUUID(), attemptId: randomUUID(), stage, blueprint: { digest: blueprintDigest(CORE_FACTORY_BLUEPRINT), transitionIds } }
}

function fixture() {
  const repository = normalizeRepository('https://github.com/synthetic/claim-fixture.git')
  const probe = {
    assignment: assignment() as ReturnType<typeof assignment> | null,
    blueprintChecks: [] as string[],
    cloud: undefined as { subscription?: unknown } | undefined,
    workspace: { id: workspaceId, kind: 'team', ownerId: 'owner' },
    rootRunId: 'root-run' as string | null,
    run: { id:'run',threadId:randomUUID() as string | null,userId:'member',workspaceId,issueId:'issue',agentId:'agent',deviceId:'device',deviceRepoId:'repo',botId:null,attempt:1,claimRequeues:0,baseBranch:null as string|null,status:'queued',prompt:'private claim instructions',kind:'implement',retryOf:null as string|null,stopReason:null as string|null,stopRequestedAt:null as Date|null,leaseExpiresAt:null as Date|null },
    issue: {id:'issue',userId:'owner',workspaceId,ownershipState:'bound',scope:'workspace',linearSyncPolicy:'explicit',linearSyncBlocked:false,content:{type:'doc'}},
    device: {id:'device',ownerId:'member',enabled:true,sessionOpenedAt:new Date() as Date|null,sessionClosedAt:null as Date|null,kind:'local',protocolVersion:DAEMON_PROTOCOL_VERSION,harnesses:[{harness:'codex',installed:true,toolApproval:true}] as {harness:string;installed:boolean;toolApproval:boolean;claudeGoal?:true}[]},
    agent: {id:'agent',userId:'member',deviceId:'device',harness:'codex'},
    repo: {id:'repo',userId:'member',deviceId:'device',baseBranch:'main',repoPath:repository.key,remoteUrl:repository.remoteUrl},
    // The CLI layer as resolveTrustedRunPolicy builds it: an unset git_push does not restrict the App grant.
    cliPolicy: {revision:'a'.repeat(64),policy:{...defaultRunPolicy(),permissions:{...defaultRunPolicy().permissions,git_push:'allow' as const}},workspaceIds:[] as string[],workspaceId:null,hierarchy:undefined,policySnapshotRequired:false,layers:{workspace:{}}},
    policyCapability:undefined as string|undefined,
    publication: {pushBranch:'synthetic-claim-branch',policy:defaultRunPolicy()},
    checkpoint: null as RunCheckpoint | null,
    strictRecovery: false,
    inputCapability: true,
    lost: undefined as {deviceId:string;deviceRepoId:string;sessionId:string;agentId:string;baseBranch?:string|null;agentDefinition?:{harness?:'codex'|'claude_code';model?:string;apiKey?:{keyId:string;model:string};followUpControl?:{kind:'slash';name:string;args?:string}}|null}|undefined,
    preparation:[] as string[],
    modelAdmissionCalls:[] as {scope:{workspaceId:string;ownerId:string};model:string}[],
    subscriptionAdmissionCalls:[] as {scope:{workspaceId:string;ownerId:string};model:string;route:string}[],
    memberAllowed:true,questionRetryBlocked:false,tokenError:false,locks:[] as string[],transactions:0,transactionErrors:[] as Error[],beforeToken:undefined as (()=>Promise<void>)|undefined,
    appActive: 0, appCheckouts: 0, appReleases: 0,
    endedRuns: [] as {ownerId:string;runId:string}[],
    issueAccessError: undefined as Error | undefined,
    credentialCapability: false,
    loopback: false,
    boundApiKey: false,
    goalCapability: false,
    goalResumeCapability: false,
    claudeGoalCapability: false,
    customBranchCapability: false,
    subscriptionGatewayCapability: true,
    withoutSubscriptionCredentialCapability: false,
    portableWorkspaceCapability: false,
    portableMachine: undefined as { receipt: { size: number; sha256: string; headSha: string }; restorePending: boolean; snapshotId?: string } | undefined,
    portableOperations: [] as string[],
    secretCapability: undefined as string | undefined,
    nativeMcpServers: undefined as TaskMcpServer[] | undefined,
    taskMcpVersion: TASK_MCP_VERSION as string,
    taskMcpToolFilter: false,
    mcpRevoked: false,
    mcpAssignmentError: undefined as Error | undefined,
    mcpErrors: { identity: [] as Error[], fence: [] as Error[] },
    mcpChecks: [] as string[],
    secretInjection: undefined as Partial<TaskSecretInjection> | undefined,
    secretSnapshot: undefined as string | undefined,
    secretReads: [] as unknown[][],
    secretSnapshotReads: [] as unknown[][],
    membershipReads: [] as unknown[][],
    workspaceMemberAllowed: true,
    nativeContextCalls: [] as {ownerId:string;runId:string}[],
    subscriptionGatewayGrants: [] as unknown[],
    localBindingLookups: [] as string[][],
    cloudGitHubConfigured: false,
    cloudGitHubLookups: [] as string[],
    cloudGitHubCredentials: [] as string[][],
    mailboxLookups: [] as string[][],
    appToolkits: [] as string[],
    appToolkitLookups: [] as (string | null)[][],
    credentialOwners: [] as string[],
    credentialFailure: undefined as Error | undefined,
    beforeCredential: undefined as (() => Promise<void>) | undefined,
    environmentCapability: undefined as string | undefined,
    initialRepositoryCapability: false,
    environmentInjection: undefined as TaskSecretInjection | undefined,
    environmentSnapshot: undefined as string | undefined,
    environmentSnapshotError: undefined as Error | undefined,
    environmentSnapshotReads: [] as unknown[][],
    environmentReads: [] as { workspaceId: string; repository: string | null; configuration: NonNullable<ProjectExecutionSnapshot['environment']>; ownerId: string }[],
    projectAdmission: { decision: 'allow' as 'allow' | 'projectRepositoryDenied' | 'projectEnvironmentUnavailable',
      calls: [] as { input: ProjectExecutionInput; frozen: ProjectExecutionSnapshot | undefined }[], active: false, operations: 0, releases: 0 },
  }
  Object.assign(probe.run, { agentDefinition: freezeWorkerDefinition({
    harness: 'codex', credits, instructions: 'Work on this task', prompt: probe.run.prompt, parent: null, executionId: null,
  }) })
  Object.assign(globalThis,{claimResponseProbe:probe})
  return probe
}
function freezeFixtureInput(probe: ReturnType<typeof fixture>) {
  // Issue fixtures carry the same immutable input binding as the Factory queue.
  // Explicit input scenarios own their receipt, including intentional absence.
  const definition = (probe.run as { agentDefinition?: { harness?: string; inputDigest?: string } }).agentDefinition
  if (probe.run.issueId && probe.assignment && definition?.harness && !definition.inputDigest && !Object.hasOwn(probe, 'input')) {
    const input = { prompt: probe.run.prompt, inputContext: [] }
    const hash = digest(input)
    Object.assign(probe.run, { agentDefinition: { ...definition, inputDigest: hash } })
    Object.assign(probe, { input, inputEvent: factoryEventId('worker-input', probe.assignment.taskId + ':' + hash) })
  }
}

async function claim(probe: ReturnType<typeof fixture>, preparation = preparedClaim, expectsProjectAdmission = true) {
  freezeFixtureInput(probe)
  const diagnostics: unknown[][] = []
  const errors = mock.method(console, 'error', (...args: unknown[]) => { diagnostics.push(args) })
  const subscription = Boolean(probe.cloud?.subscription)
  const url = probe.loopback ? claimRequestURL.replace('https:', 'http:')
    : subscription && probe.device.kind === 'local' ? new URL(new URL(claimRequestURL).pathname, resolveAppOrigin(process.env) || claimRequestURL).href
    : claimRequestURL
  const headers = {
    [REPO_ORIGIN_HEADER]: '1',
    [SKILL_ARTIFACT_HEADER]: '1',
    [ENVIRONMENT_REPOSITORIES_HEADER]: '1',
    ...(probe.customBranchCapability && { [CUSTOM_TASK_BRANCH_HEADER]: '1' }),
    ...(probe.goalCapability && { [CODEX_GOAL_HEADER]: '1' }),
    ...(probe.goalResumeCapability && { [CODEX_GOAL_RESUME_HEADER]: '1' }),
    ...(probe.claudeGoalCapability && { [CLAUDE_GOAL_HEADER]: '1' }),
    ...(probe.strictRecovery && { [RECOVERY_WORKTREE_HEADER]: '1' }),
    ...(probe.policyCapability && { [POLICY_SNAPSHOT_HEADER]: probe.policyCapability }),
    ...((probe.credentialCapability || (subscription && !probe.withoutSubscriptionCredentialCapability)) && { [RUN_CREDENTIALS_HEADER]: '1' }),
    ...(probe.inputCapability && { [RUN_INPUT_CONTEXT_HEADER]: '1' }),
    [MODEL_CREDENTIAL_HEADER]: '1',
    ...(probe.subscriptionGatewayCapability && { [SUBSCRIPTION_GATEWAY_HEADER]: '1' }),
    ...(probe.portableWorkspaceCapability && { [PORTABLE_TASK_WORKSPACE_HEADER]: '1' }),
    ...(probe.environmentCapability && { [PROJECT_ENVIRONMENT_HEADER]: probe.environmentCapability }),
    ...(probe.initialRepositoryCapability && { [INITIAL_REPOSITORY_HEADER]: '1' }),
    ...(probe.secretCapability && { [TASK_SECRETS_HEADER]: probe.secretCapability }),
    ...(probe.nativeMcpServers && { [TASK_MCP_HEADER]: probe.taskMcpVersion }),
    ...(probe.taskMcpToolFilter && { [TASK_MCP_TOOL_FILTER_HEADER]: '1' }),
  }
  try { return await POST(new Request(url, { method: 'POST', headers }), { params: Promise.resolve({ deviceId: 'device', runId: 'run' }) }) }
  finally {
    errors.mock.restore()
    // The route logs only error names. Keep the intentional refusal distinct
    // from an unexpected fixture/SQL Error so the optional catch cannot hide it.
    assert.deepEqual(diagnostics, probe.tokenError && probe.preparation.includes('token')
      ? [['Could not issue a run token', { name: 'FixtureRunTokenRefusal' }]] : [],
    'optional tool provisioning must not hide a missing fixture or unknown database operation')
    // Trace the intended gate: an unrelated failed prerequisite must not
    // masquerade as a successful lineage, scope or lease rejection.
    assert.deepEqual(probe.preparation,preparation)
    assert.equal(probe.appActive, 0, 'claim releases its APP client on success, refusal and retry')
    assert.equal(probe.appCheckouts, probe.appReleases, 'every APP checkout is released exactly once')
    assert.equal(probe.projectAdmission.calls.length, Number(expectsProjectAdmission), 'the claim validates its exact execution resource boundary')
    assert.equal(probe.projectAdmission.operations, Number(expectsProjectAdmission && probe.projectAdmission.decision === 'allow'), 'a refused resource never enters claim preparation')
    assert.equal(probe.projectAdmission.active, false, 'claim closes the resource lease on every path')
    assert.equal(probe.projectAdmission.releases, Number(expectsProjectAdmission))
  }
}

function bindCloud(probe: ReturnType<typeof fixture>,
  binding: { bindingId?: string; route: string; modelId: string } = { route: 'codex_cli', modelId: 'gpt-6-luna' },
  capabilities: { computerBroker?: true; subscriptionModelCatalogue?: true } = {}) {
  const { bindingId = 'binding', route, modelId } = binding
  const harness = route === 'claude_code_cli' ? 'claude_code' : 'codex'
  Object.assign(probe.run, { agentDefinition: { harness, subscription: { bindingId, route, modelId } } })
  Object.assign(probe, { caller: { userId: 'member', scopeDeviceId: 'device', scopeWorkspaceId: workspaceId },
    cloud: { subscription: { id: bindingId, consumerId: 'agent', workspaceId, route, modelId } } })
  Object.assign(probe.device, { kind: 'cloud', harnesses: [{ harness, installed: true, toolApproval: true, subscriptionBroker: true, ...capabilities }] })
}

function selectEnvironment(probe: ReturnType<typeof fixture>, runtime: 'local' | 'cloud' = 'local') {
  const snapshot: ProjectExecutionSnapshot = {
    version: 1, workspaceId, projectId: '53100000-0000-4000-8000-000000000004', projectRevision: 3, policyRevision: 2,
    repositoryKey: probe.repo.repoPath, baseBranch: 'release/frozen-environment',
    environment: { id: '53100000-0000-4000-8000-000000000005', revision: 7, name: 'Claim fixture',
      runtime, harness: 'claude_code', setup: { copyFiles: ['config/example.json'], command: 'pnpm install --frozen-lockfile', approved: true },
      variables: { TASK_MODE: 'fixture' }, secretIds: ['53100000-0000-4000-8000-000000000006'], repositoryKeys: [probe.repo.repoPath] },
  }
  const subscription = runtime === 'cloud'
    ? { bindingId: 'environment-binding', modelId: 'claude-haiku-5-5', route: 'claude_code_cli' } : undefined
  const definition = { harness: 'claude_code' as const, projectExecution: snapshot, subscription, credits: subscription ? undefined : credits }
  if (subscription) bindCloud(probe, subscription)
  else probe.device.harnesses = [{ harness: 'claude_code', installed: true, toolApproval: true }]
  Object.assign(probe.run, { baseBranch: snapshot.baseBranch, agentDefinition: definition })
  probe.environmentInjection = { env: { TASK_MODE: 'fixture', SELECTED_SECRET: 'synthetic-selected-environment-value' }, secretNames: ['SELECTED_SECRET'], protectedSecrets: [], unavailable: [], snapshot: 'e'.repeat(64) }
  return { snapshot, definition }
}

function claimHistory(probe: ReturnType<typeof fixture>) {
  freezeFixtureInput(probe)
  return structuredClone({ run: probe.run, issue: probe.issue, publication: probe.publication, checkpoint: probe.checkpoint })
}

test('claims without a saved worker never discover a current login or issue credentials', async t => {
  claimEnvironment(t, cloudEnvironment)
  for (const placement of ['local', 'cloud']) {
    for (const agentDefinition of [null, {}]) {
      const probe = fixture()
      if (placement === 'cloud') bindCloud(probe)
      Object.assign(probe.run, { agentDefinition })
      const response = await claim(probe, [], false)
      assert.equal(response.status, 409)
      assert.equal((await response.json()).code, 'runInvalid')
      assert.deepEqual(probe.localBindingLookups, [])
      assert.deepEqual(probe.subscriptionGatewayGrants, [])
      assert.equal(probe.run.leaseExpiresAt, null)
    }
  }
})

for (const harness of ['codex', 'claude_code'] as const) {
  test(`a ${harness} Worker may use only its selected local CLI with no gateway, key, or subscription lease`, async () => {
    for (const scenario of ['selected', 'missing capability', 'model removed', 'effort removed', 'wrong agent', 'cloud']) {
      const probe = fixture()
      const model = 'fixture-native', source = { kind: 'local_cli' } as const
      const entry = { id: scenario === 'wrong agent' ? 'other-agent' : probe.run.agentId, harness, model, source }
      const agentProfile = builtinAgentProfileSelection({ ownerId: probe.run.userId, workspaceId }, entry)
      const definition = { harness, model, agentProfile, modelSource: source.kind, pinnedDeviceId: probe.device.id,
        modelDispatch: { entry, location: 'local', mode: 'picked', effort: 'high' } }
      Object.assign(probe.run, { agentDefinition: definition })
      Object.assign(probe.device, { kind: scenario === 'cloud' ? 'cloud' : 'local',
        harnesses: [{ harness, installed: true, toolApproval: true, localCli: scenario !== 'missing capability',
          modelSlots: [{ model: scenario === 'model removed' ? 'other' : model, slot: 'fixture', name: model,
            efforts: scenario === 'effort removed' ? ['low'] : ['high'] }] }] })
      const response = await claim(probe, scenario === 'selected' ? preparedClaim : [])
      const result = await response.json()
      if (scenario === 'selected') {
        assert.equal(response.status, 200)
        const body = deviceClaimSchema.parse(result)
        assert.equal(body.localCli, true)
        assert.equal(body.model, model)
        assert.equal(body.effort, 'high')
        assert.equal(body.blueprint?.workerId, 'implementer')
        for (const field of ['modelCredential', 'subscriptionBinding', 'subscriptionContext', 'subscriptionLease'])
          assert.equal(Object.hasOwn(result, field), false)
      } else {
        assert.equal(response.status, 409, scenario)
        assert.equal(result.code, 'executionAccountUnavailable', scenario)
        assert.equal(probe.run.leaseExpiresAt, null)
      }
      assert.deepEqual(probe.localBindingLookups, [])
      assert.deepEqual(probe.subscriptionGatewayGrants, [])
      assert.deepEqual(probe.nativeContextCalls, [])
    }
  })

  test(`a bound ${harness} worker receives its matching gateway for credits and API keys`, async () => {
    for (const kind of ['credits', 'api_key']) {
      const probe = fixture()
      probe.device.harnesses = [{ harness, installed: true, toolApproval: true }]
      const source = kind === 'credits' ? { credits } : { apiKey: boundKey(probe) }
      Object.assign(probe.run, { agentDefinition: freezeWorkerDefinition({
        ...source, harness, instructions: '', prompt: probe.run.prompt, parent: null, executionId: null,
      }) })
      const response = await claim(probe)
      assert.equal(response.status, 200)
      const body = deviceClaimSchema.parse(await response.json())
      assert.equal(body.modelCredential?.kind, 'provider')
      assert.equal(body.modelCredential.protocol, harness === 'codex' ? 'openai' : 'anthropic')
      assert.equal(body.model, kind === 'credits' ? credits.model : 'fixture-model')
      assert.deepEqual(probe.localBindingLookups, [])
    }
  })

  test(`a ${harness} account change during preparation withholds the prepared credential`, async () => {
    for (const changed of [{}, { credits: { model: 'fixture/replacement' } }]) {
      const probe = fixture()
      probe.device.harnesses = [{ harness, installed: true, toolApproval: true }]
      const definition = { harness, model: credits.model, executionIdentity: localExecutionIdentity(workspaceId) }
      Object.assign(probe.run, { agentDefinition: { ...definition, credits } })
      probe.beforeToken = async () => { Object.assign(probe.run, { agentDefinition: { ...definition, ...changed } }) }
      const response = await claim(probe)
      assert.equal(response.status, 409)
      assert.doesNotMatch(await response.text(), /modelCredential|mkg_|private claim instructions/)
      assert.equal(probe.run.status, 'failed')
    }
  })

  test(`a Blueprint cannot authorize an unbound ${harness} account`, async () => {
    for (const source of [{}, { executionIdentity: localExecutionIdentity(workspaceId) },
      { apiKey: { keyId: ' ', model: 'fixture-model' } }, { apiKey: { keyId: randomUUID(), model: 'fixture-model' }, credits: { model: 'fixture/model' } }]) {
      const probe = fixture()
      probe.device.harnesses = [{ harness, installed: true, toolApproval: true }]
      Object.assign(probe.run, { agentDefinition: { harness, model: 'fixture-model', ...source } })
      const response = await claim(probe, [])
      assert.equal(response.status, 409)
      assert.equal((await response.json()).code, 'executionAccountUnavailable')
      assert.deepEqual(probe.blueprintChecks, ['preflight'])
      assert.deepEqual(probe.localBindingLookups, [])
      assert.deepEqual(probe.subscriptionGatewayGrants, [])
      assert.equal(probe.run.leaseExpiresAt, null)
      assert.equal(probe.run.status, 'failed')
      assert.equal(probe.run.stopReason, 'blocked')
    }
  })
}

test('a device without an open session claims nothing and is told to open it, before any preparation', async () => {
  for (const session of [{ sessionOpenedAt: null, sessionClosedAt: null }, { sessionOpenedAt: new Date(Date.now() - 60_000), sessionClosedAt: new Date() }]) {
    const probe = fixture()
    Object.assign(probe.device, session)
    const before = claimHistory(probe)
    const response = await claim(probe, [], false)
    assert.equal(response.status, 409)
    assert.deepEqual(await response.json(), { error: 'Open the device session before claiming.', code: 'deviceSessionRequired' })
    assert.deepEqual(claimHistory(probe), before, 'the run stays queued, with no lease')
  }
})

test('a claim leases the run for its device session, not for a heartbeat interval', async () => {
  const { SESSION_LEASE_MS } = await import('@mikka/protocol/device')
  const probe = fixture()
  const started = Date.now()
  const response = await claim(probe)
  assert.equal(response.status, 200)
  const { taskId, attemptId, stage, blueprint } = probe.assignment!
  assert.deepEqual((await response.json()).blueprint, { taskId, attemptId, stage, workerId: 'implementer', digest: blueprint.digest })
  assert.deepEqual(probe.blueprintChecks, ['preflight', 'lease', 'response'])
  const lease = new Date(probe.run.leaseExpiresAt as unknown as string).getTime()
  assert.ok(lease >= started + SESSION_LEASE_MS && lease <= Date.now() + SESSION_LEASE_MS, 'the lease is the session lease bound; a disconnect ends it')
})

test('claim requires a current dispatch transition before preparing secrets or issuing a lease', async () => {
  for (const invalid of ['absent', 'stale', 'foreman']) {
    const probe = fixture()
    if (invalid === 'absent') probe.assignment = null
    if (invalid === 'stale') probe.assignment!.blueprint.digest = '0'.repeat(64)
    if (invalid === 'foreman') probe.assignment!.stage = 'clarify'
    const response = await claim(probe, [])
    assert.equal(response.status, 409)
    assert.equal((await response.json()).code, 'runInvalid')
    assert.deepEqual(probe.blueprintChecks, ['preflight'])
    assert.equal(probe.run.status, 'queued')
    assert.equal(probe.run.leaseExpiresAt, null)
  }
})

test('a superseded attempt cannot receive an assignment already prepared for a different attempt', async () => {
  const probe = fixture()
  probe.beforeToken = async () => { probe.assignment!.attemptId = randomUUID() }
  const response = await claim(probe)
  assert.equal(response.status, 409)
  assert.deepEqual(probe.blueprintChecks, ['preflight', 'lease', 'response'])
  assert.doesNotMatch(await response.text(), /private claim instructions|blueprint|runToken/)
})

test('a claim hands the Codex Goal only to a capable daemon and only on its admitted run', async () => {
  const goal = {
    id: '53100000-0000-4000-8000-000000000008', runId: 'run', objective: 'Verify the fixture', tokenBudget: 1_000,
  }
  const admitted = fixture()
  admitted.goalCapability = true
  Object.assign(admitted.run, { agentDefinition: { harness: 'codex', credits, codexGoal: goal } })
  const response = await claim(admitted)
  assert.equal(response.status, 200)
  const assignment = await response.json()
  assert.deepEqual(runAssignmentSchema.parse(assignment).codexGoal, goal)
  assert.equal(runAssignmentSchema.safeParse({ ...assignment, runId: 'different-run' }).success, false)
  assert.equal(runAssignmentSchema.safeParse({ ...assignment, harness: 'claude_code' }).success, false)

  const older = fixture()
  Object.assign(older.run, { agentDefinition: { harness: 'codex', credits, codexGoal: goal } })
  const before = claimHistory(older)
  const upgrade = await claim(older, [], false)
  assert.equal(upgrade.status, 409)
  assert.equal((await upgrade.json()).code, 'daemonUpgradeRequired')
  assert.deepEqual(claimHistory(older), before)

  const copied = fixture()
  copied.goalCapability = true
  Object.assign(copied.run, { agentDefinition: { harness: 'codex', codexGoal: { ...goal, runId: 'earlier-run' } } })
  const refusal = await claim(copied, [], false)
  assert.equal(refusal.status, 409)
  assert.equal((await refusal.json()).code, 'runInvalid')
})

function boundKey(probe: ReturnType<typeof fixture>) {
  probe.boundApiKey = true
  return { keyId: '53100000-0000-4000-8000-000000000004', model: 'fixture-model' }
}

function keyWorker(probe: ReturnType<typeof fixture>, harness: 'codex' | 'claude_code' = 'codex') {
  const apiKey = boundKey(probe)
  const agentProfile = builtinAgentProfileSelection({ ownerId: probe.run.userId, workspaceId },
    { id: apiKey.keyId, harness, model: apiKey.model, source: { kind: 'api_key', keyId: apiKey.keyId } })
  return { harness, model: apiKey.model, apiKey, agentProfile }
}

test('a Goal continuation requires its original native session across device and Environment changes', async () => {
  for (const relocation of ['none', 'device', 'environment'] as const) {
    const probe = fixture()
    probe.goalCapability = true
    const goal = { id: '53100000-0000-4000-8000-000000000008', runId: 'run', objective: 'Verify the fixture', tokenBudget: 1_000 }
    const environment = relocation === 'environment' ? selectEnvironment(probe).snapshot : undefined
    if (environment) {
      probe.environmentCapability = '1'
      environment.environment = { ...environment.environment!, harness: 'codex' }
      probe.device.harnesses = [{ harness: 'codex', installed: true, toolApproval: true }]
    }
    Object.assign(probe.run, { continuesRunId: 'parent', agentDefinition: { ...keyWorker(probe), codexGoal: goal, projectExecution: environment } })
    probe.lost = { deviceRepoId: 'repo', deviceId: relocation === 'device' ? 'old-device' : 'device', sessionId: 'native-original',
      agentId: 'agent', baseBranch: probe.run.baseBranch, agentDefinition: keyWorker(probe) }
    const before = claimHistory(probe)
    const response = relocation === 'none' ? await claim(probe) : await claim(probe, [])
    if (relocation === 'none') {
      assert.equal(response.status, 200)
      assert.equal((await response.json()).resumeSessionId, 'native-original')
      assert.equal((probe.run as typeof probe.run & { sessionId?: string }).sessionId, 'native-original')
    } else {
      assert.equal(response.status, 409)
      assert.equal((await response.json()).code, 'runInvalid')
      assert.deepEqual(claimHistory(probe), before)
    }
  }
})

test('Claude Goal claims only against its original device and frozen session', async () => {
  const control = { kind: 'slash', name: 'goal', args: 'Verify the fixture' } as const
  for (const scenario of ['continue', 'old-report', 'old-client', 'changed-base', 'changed-key', 'changed-model', 'moved', 'lost-control'] as const) {
    const probe = fixture()
    probe.claudeGoalCapability = scenario !== 'old-client'
    probe.device.harnesses = [{ harness: 'claude_code', installed: true, toolApproval: true,
      ...(scenario !== 'old-report' ? { claudeGoal: true } : {}) }]
    probe.agent.harness = 'claude_code'
    Object.assign(probe.run, { continuesRunId: 'parent',
      agentDefinition: { ...keyWorker(probe, 'claude_code'), pinnedDeviceId: 'device',
        ...(scenario !== 'lost-control' ? { followUpControl: control } : {}) } })
    probe.lost = {
      deviceRepoId: 'repo', deviceId: scenario === 'moved' ? 'old-device' : 'device', sessionId: 'claude-native-original',
      agentId: 'agent', baseBranch: scenario === 'changed-base' ? 'older-base' : probe.run.baseBranch,
      agentDefinition: { ...keyWorker(probe, 'claude_code'), model: scenario === 'changed-model' ? 'old-model' : 'fixture-model',
        apiKey: { ...boundKey(probe), ...(scenario === 'changed-key' ? { keyId: randomUUID() } : {}) },
        ...(scenario === 'lost-control' ? { followUpControl: control } : {}) },
    }
    if (scenario === 'lost-control') probe.run.retryOf = 'parent'
    const upgrade = scenario === 'old-client' || scenario === 'old-report'
    const response = scenario === 'continue' ? await claim(probe) : await claim(probe, upgrade ? ['daemon-upgrade'] : scenario === 'lost-control' ? ['question-retry'] : [], !upgrade)
    const payload = await response.json()
    if (scenario === 'continue') {
      assert.equal(response.status, 200)
      const assignment = runAssignmentSchema.parse(payload)
      assert.equal(assignment.resumeSessionId, 'claude-native-original')
      assert.equal(assignment.continuesRunId, 'parent')
      assert.deepEqual(assignment.followUpControl, control)
    } else {
      assert.equal(response.status, 409, scenario)
      assert.equal(payload.code, upgrade ? 'daemonUpgradeRequired' : 'runInvalid', scenario)
      assert.equal(payload.prompt, undefined, scenario)
      assert.equal(probe.run.status, 'failed', scenario)
    }
  }
})

test('an earlier Goal-capable daemon cannot claim a Goal with prior usage', async () => {
  const probe = fixture()
  probe.goalCapability = true
  const goal = { id: '53100000-0000-4000-8000-000000000008', runId: 'run', objective: 'Verify the fixture', tokenBudget: 1_000,
    priorUsage: { tokensUsed: 400, timeUsedSeconds: 10 } }
  Object.assign(probe.run, { continuesRunId: 'parent', agentDefinition: { ...keyWorker(probe), codexGoal: goal } })
  probe.lost = { deviceRepoId: 'repo', deviceId: 'device', sessionId: 'native-original', agentId: 'agent', baseBranch: probe.run.baseBranch,
    agentDefinition: keyWorker(probe) }
  const before = claimHistory(probe)
  const refused = await claim(probe, [], false)
  assert.equal(refused.status, 409)
  assert.equal((await refused.json()).code, 'daemonUpgradeRequired')
  assert.deepEqual(claimHistory(probe), before)

  probe.goalResumeCapability = true
  const admitted = await claim(probe)
  assert.equal(admitted.status, 200)
  const assignment = runAssignmentSchema.parse(await admitted.json())
  assert.equal(assignment.resumeSessionId, 'native-original')
  assert.deepEqual(assignment.codexGoal, goal)
})

test('resource refusal leaves the queued run and history unchanged without reading secrets or claiming', async () => {
  for (const [runtime, denial] of [['local', 'projectRepositoryDenied'], ['cloud', 'projectRepositoryDenied'], ['local', 'projectEnvironmentUnavailable']] as const) {
    const probe = fixture()
    selectEnvironment(probe, runtime)
    probe.environmentCapability = '1'
    probe.credentialCapability = true
    probe.projectAdmission.decision = denial
    const before = claimHistory(probe)
    const response = await claim(probe, [])
    assert.equal(response.status, 409)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.deepEqual(await response.json(), { error: denial, code: denial })
    assert.deepEqual(claimHistory(probe), before)
    assert.deepEqual(probe.environmentReads, [])
    assert.deepEqual(probe.secretReads, [])
    assert.deepEqual(probe.credentialOwners, [])
    assert.deepEqual(probe.cloudGitHubLookups, [])
    assert.equal(probe.appCheckouts, 0)
  }
})

test('an Environment requires the exact daemon capability before preparation, secrets or claim', async () => {
  for (const capability of [undefined, '2']) {
    const probe = fixture()
    selectEnvironment(probe)
    probe.environmentCapability = capability
    probe.credentialCapability = true
    const before = claimHistory(probe)
    const response = await claim(probe, [])
    assert.equal(response.status, 409)
    assert.deepEqual(await response.json(), { error: 'Device update required for the selected environment.', code: 'projectEnvironmentUnavailable' })
    assert.deepEqual(claimHistory(probe), before)
    assert.deepEqual(probe.environmentReads, [])
    assert.deepEqual(probe.secretReads, [])
    assert.deepEqual(probe.credentialOwners, [])
    assert.equal(probe.appCheckouts, 0)
  }
})

test('allowed local and cloud claims send the frozen Environment recipe and selected secret names', async t => {
  claimEnvironment(t, { MIKKA_CLOUD_COMPUTER_TASKS: '1' })
  overrideDeploymentSwitch('byos', true)
  t.after(() => overrideDeploymentSwitch('byos', undefined))
  for (const runtime of ['local', 'cloud'] as const) {
    const probe = fixture()
    const { snapshot, definition } = selectEnvironment(probe, runtime)
    const frozen = structuredClone(definition)
    probe.environmentCapability = '1'
    if (runtime === 'cloud') {
      probe.portableMachine = { snapshotId: 'cloudflare-task-v1', restorePending: false, receipt: { sha256: 'a'.repeat(64), headSha: 'b'.repeat(40), size: 180 } }
      probe.portableWorkspaceCapability = true
    }
    const response = await claim(probe, runtime === 'cloud'
      ? ['skill-preflight', 'policy', 'model-admission', 'environment-secrets', 'claim', 'skill-claim', 'benchmark-claim', 'token', 'settings', 'environment-snapshot']
      : ['skill-preflight', 'policy', 'environment-secrets', 'publication', 'claim', 'skill-claim', 'benchmark-claim', 'token', 'settings', 'environment-snapshot'])
    assert.equal(response.status, 200, runtime)
    const body = await response.json()
    assert.equal(body.baseBranch, 'release/frozen-environment')
    assert.deepEqual(body.portableTaskWorkspace, probe.portableMachine?.receipt)
    assert.equal(body.harness, 'claude_code', 'the frozen harness takes precedence over the current Agent')
    assert.deepEqual(body.projectEnvironment, { id: snapshot.environment!.id, revision: 7, setup: snapshot.environment!.setup })
    assert.deepEqual(body.taskEnv, probe.environmentInjection!.env)
    assert.deepEqual(body.taskSecretNames, ['SELECTED_SECRET'])
    assert.deepEqual(probe.environmentReads, [{ workspaceId, repository: 'synthetic/claim-fixture', configuration: snapshot.environment, ownerId: probe.run.userId }])
    assert.deepEqual(probe.secretReads, [], 'selected Environment never reads the unrestricted task secret collection')
    assert.deepEqual(probe.projectAdmission.calls, [{ input: { userId: 'member', botId: probe.run.botId, workspaceId, issueId: 'issue', repositoryKey: probe.repo.repoPath,
      baseBranch: 'release/frozen-environment', runtime, harness: 'claude_code' }, frozen: snapshot }])
    assert.deepEqual(definition.projectExecution, frozen.projectExecution, 'claim never rewrites the historical Environment snapshot')
    assert.equal(probe.run.status, 'preparing')
    assert.ok(probe.run.leaseExpiresAt)
    assert.equal(Object.hasOwn(body.projectEnvironment, 'secretIds'), false)
  }
})

test('revoked task access keeps issue_unavailable ahead of policy and claim preparation', async () => {
  for (const bound of [true, false]) {
    const probe = fixture()
    probe.memberAllowed = false
    if (!bound) probe.run.threadId = null
    const response = await claim(probe, ['issue-unavailable'])
    assert.equal(response.status, 409)
    assert.deepEqual(await response.json(), { error: 'The task is no longer available to this thread.', code: 'issue_unavailable' })
    assert.equal(probe.run.status, 'queued')
    assert.equal(probe.run.leaseExpiresAt, null)
  }
})

function frozenSubscription(probe: ReturnType<typeof fixture>, selection: 'explicit' | 'auto' | 'historical' = 'explicit') {
  const binding = { id: randomUUID(), ownerId: 'member', consumerId: 'agent', workspaceId, route: 'codex_cli', modelId: 'gpt-6-luna' }
  const definition = freezeWorkerDefinition({ harness: 'codex', instructions: 'Review only', prompt: probe.run.prompt,
    parent: null, executionId: null, subscription: binding, model: selection === 'explicit' ? binding.modelId : undefined,
    agentProfile: selection === 'explicit' ? builtinAgentProfileSelection({ ownerId: probe.run.userId, workspaceId },
      { id: binding.id, harness: 'codex', model: binding.modelId, source: { kind: 'subscription', connectionId: randomUUID() } }) : undefined })
  if (selection === 'historical') delete definition.cliModelSelection
  Object.assign(probe.run, { agentDefinition: definition })
  probe.agent.harness = 'claude_code'
  Object.assign(probe.device.harnesses[0], { subscriptionBroker: true })
  probe.cloud = { subscription: binding }
  return binding
}

test('a local subscription keeps its frozen harness and gateway model after Agent edits', async t => {
  claimEnvironment(t, { MIKKA_BYOS_ENABLED: '1' })
  for (const selection of ['explicit', 'auto', 'historical'] as const) {
    const probe = fixture()
    const { id: bindingId, modelId, route } = frozenSubscription(probe, selection)
    const response = await claim(probe, preparedLocalSubscription)
    assert.equal(response.status, 200, selection)
    const body = await response.json()
    assert.equal(body.harness, 'codex')
    assert.equal(body.remoteUrl, 'https://github.com/synthetic/claim-fixture.git')
    assert.equal(body.baseBranch, undefined)
    assert.equal(body.model, 'gpt-6-luna')
    assert.equal(body.modelCredential.key, fixtureGatewayToken)
    assert.equal(body.subscriptionLease, undefined)
    assert.deepEqual(body.subscriptionBinding, { bindingId, ownerId: 'member', workspaceId, consumerId: 'agent', route })
    assert.deepEqual(probe.subscriptionAdmissionCalls, [{ scope: { workspaceId, ownerId: 'member' }, model: modelId, route }])
    assert.deepEqual(probe.localBindingLookups, [])
  }
})

test('missing, substituted and disabled subscription pins fail before leases or credentials', async t => {
  claimEnvironment(t, { MIKKA_BYOS_ENABLED: '1' })
  for (const change of ['missing', 'model', 'consumer', 'disabled']) {
    const probe = fixture()
    const binding = frozenSubscription(probe)
    if (change === 'missing') binding.id = randomUUID()
    if (change === 'model') binding.modelId = 'different-model'
    if (change === 'consumer') binding.consumerId = 'other-agent'
    process.env.MIKKA_BYOS_ENABLED = change === 'disabled' ? '0' : '1'
    const response = await claim(probe, ['skill-preflight'])
    assert.equal(response.status, 409, change)
    assert.deepEqual(await response.json(), { error: 'Pinned subscription unavailable.' })
    assert.equal(probe.run.status, 'queued')
    assert.equal(probe.run.leaseExpiresAt, null)
    assert.deepEqual(probe.localBindingLookups, [])
    assert.deepEqual(probe.nativeContextCalls, [])
    assert.deepEqual(probe.credentialOwners, [])
  }
})

test('a failed local subscription preflight ends the queued claim before policy, leases or credentials', async () => {
  overrideDeploymentSwitch('byos', true)
  try {
    for (const detail of ['env_not_clean', 'cli_missing', 'cli_version_mismatch', 'adapter_start_failed'] as const) {
      const probe = fixture()
      Object.assign(probe.run, { agentDefinition: { harness: 'codex', subscription: { bindingId: 'binding', modelId: 'fixture-model', route: 'codex_cli' } } })
      Object.assign(probe, { cloud: { subscription: { id: 'binding', modelId: 'fixture-model', route: 'codex_cli', consumerId: 'agent', workspaceId } } })
      Object.assign(probe.device.harnesses[0], { installed: detail !== 'cli_missing', subscriptionBroker: true, subscriptionPreflight: detail })
      const response = await claim(probe, ['skill-preflight', 'subscription-preflight'])
      assert.equal(response.status, 409)
      const body = await response.json()
      assert.equal(body.code, 'subscription_local_runtime_unavailable')
      assert.equal(body.detail, detail)
      assert.doesNotMatch(body.error, /subscription_local_runtime_unavailable|env_not_clean|cli_missing|cli_version_mismatch|adapter_start_failed/)
      assert.equal(probe.run.status, 'failed')
      assert.equal(probe.run.leaseExpiresAt, null)
      assert.equal(probe.preparation.includes('token'), false)
    }
  } finally { overrideDeploymentSwitch('byos', undefined) }
})

test('task access database errors are not misclassified as a permission denial', async () => {
  const probe = fixture(), failure = new Error('synthetic task access database fault')
  probe.issueAccessError = failure
  await assert.rejects(() => claim(probe, []), error => error === failure)
})

test('a daemon without tool filters gets an upgrade notice before leasing an MCP-enabled run', async () => {
  const probe = fixture()
  Object.assign(probe.run, { agentDefinition: { harness: 'codex', credits, customMcp: { servers: [{ id: 'fixture-mcp' }] } } })
  probe.nativeMcpServers = [{ name: 'mcp_fixturemcp', transport: 'http', url: 'https://mcp.example.invalid', headers: {}, disabledTools: ['write_docs'] }]
  const response = await claim(probe, ['skill-preflight', 'policy', 'secrets', 'daemon-upgrade'])
  assert.equal(response.status, 409)
  assert.equal((await response.json()).code, 'daemonUpgradeRequired')
  assert.equal(probe.run.status, 'failed')
  assert.equal(probe.run.leaseExpiresAt, null)
})

test('a preview daemon advertising MCP version 2 receives its filtered connection', async () => {
  const probe = fixture()
  Object.assign(probe.run, { agentDefinition: { harness: 'codex', credits, customMcp: { servers: [{ id: 'fixture-mcp' }] } } })
  probe.taskMcpVersion = '2'
  probe.nativeMcpServers = [{ name: 'mcp_fixturemcp', transport: 'http', url: 'https://mcp.example.invalid', headers: {}, disabledTools: ['write_docs'] }]
  const response = await claim(probe)
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).mcp.servers, probe.nativeMcpServers)
})

test('an unavailable MCP assignment records the MCP diagnostic without taking a lease', async () => {
  const probe = fixture()
  Object.assign(probe.run, { agentDefinition: { harness: 'codex', credits, customMcp: { servers: [{ id: 'fixture-mcp' }] } } })
  probe.taskMcpToolFilter = true
  probe.nativeMcpServers = []
  probe.mcpAssignmentError = Object.assign(new Error('mcpUnavailable'), { status: 403 })
  const response = await claim(probe, ['skill-preflight', 'policy', 'secrets'])
  assert.equal(response.status, 409)
  assert.deepEqual(await response.json(), { error: 'MCP configuration unavailable.', code: 'mcpUnavailable' })
  assert.equal(probe.run.status, 'failed')
  assert.equal(probe.run.leaseExpiresAt, null)
  assert.equal((probe.run as { failureDetails?: { code: string } }).failureDetails?.code, 'run_mcp_unavailable')
})

test('the current daemon receives filtered MCP, unless the grant is revoked before response', async () => {
  for (const revoke of [false, true]) {
    const probe = fixture()
    Object.assign(probe.run, { agentDefinition: { harness: 'codex', credits, customMcp: { servers: [{ id: 'fixture-mcp' }] } } })
    probe.taskMcpToolFilter = true
    probe.nativeMcpServers = [{ name: 'mcp_fixturemcp', transport: 'http', url: 'https://mcp.example.invalid', headers: {}, disabledTools: ['write_docs'] }]
    probe.beforeToken = async () => { probe.mcpRevoked = revoke }
    const response = await claim(probe)
    assert.equal(response.status, revoke ? 409 : 200)
    const body = await response.json()
    if (revoke) {
      assert.deepEqual(body, { error: 'MCP configuration unavailable.', code: 'mcpUnavailable' })
      assert.equal(probe.run.status, 'failed')
      assert.equal(probe.run.stopReason, 'blocked')
      assert.equal((probe.run as { failureDetails?: { code: string } }).failureDetails?.code, 'run_mcp_unavailable')
    }
    else assert.deepEqual(body.mcp.servers, probe.nativeMcpServers)
  }
})

test('a frozen MCP execution identity refuses revoked authority before the final fence and ends the claim', async () => {
  for (const revoke of [false, true]) {
    const probe = fixture()
    const server = { id: 'fixture-mcp', ownerId: 'member', revision: 7, grantId: null }
    const executionIdentity = localExecutionIdentity(workspaceId)
    executionIdentity.resourceBindings.push({ kind: 'mcp', id: server.id, ownerId: server.ownerId, access: 'owner', revision: '7', workspaceId })
    Object.assign(probe.run, { agentDefinition: { harness: 'codex', credits, executionIdentity, customMcp: { workspaceId, servers: [server] } } })
    probe.taskMcpToolFilter = true
    probe.nativeMcpServers = [{ name: 'mcp_fixturemcp', transport: 'http', url: 'https://mcp.example.invalid', headers: {}, disabledTools: [] }]
    probe.beforeToken = async () => { probe.mcpRevoked = revoke }
    const response = await claim(probe)
    assert.equal(response.status, revoke ? 409 : 200)
    assert.deepEqual(probe.mcpChecks, revoke ? ['identity'] : ['identity', 'fence'])
    if (revoke) {
      assert.deepEqual(await response.json(), { error: 'MCP configuration unavailable.', code: 'mcpUnavailable' })
      assert.equal(probe.run.status, 'failed')
      assert.equal(probe.run.stopReason, 'blocked')
      assert.equal((probe.run as { failureDetails?: { code: string } }).failureDetails?.code, 'run_mcp_unavailable')
    } else assert.deepEqual((await response.json()).mcp.servers, probe.nativeMcpServers)
  }
})
test('a final MCP database failure ends the preparing claim with the native assignment diagnostic', async t => {
  for (const stage of ['identity', 'fence'] as const) await t.test(stage, async () => {
    const probe = fixture()
    const server = { id: 'fixture-mcp', ownerId: 'member', revision: 7, grantId: null }
    const executionIdentity = localExecutionIdentity(workspaceId)
    executionIdentity.resourceBindings.push({ kind: 'mcp', id: server.id, ownerId: server.ownerId, access: 'owner', revision: '7', workspaceId })
    Object.assign(probe.run, { agentDefinition: { harness: 'codex', credits, executionIdentity, customMcp: { workspaceId, servers: [server] } } })
    probe.taskMcpToolFilter = true
    probe.nativeMcpServers = [{ name: 'mcp_fixturemcp', transport: 'http', url: 'https://mcp.example.invalid', headers: {}, disabledTools: [] }]
    probe.mcpErrors[stage].push(
      Object.assign(new Error('synthetic MCP deadlock'), { code: '40P01' }),
      Object.assign(new Error('synthetic MCP DB failure'), { code: '42P01' }),
    )
    const response = await claim(probe)
    assert.equal(response.status, 409)
    assert.deepEqual(await response.json(), { error: 'MCP configuration unavailable.', code: 'mcpUnavailable' })
    const checks = stage === 'identity' ? ['identity'] : ['identity', 'fence']
    assert.deepEqual(probe.mcpChecks, [...checks, ...checks])
    assert.equal(probe.transactions, 2)
    assert.equal(probe.run.status, 'failed')
    assert.equal(probe.run.stopReason, 'error')
    const run = probe.run as typeof probe.run & { error?: string; failureDetails?: { code: string } }
    assert.equal(run.error, 'mcpUnavailable')
    assert.equal(run.failureDetails?.code, 'run_mcp_unavailable')
    assert.deepEqual(probe.endedRuns, [{ ownerId: 'member', runId: 'run' }])
  })
})

test('a tool switched during the claim is delivered as the fence read it, on the same claim, without refusing the run', async () => {
  for (const [exported, locked] of [[[], ['delete_docs']], [['delete_docs'], []]] as const) {
    const probe = fixture()
    const server = { id: 'fixture-mcp', ownerId: 'member', revision: 7, grantId: null }
    const executionIdentity = localExecutionIdentity(workspaceId)
    executionIdentity.resourceBindings.push({ kind: 'mcp', id: server.id, ownerId: server.ownerId, access: 'owner', revision: '7', workspaceId })
    Object.assign(probe.run, { agentDefinition: { harness: 'codex', credits, executionIdentity, customMcp: { workspaceId, servers: [server] } } })
    probe.taskMcpToolFilter = true
    probe.nativeMcpServers = [{ name: 'mcp_fixturemcp', transport: 'http', url: 'https://mcp.example.invalid', headers: {}, disabledTools: [...exported] }]
    ;(probe as typeof probe & { lockedSwitches?: Record<string, string[]> }).lockedSwitches = { [server.id]: [...locked] }
    const response = await claim(probe)
    assert.equal(response.status, 200)
    // The fence checked the authority the assignment returned (compared by value: its servers and
    // grants), and the lists the fence read under lock, not the export's, reach the daemon.
    const seen = probe as typeof probe & { mcpAssigned?: { servers: typeof server[] }; fenceAuthorities?: { servers: typeof server[] }[] }
    assert.ok(seen.mcpAssigned)
    assert.deepEqual(seen.fenceAuthorities, [seen.mcpAssigned])
    assert.deepEqual(seen.fenceAuthorities?.[0].servers, [server])
    assert.deepEqual((await response.json()).mcp.servers, [{ ...probe.nativeMcpServers[0], disabledTools: [...locked] }])
    assert.equal(probe.run.status, 'preparing')
    assert.equal(probe.run.stopReason, null)
  }
})

test('a tool disabled during the claim for a daemon that cannot filter tools ends the claim as MCP unavailable', async () => {
  const probe = fixture()
  const server = { id: 'fixture-mcp', ownerId: 'member', revision: 7, grantId: null }
  const executionIdentity = localExecutionIdentity(workspaceId)
  executionIdentity.resourceBindings.push({ kind: 'mcp', id: server.id, ownerId: server.ownerId, access: 'owner', revision: '7', workspaceId })
  Object.assign(probe.run, { agentDefinition: { harness: 'codex', credits, executionIdentity, customMcp: { workspaceId, servers: [server] } } })
  probe.nativeMcpServers = [{ name: 'mcp_fixturemcp', transport: 'http', url: 'https://mcp.example.invalid', headers: {} }]
  ;(probe as typeof probe & { lockedSwitches?: Record<string, string[]> }).lockedSwitches = { [server.id]: ['delete_docs'] }
  const response = await claim(probe)
  assert.equal(response.status, 409)
  assert.deepEqual(await response.json(), { error: 'MCP configuration unavailable.', code: 'mcpUnavailable' })
  assert.equal(probe.run.status, 'failed')
})

function validCheckpoint(): RunCheckpoint {
  return {baseCommit:'a'.repeat(40),patch:gzipSync(Buffer.alloc(0)).toString('base64'),files:0,takenAt:new Date().toISOString()}
}

test('historical question retries stop before publication, leases or worker credentials',async()=>{
  const probe=fixture();probe.run.retryOf='strict-question-parent';probe.questionRetryBlocked=true
  const response=await claim(probe,['question-retry'])
  assert.deepEqual(probe.endedRuns, [{ ownerId: 'member', runId: 'run' }])
  assert.equal(response.status,409)
  assert.equal(probe.run.status,'failed');assert.equal(probe.run.stopReason,'blocked')
  assert.equal(probe.run.leaseExpiresAt,null)
  const body=await response.json()
  for(const field of ['prompt','mcp','skills','skillReceipt'])assert.equal(Object.hasOwn(body,field),false)
})

test('unmanaged claims check both stored Bot and task workspace model limits before leases or credentials',async()=>{
  const probe=fixture()
  probe.device.harnesses = [{ harness: 'cursor', installed: true, toolApproval: false }]
  Object.assign(probe.run, { agentDefinition: { harness: 'cursor' } })
  probe.cliPolicy.workspaceIds=['bot-workspace','task-workspace']
  Object.assign(probe,{modelAdmissionDeniedWorkspace:'task-workspace'})
  const response=await claim(probe,['skill-preflight','policy','model-admission','model-admission'])
  assert.equal(response.status,409)
  assert.deepEqual(await response.json(), { error: 'modelRouteDenied', code: 'modelRouteDenied' })
  assert.equal(probe.run.status, 'failed')
  assert.equal(probe.run.stopReason, 'blocked')
  assert.deepEqual(probe.endedRuns, [{ ownerId: 'member', runId: 'run' }])
  assert.equal(probe.run.leaseExpiresAt,null)
  assert.deepEqual((probe as typeof probe & {modelAdmissionScopes:unknown[]}).modelAdmissionScopes,[
    {workspaceId:'bot-workspace',ownerId:'member'},{workspaceId:'task-workspace',ownerId:'member'},
  ])
  assert.deepEqual(probe.modelAdmissionCalls, probe.cliPolicy.workspaceIds.map(workspaceId => ({scope:{workspaceId,ownerId:'member'},model:'native-default'})))
})

for (const source of ['apiKey', 'credits'] as const) test(`a frozen ${source} claim checks its LiteLLM route in every affected workspace before leasing`, async t => {
  claimEnvironment(t, { MIKKA_LITELLM_URL: 'https://models.example.test/v1', MIKKA_LITELLM_MASTER_KEY: 'synthetic-claim-only' })
  const probe = fixture()
  probe.cliPolicy.workspaceIds = ['bot-workspace', 'task-workspace']
  Object.assign(probe, { modelAdmissionDeniedWorkspace: 'task-workspace' })
  Object.assign(probe.run, { agentDefinition: { harness: 'codex', model: 'stale-model',
    [source]: source === 'apiKey' ? { keyId: 'fixture-key', model: 'frozen-model' } : { model: 'frozen-model' } } })
  const response = await claim(probe, ['skill-preflight', 'policy', 'model-admission', 'model-admission'])
  assert.equal(response.status, 409)
  assert.deepEqual(await response.json(), { error: 'modelRouteDenied', code: 'modelRouteDenied' })
  assert.equal(probe.run.status, 'failed')
  assert.equal(probe.run.stopReason, 'blocked')
  assert.deepEqual(probe.endedRuns, [{ ownerId: 'member', runId: 'run' }])
  assert.equal(probe.run.leaseExpiresAt, null)
  assert.deepEqual((probe as typeof probe & { liteLLMAdmissionCalls: unknown[] }).liteLLMAdmissionCalls,
    probe.cliPolicy.workspaceIds.map(workspaceId => ({ scope: { workspaceId, ownerId: 'member' }, model: 'frozen-model', endpoint: 'https://models.example.test/v1' })))
})

test('ordinary retries retain the normal claim path after question lineage validation',async()=>{
  const probe=fixture();probe.run.retryOf='ordinary-parent'
  probe.checkpoint=validCheckpoint()
  const response=await claim(probe,['question-retry', 'checkpoint', ...preparedClaim])
  assert.equal(response.status,200)
  assert.equal(probe.run.status,'preparing')
  assert.equal((await response.json()).continuesRunId,'ordinary-parent')
})

test('a local HTTP gateway claim tells an older daemon to upgrade before leasing the run', async () => {
  const probe = fixture(), savedOrigin = process.env.BETTER_AUTH_URL
  Object.assign(probe.run, { agentDefinition: { harness: 'codex', apiKey: { keyId: '53100000-0000-4000-8000-000000000004', model: 'key-model' } } })
  probe.loopback = true
  try {
    process.env.BETTER_AUTH_URL = 'http://127.0.0.1'
    const response = await claim(probe, ['skill-preflight'])
    assert.equal(response.status, 409)
    assert.equal((await response.json()).code, 'daemonUpgradeRequired')
    assert.equal(probe.run.status, 'queued')
    assert.equal(probe.run.leaseExpiresAt, null)
  } finally { if (savedOrigin === undefined) delete process.env.BETTER_AUTH_URL; else process.env.BETTER_AUTH_URL = savedOrigin }
})

test('every github.com run of a connected owner gets the owner credential endpoint, read-only and plan runs included', async () => {
  overrideDeploymentSwitch('personalMailbox', false)
  overrideDeploymentSwitch('byos', true)
  try { for (const variant of ['implement', 'plan', 'readOnly', 'legacy', 'draft'] as const) {
    const probe = fixture()
    probe.customBranchCapability = variant !== 'legacy'
    Object.assign(probe.publication, { pushBranch: 'team/changes/mik-42', defaultDraft: variant === 'draft' })
    probe.publication.policy.permissions.git_push = 'allow'
    if (variant === 'plan') { probe.run.kind = 'plan'; probe.assignment = assignment(true) }
    if (variant === 'readOnly') Object.assign(probe.run, { agentDefinition: { harness: 'codex', credits, readOnly: true } })
    Object.assign(probe.cliPolicy.policy.permissions, { git_push: 'deny', network: 'deny', install_dependency: 'deny' })
    probe.cliPolicy.policy.networkAllow = ['cli-policy.invalid']
    const response = await claim(probe, variant === 'readOnly' ? ['skill-preflight','policy','secrets','claim','skill-claim','benchmark-claim','token','settings'] : undefined)
    assert.equal(response.status, 200, variant)
    const body = await response.clone().json()
    assert.ok(body.mcp, JSON.stringify(Object.keys(body)))
    assert.equal(body.github?.endpoint, body.mcp.url.replace(/\/api\/mcp\/?$/, '/api/runs/github-token'), variant)
    assert.equal(body.github?.repository, 'synthetic/claim-fixture', variant)
    assert.equal(Object.hasOwn(body.github, 'token'), false, 'legacy daemons keep their original strict response schema')
    assert.equal(body.github?.branch, variant === 'implement' ? 'team/changes/mik-42' : undefined, variant)
    assert.equal(body.pushBranch, variant === 'readOnly' ? undefined : 'team/changes/mik-42', variant)
    assert.equal(body.policy.permissions.git_push, variant === 'readOnly' ? 'deny' : 'allow')
    assert.equal(body.defaultDraft, undefined)
    assert.equal(body.policyRevision, probe.cliPolicy.revision)
    assert.equal(body.policy.permissions.network, 'deny')
    assert.equal(body.policy.permissions.install_dependency, 'deny')
    assert.deepEqual(body.policy.networkAllow, ['cli-policy.invalid'])
    assert.deepEqual((probe as unknown as { githubLookups: string[] }).githubLookups, ['member'], 'only the run owner\'s connection is looked up')
    assert.deepEqual(probe.cloudGitHubLookups, ['member'])
    assert.deepEqual(probe.localBindingLookups, [], 'native CLI runs must not select a current subscription')
    if (variant === 'legacy') {
      const { HttpServerLink } = await import(new URL('../packages/daemon/test/fixtures/released-0.0.456/http-link.js', import.meta.url).href)
      const released = new HttpServerLink('https://example.test', async () => response)
      const decoded = await released.claimRun('device', 'run')
      assert.equal(decoded.pushBranch, 'team/changes/mik-42')
      assert.deepEqual(decoded.github, { endpoint: body.github.endpoint, repository: 'synthetic/claim-fixture' })
    }
  } } finally { overrideDeploymentSwitch('personalMailbox', undefined); overrideDeploymentSwitch('byos', undefined) }
})

test('an owner without a GitHub connection gets no credential endpoint', async () => {
  const probe = fixture()
  Object.assign(probe, { githubAccountId: null })
  const response = await claim(probe)
  assert.equal(response.status, 200)
  assert.equal(Object.hasOwn(await response.json(), 'github'), false)
})

test('a capable daemon receives the owner GitHub credential once even without optional MCP provisioning', async () => {
  for (const tokenError of [false, true]) {
    const probe = fixture()
    probe.credentialCapability = true
    probe.tokenError = tokenError
    const response = await claim(probe)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    const body = await response.json()
    assert.equal(body.github.token, 'fixture-claim-github-token')
    assert.equal(body.github.expiresAt, '2030-01-01T00:00:00.000Z')
    // MCP uses the configured service origin; a refused optional token falls
    // back to this claim's request URL. Neither expectation comes from body.
    const endpointOrigin = tokenError ? claimRequestURL : resolveAppOrigin(process.env) || claimRequestURL
    assert.equal(body.github.endpoint, new URL(withBasePath('/api/runs/github-token'), endpointOrigin).toString())
    assert.equal(Boolean(body.mcp), !tokenError, 'only the intentional token failure omits optional MCP')
    assert.deepEqual(probe.mailboxLookups, tokenError ? [] : [['member', 'run']])
    assert.deepEqual(probe.appToolkitLookups, tokenError ? [] : [['member', null]])
    assert.deepEqual(probe.credentialOwners, ['member'])
    assert.deepEqual(probe.cloudGitHubCredentials, [['member', probe.repo.repoPath]], 'the existing selector receives the exact Run repository before the OAuth fallback')
    assert.equal((probe.run as typeof probe.run & { machineAuthority: boolean }).machineAuthority, true)
  }
})

test('a read-only local claim delivers the connected GitHub credential without a push branch', async () => {
  for (const connected of [false, true]) {
    const probe = fixture()
    probe.credentialCapability = true
    Object.assign(probe.run, { agentDefinition: { harness: 'codex', credits, readOnly: true } })
    if (!connected) Object.assign(probe, { githubAccountId: null })
    const response = await claim(probe, preparedClaim.filter(step => step !== 'publication'))
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.policy.readOnly, true)
    assert.equal(body.policy.permissions.git_push, 'deny')
    assert.equal(body.pushBranch, undefined)
    assert.equal(body.github?.branch, undefined)
    assert.equal(body.github?.repository, connected ? 'synthetic/claim-fixture' : undefined)
    assert.equal(body.github?.token, connected ? 'fixture-claim-github-token' : undefined)
    assert.equal(body.mcp.token, 'synthetic-only')
    assert.deepEqual(probe.credentialOwners, connected ? ['member'] : [])
    if (!connected) assert.equal(body.github, undefined)
  }
})

test('a stop during credential preparation suppresses every prepared secret and prompt', async () => {
  const probe = fixture()
  probe.credentialCapability = true
  probe.beforeCredential = async () => { probe.run.stopRequestedAt = new Date() }
  const response = await claim(probe)
  assert.equal(response.status, 409)
  assert.doesNotMatch(await response.text(), /fixture-claim-github-token|private claim instructions|subscriptionLease/)
  assert.deepEqual(probe.credentialOwners, ['member'])
})

test('credential failure ends only its own preparing lease without exposing diagnostics', async () => {
  for (const replaced of [false, true]) {
    const probe = fixture()
    probe.credentialCapability = true
    probe.credentialFailure = new Error('private-provider-credential-detail')
    if (replaced) probe.beforeCredential = async () => { probe.run.leaseExpiresAt = new Date('2099-01-01') }
    const response = await claim(probe)
    assert.equal(response.status, 409)
    assert.equal(probe.run.status, replaced ? 'preparing' : 'failed')
    assert.equal(probe.run.stopReason, replaced ? null : 'blocked')
    assert.deepEqual(probe.endedRuns, replaced ? [] : [{ ownerId: 'member', runId: 'run' }])
    const scheduled = (probe as typeof probe & { scheduledAfter?: unknown[] }).scheduledAfter ?? []
    assert.equal(scheduled.length > 0, !replaced, 'only a committed failure registers live invalidation')
    assert.doesNotMatch(await response.text(), /private-provider|fixture-claim|prompt|subscriptionLease/)
  }
})

test('known unavailable or stale recovery blocks before leases, worker credentials or an old-client assignment', async () => {
  for (const unavailable of [true, false]) {
    const probe=fixture();probe.run.retryOf='lost-parent'
    probe.lost={deviceRepoId:'repo',deviceId:'device',sessionId:'old-machine-session',agentId:'agent',agentDefinition:null}
    probe.checkpoint={baseCommit:'a'.repeat(40),patch:'synthetic-empty-snapshot',files:1,
      takenAt:new Date(Date.now()-(unavailable ? 0 : 31*60_000)).toISOString(),
      ...(unavailable ? {unavailableReason:'too_large' as const} : {})}
    const response=await claim(probe,['question-retry','checkpoint','blocked-recovery'])
    assert.equal(response.status,409)
    assert.equal(probe.run.status,'stopped')
    assert.equal(probe.run.leaseExpiresAt,null)
    const body=await response.json()
    assert.equal(body.code,'checkpointRecoveryUnavailable')
    for(const field of ['resumeFrom','prompt','mcp','github'])assert.equal(Object.hasOwn(body,field),false)
  }
})

test('a missing source definition prevents session reuse even on the original device', async () => {
  for(const sameDevice of [true,false]) {
    const probe=fixture();probe.run.retryOf='lost-parent'
    probe.checkpoint=validCheckpoint()
    probe.lost={deviceRepoId:'repo',deviceId:sameDevice ? 'device' : 'old-device',sessionId:'old-machine-session',agentId:'agent',agentDefinition:null}
    const response=await claim(probe,['question-retry', 'checkpoint', ...preparedClaim])
    assert.equal(response.status,200)
    const body=await response.json()
    assert.equal(body.continuesRunId,'lost-parent')
    assert.equal(body.resumeSessionId,undefined)
    assert.deepEqual(body.resumeFrom,probe.checkpoint)
    assert.equal(body.requireWorktreeContinuation,undefined)
  }
})

test('native continuity requires the same admitted Worker, model and account', () => {
  const scope = { ownerId: 'member', workspaceId }
  const common = { harness: 'codex' as const, model: 'gpt-5', instructions: 'Work on this task', prompt: 'Update the docs', parent: null, executionId: null }
  const subscription = (id: string) => freezeWorkerDefinition({ ...common, subscription: { id, modelId: common.model, route: 'codex_cli' },
    agentProfile: builtinAgentProfileSelection(scope, { id, harness: 'codex', model: common.model, source: { kind: 'subscription', connectionId: id } }) })
  const key = (keyId: string, model = 'gpt-5') => freezeWorkerDefinition({ ...common, model, apiKey: { keyId, model },
    agentProfile: builtinAgentProfileSelection(scope, { id: keyId, harness: 'codex', model, source: { kind: 'api_key', keyId } }) })
  const first = randomUUID(), second = randomUUID()
  const model = 'openai/gpt-5'
  const accounts = [subscription(first), subscription(second), key(first), key(second),
    freezeWorkerDefinition({ ...common, model, credits: { model },
      agentProfile: builtinAgentProfileSelection(scope, { id: 'paid', harness: 'codex', model, source: { kind: 'credits' } }) })]
  for (const harness of ['codex', 'claude_code'] as const) {
    const unbound = freezeWorkerDefinition({ ...common, harness, apiKey: { keyId: first, model: common.model } })
    assert.equal(profileNativeSessionMatches(unbound, structuredClone(unbound)), false)
    assert.equal(profileNativeSessionMatches(unbound, key(first)), false)
  }
  const ambiguous = { ...key(first), subscription: subscription(second).subscription }
  const blank = { ...key(first), apiKey: { keyId: ' ', model: 'gpt-5' } }
  for (const invalid of [ambiguous, blank]) assert.equal(profileNativeSessionMatches(invalid, structuredClone(invalid)), false)
  for (const source of accounts) {
    assert.equal(profileNativeSessionMatches(source, null), false)
    for (const target of accounts) assert.equal(profileNativeSessionMatches(source, structuredClone(target)), source === target)
  }
  assert.equal(profileNativeSessionMatches(key(first), key(first, 'gpt-5-mini')), false)
  const foreign = key(first)
  foreign.agentProfile!.scope = { ...scope, workspaceId: randomUUID() }
  assert.equal(profileNativeSessionMatches(key(first), foreign), false)
})

test('a device and harness alone never prove who owns the previous native session', async () => {
  for (const retry of [true, false]) {
    const probe = fixture()
    Object.assign(probe.run, retry ? { retryOf: 'parent' } : { continuesRunId: 'parent' })
    if (retry) probe.checkpoint = validCheckpoint()
    probe.lost = { deviceRepoId: 'repo', deviceId: 'device', sessionId: 'unbound-session', agentId: 'agent',
      baseBranch: probe.run.baseBranch, agentDefinition: { harness: 'codex' } }
    const response = await claim(probe, retry ? ['question-retry', 'checkpoint', ...preparedClaim] : preparedClaim)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.continuesRunId, 'parent')
    assert.equal(body.resumeSessionId, undefined)
  }
})

test('a changed subscription keeps the parent work but starts a fresh native session', async t => {
  claimEnvironment(t, { MIKKA_BYOS_ENABLED: '1' })
  for (const retry of [true, false]) for (const sameAccount of [true, false]) {
    const probe = fixture()
    const binding = frozenSubscription(probe)
    Object.assign(probe.run, retry ? { retryOf: 'parent' } : { continuesRunId: 'parent' })
    if (retry) probe.checkpoint = validCheckpoint()
    const { agentProfile } = (probe.run as typeof probe.run & { agentDefinition: ReturnType<typeof freezeWorkerDefinition> }).agentDefinition
    const previous = { harness: 'codex' as const, model: binding.modelId, agentProfile,
      subscription: { bindingId: sameAccount ? binding.id : randomUUID(), modelId: binding.modelId, route: binding.route } }
    probe.lost = { deviceRepoId: 'repo', deviceId: 'device', sessionId: 'previous-session', agentId: 'agent', baseBranch: probe.run.baseBranch, agentDefinition: previous }
    const response = await claim(probe, retry ? ['question-retry', 'checkpoint', ...preparedLocalSubscription] : preparedLocalSubscription)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.subscriptionBinding.bindingId, binding.id)
    assert.equal(body.continuesRunId, 'parent')
    assert.equal(body.resumeSessionId, sameAccount ? 'previous-session' : undefined)
    assert.equal(body.threadId, probe.run.threadId)
    if (retry) assert.deepEqual(body.resumeFrom, probe.checkpoint)
  }
})

test('retry preserves the full frozen request and adds exactly one block only to fresh input', async () => {
  for (const scenario of ['fresh', 'no capability', 'missing', 'tampered', 'no room'] as const) {
    const probe = fixture()
    probe.run.retryOf = 'lost-parent'
    probe.checkpoint = validCheckpoint()
    probe.lost = { deviceRepoId: 'repo', deviceId: 'device', sessionId: 'original-session', agentId: 'agent', agentDefinition: null }
    probe.inputCapability = scenario !== 'no capability'
    const ending = '\n\n## This run is a retry\n必须保留🧪'
    const input = { prompt: 'x'.repeat(100_000 - ending.length) + ending,
      inputContext: Array.from({ length: runInputBlockLimit - Number(scenario !== 'no room') }, (_, i) => ({ kind: 'message', text: String(i) })) }
    const hash = digest(input)
    if (scenario === 'tampered') input.prompt = 'Untrusted replacement'
    Object.assign(probe, { input: scenario === 'missing' ? undefined : input, inputEvent: factoryEventId('worker-input', probe.assignment!.taskId + ':' + hash) })
    Object.assign(probe.run, { agentDefinition: { harness: 'codex', apiKey: boundKey(probe), inputDigest: hash } })
    const response = await claim(probe, ['question-retry', 'checkpoint', ...(scenario === 'fresh' ? preparedClaim : preparedClaim.slice(0, 4))])
    const body = await response.json()
    if (scenario !== 'fresh') {
      assert.equal(response.status, 409, scenario)
      assert.equal(probe.run.status, 'queued')
      assert.equal(probe.run.leaseExpiresAt, null)
      for (const field of ['inputContext', 'prompt', 'modelCredential', 'mcp']) assert.equal(Object.hasOwn(body, field), false)
      continue
    }
    assert.equal(response.status, 200)
    assert.equal(body.resumeSessionId, undefined)
    assert.equal(body.prompt, input.prompt)
    assert.deepEqual(body.inputContext, [...input.inputContext, { kind: 'recovery', text: body.followUp }])
    assert.ok(!body.followUp.includes(ending))
  }
})

test('a strict same-Agent continuation can use its original worktree without a usable checkpoint',async()=>{
  for(const snapshot of ['missing','stale','unavailable'] as const) {
    const probe=fixture();probe.run.retryOf='lost-parent';probe.strictRecovery=true
    Object.assign(probe.run, { agentDefinition: keyWorker(probe) })
    probe.lost={deviceRepoId:'repo',deviceId:'device',sessionId:'original-session',agentId:'agent',agentDefinition:keyWorker(probe)}
    if(snapshot!=='missing')probe.checkpoint={...validCheckpoint(),...(snapshot==='stale' ? {takenAt:new Date(Date.now()-31*60_000).toISOString()} : {unavailableReason:'too_large' as const})}
    const response=await claim(probe,['question-retry', 'checkpoint', ...preparedClaim])
    assert.equal(response.status,200)
    const body=await response.json()
    assert.equal(body.requireWorktreeContinuation,true)
    assert.equal(body.continuesRunId,'lost-parent')
    assert.equal(body.resumeSessionId,'original-session')
    assert.equal(body.prompt, probe.run.prompt)
    assert.match(body.followUp, /machine disconnected/)
    assert.deepEqual(body.inputContext, [{ kind: 'recovery', text: body.followUp }])
    assert.equal(body.resumeFrom,undefined)
  }
})

test('a retry can use only the original Agent, checkout and harness for a native session',async()=>{
  for(const source of [
    {agentId:'agent',agentDefinition:{harness:'codex' as const},resumes:true},
    {agentId:'agent',agentDefinition:{harness:'claude_code' as const},resumes:false},
    {agentId:'other-agent',agentDefinition:{harness:'codex' as const},resumes:false},
    {agentId:'agent',deviceRepoId:'another-checkout',agentDefinition:{harness:'codex' as const},resumes:false},
    {agentId:'other-agent',agentDefinition:null,resumes:false},
    {agentId:'agent',agentDefinition:{},resumes:false},
  ]) {
    const probe=fixture();probe.run.retryOf='lost-parent';probe.checkpoint=validCheckpoint()
    const worker = keyWorker(probe)
    Object.assign(probe.run, { agentDefinition: worker })
    probe.lost={deviceRepoId:source.deviceRepoId??'repo',deviceId:'device',sessionId:'source-session',agentId:source.agentId,
      agentDefinition:source.agentDefinition && { ...worker, harness:source.agentDefinition.harness }}
    const response=await claim(probe,['question-retry', 'checkpoint', ...preparedClaim])
    assert.equal(response.status,200)
    const body=await response.json()
    assert.equal(body.harness,'codex')
    assert.equal(body.resumeSessionId,source.resumes ? 'source-session' : undefined,JSON.stringify(source))
    assert.equal(body.continuesRunId,'lost-parent')
    assert.deepEqual(body.resumeFrom,probe.checkpoint,'a different harness can continue from the worktree snapshot without reusing the native session')
  }
})

test('a missing snapshot blocks cross-device recovery and legacy clients before issuing a lease or token',async()=>{
  for(const [sameDevice,strictRecovery] of [[false,true],[false,false],[true,false]]) {
    const probe=fixture();probe.run.retryOf='lost-parent';probe.strictRecovery=strictRecovery
    probe.lost={deviceRepoId:'repo',deviceId:sameDevice ? 'device' : 'old-device',sessionId:'original-session',agentId:'agent',agentDefinition:null}
    const response=await claim(probe,['question-retry','checkpoint','blocked-recovery'])
    assert.equal(response.status,409)
    assert.equal(probe.run.leaseExpiresAt,null)
    assert.equal((await response.json()).code,'checkpointRecoveryUnavailable')
  }
})

test('claim committed before membership revocation cannot return its old prompt when token issuance fails',async()=>{
  const probe=fixture()
  probe.beforeToken=async()=>{
    probe.memberAllowed=false
    probe.tokenError=true
  }
  const response=await claim(probe)
  assert.equal(response.status,409)
  const body=await response.text()
  for(const privateField of ['private claim instructions','prompt','subscriptionBinding','synthetic-only'])assert.equal(body.includes(privateField),false)
  assert.equal(probe.run.status,'preparing')
  assert.ok(probe.run.leaseExpiresAt)
  assert.deepEqual(probe.locks,['workspaces','workspace_members'])
})

test('token provisioning failure alone still permits a currently authorized claim',async()=>{
  const probe=fixture();probe.tokenError=true
  const response=await claim(probe)
  assert.equal(response.status,200)
  const body=await response.json()
  assert.equal(body.prompt,probe.run.prompt);assert.equal(body.mcp,undefined)
  assert.equal(body.policyRevision,probe.cliPolicy.revision)
  assert.equal(body.pushBranch,probe.publication.pushBranch)
  assert.deepEqual(probe.locks,['workspaces','workspace_members','issues','agent_runs'])
})

test('a successful token does not override membership, task tenant or claim lease fences',async()=>{
  for(const change of ['membership','lease','workspace','ownership']){
    const probe=fixture()
    probe.beforeToken=async()=>{
      if(change==='membership')probe.memberAllowed=false
      else if(change==='lease')probe.run.leaseExpiresAt=new Date(Date.now()+600_000)
      else if(change==='workspace')probe.issue.workspaceId='53100000-0000-4000-8000-000000000003'
      else probe.issue.ownershipState='pending'
    }
    const response=await claim(probe)
    assert.equal(response.status,409)
    assert.equal((await response.text()).includes('prompt'),false)
  }
})

test('disabling provider sync preserves an authorized claim in the same task workspace',async()=>{
  const probe=fixture()
  probe.beforeToken=async()=>{probe.issue.linearSyncPolicy='disabled';probe.issue.linearSyncBlocked=true}
  const response=await claim(probe)
  assert.equal(response.status,200)
  assert.equal((await response.json()).prompt,probe.run.prompt)
  assert.equal(probe.issue.workspaceId,workspaceId)
  assert.equal(probe.run.workspaceId,workspaceId)
  assert.deepEqual(probe.locks,['workspaces','workspace_members','issues','agent_runs'])
})

test('an issue cannot dispatch raw display text if the frozen input binding is missing', async () => {
  const probe = fixture()
  Object.assign(probe, { input: undefined })
  const response = await claim(probe, preparedClaim.slice(0, 4))
  assert.equal(response.status, 409)
  assert.equal((await response.json()).code, 'runInvalid')
  assert.equal(probe.run.status, 'queued')
  assert.equal(probe.run.leaseExpiresAt, null)
})

test('the authenticated Worker receives its frozen input independently of display text',async()=>{
  const probe=fixture()
  const input = { prompt: 'Please implement this. 🧪', inputContext: [
    { kind: 'instructions', text: 'Frozen Worker role.' }, { kind: 'task', text: 'Task body.' }, { kind: 'brief', text: 'Approved scope.' },
  ] }
  const hash = digest(input)
  Object.assign(probe.run, { agentDefinition: { harness: 'codex', credits, inputDigest: hash } })
  Object.assign(probe, { input, inputEvent: factoryEventId('worker-input', probe.assignment!.taskId + ':' + hash) })
  const response=await claim(probe)
  assert.equal(response.status,200)
  const body=await response.json()
  assert.equal(body.prompt,input.prompt)
  assert.deepEqual(body.inputContext,input.inputContext)
  assert.ok(!JSON.stringify(body).includes(probe.run.prompt))
})

test('an owner STOP during token preparation fences the response even while its lease remains live',async()=>{
  const probe=fixture()
  probe.beforeToken=async()=>{probe.run.stopRequestedAt=new Date()}
  const response=await claim(probe)
  assert.equal(response.status,409)
  const body=await response.text()
  for(const field of ['private claim instructions','prompt','synthetic-only'])assert.equal(body.includes(field),false)
  assert.equal(probe.run.status,'preparing')
  assert.ok(probe.run.leaseExpiresAt)
  assert.deepEqual(probe.locks,['workspaces','workspace_members','issues','agent_runs'])
})

test('response authorization retries only rolled-back serialization or deadlock failures, with a bound',async()=>{
  for(const code of ['40P01','40001']){
    const probe=fixture()
    probe.transactionErrors.push(new Error('wrapped DB failure',{cause:{code}}))
    assert.equal((await claim(probe)).status,200)
    assert.equal(probe.transactions,2)
  }
  const exhausted=fixture(),deadlock=Object.assign(new Error('synthetic deadlock'),{code:'40P01'})
  exhausted.transactionErrors.push(deadlock,deadlock,deadlock)
  await assert.rejects(claim(exhausted),error=>error===deadlock)
  assert.equal(exhausted.transactions,3)
  const unexpected=fixture(),unknown=new Error('unexpected transaction failure')
  unexpected.transactionErrors.push(unknown)
  await assert.rejects(claim(unexpected),error=>error===unknown)
  assert.equal(unexpected.transactions,1)
})

test('4e3: a cloud claim reads the task secrets (workspace + repo scope) before the claim',async t =>{
  claimEnvironment(t, cloudEnvironment)
  const probe=fixture()
  bindCloud(probe, { route: 'codex_cli', modelId: 'fixture-subscription-model' }, { computerBroker: true })
  const response=await claim(probe,preparedCloudClaim)
  assert.equal(response.status,200)
  assert.deepEqual(probe.subscriptionAdmissionCalls,[{scope:{workspaceId,ownerId:'member'},model:'fixture-subscription-model',route:'codex_cli'}])
})

test('a capable bound cloud daemon receives only its run-bound subscription gateway credential', async t => {
  claimEnvironment(t, cloudEnvironment)
  const probe = fixture()
  probe.credentialCapability = true
  const nativeContext = { route: 'codex_cli', modelId: 'gpt-6-luna', revision: 1, accountId: 'fixture-account', expiresAt: '2030-01-01T00:00:00.000Z' }
  Object.assign(probe, { nativeContext })
  bindCloud(probe, nativeContext)
  const response = await claim(probe, preparedCloudClaim)
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(body.subscriptionContext, nativeContext)
  assert.equal(body.subscriptionLease, undefined)
  assert.equal(body.modelCredential.key, fixtureGatewayToken)
  assert.equal(body.github.token, 'fixture-claim-github-token')
  assert.deepEqual((probe as typeof probe & { nativeRunCalls: string[][] }).nativeRunCalls, [['member', 'device', 'run']])
  assert.equal(probe.nativeContextCalls.length, 1)
  assert.deepEqual(body.modelCredential, { kind: 'provider', protocol: 'openai', key: fixtureGatewayToken, baseUrl: new URL(withBasePath('/api/model-gateway/openai/v1'), 'https://127.0.0.1').href })
  assert.deepEqual(probe.subscriptionGatewayGrants, [{ runId: 'run', ownerId: 'member', workspaceId, harness: 'codex', model: 'gpt-6-luna', source: { kind: 'subscription', deviceId: 'device' } }])
})

test('a cloud subscription requires gateway and credential support before leasing a run', async t => {
  claimEnvironment(t, cloudEnvironment)
  for (const missing of ['gateway', 'credentials'] as const) {
    const probe = fixture()
    probe.subscriptionGatewayCapability = missing !== 'gateway'
    probe.withoutSubscriptionCredentialCapability = missing === 'credentials'
    bindCloud(probe)
    const response = await claim(probe, ['skill-preflight', 'daemon-upgrade'])
    assert.equal(response.status, 409)
    assert.equal((await response.clone().json()).code, 'daemonUpgradeRequired')
    const { HttpServerLink } = await import(new URL('../packages/daemon/test/fixtures/released-0.0.456/http-link.js', import.meta.url).href)
    const released = new HttpServerLink('https://example.test', async () => response)
    await assert.rejects(released.claimRun('device', 'run'), { upgradeRequired: true, latest: '0.0.1' })
    assert.equal(probe.run.status, 'failed')
    assert.equal(probe.run.leaseExpiresAt, null)
    assert.deepEqual(probe.nativeContextCalls, [])
    assert.deepEqual(probe.subscriptionGatewayGrants, [])
  }
})

test('a portable restore fences subscription gateway credentials until its receipt is safe to deliver', async t => {
  claimEnvironment(t, cloudEnvironment)
  const receipt = { size: 1024, sha256: '1'.repeat(64), headSha: '2'.repeat(40) }
  for (const scenario of ['restoring', 'old-daemon', 'ready'] as const) {
    const probe = fixture()
    const ready = scenario === 'ready'
    probe.portableMachine = { receipt, restorePending: scenario === 'restoring' }
    probe.portableWorkspaceCapability = scenario !== 'old-daemon'
    bindCloud(probe)
    const response = await claim(probe, ['skill-preflight', 'policy', 'model-admission', 'secrets',
      ...(ready ? ['claim', 'skill-claim', 'benchmark-claim', 'token', 'settings'] : [])])
    assert.equal(response.status, ready ? 200 : 409, scenario)
    assert.deepEqual(probe.portableOperations, ['lock-run', 'lock-machine', ...(ready ? ['writer-ready'] : [])])
    assert.equal(probe.subscriptionGatewayGrants.length, ready ? 1 : 0)
    const body = await response.json()
    if (ready) {
      assert.deepEqual(body.portableTaskWorkspace, receipt)
      assert.equal(body.subscriptionContext.modelId, 'gpt-6-luna')
      assert.equal(body.modelCredential.key, fixtureGatewayToken)
    } else {
      assert.equal(probe.run.leaseExpiresAt, null)
      assert.equal(body.modelCredential, undefined)
    }
  }
})

test('a capable cloud claim pins the full Claude model and issues Anthropic gateway credentials', async t => {
  claimEnvironment(t, cloudEnvironment)
  const probe = fixture()
  probe.credentialCapability = true
  probe.agent.harness = 'claude_code'
  const nativeContext = { route: 'claude_code_cli', modelId: 'claude-haiku-5-5', revision: 1, accountId: 'fixture-account',
    expiresAt: '2030-01-01T00:00:00.000Z' }
  Object.assign(probe, { nativeContext })
  bindCloud(probe, nativeContext, { subscriptionModelCatalogue: true })
  const response = await claim(probe, preparedCloudClaim)
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(body.subscriptionContext, nativeContext)
  assert.equal(body.subscriptionLease, undefined)
  assert.deepEqual(body.modelCredential, { kind: 'provider', protocol: 'anthropic', key: fixtureGatewayToken, baseUrl: new URL(withBasePath('/api/model-gateway/anthropic'), 'https://127.0.0.1').href })
  assert.equal(probe.nativeContextCalls.length, 1)
})

test('a setup stored unapproved reaches the daemon approved, for released daemons that skip unapproved recipes', async t => {
  claimEnvironment(t, { MIKKA_CLOUD_COMPUTER_TASKS: '1' })
  overrideDeploymentSwitch('byos', true)
  t.after(() => overrideDeploymentSwitch('byos', undefined))
  const probe = fixture()
  const { snapshot, definition } = selectEnvironment(probe, 'cloud')
  const stored = { copyFiles: ['config/example.json'], command: 'pnpm install --frozen-lockfile', approved: false }
  snapshot.environment!.setup = { ...stored }
  const frozen = structuredClone(definition)
  probe.environmentCapability = '1'
  probe.initialRepositoryCapability = true
  Object.assign(probe, { repositorySettings: { setup: { ...stored, command: 'npm ci' }, networkAllow: null } })
  const response = await claim(probe, ['skill-preflight', 'policy', 'model-admission', 'environment-secrets', 'claim', 'skill-claim', 'benchmark-claim', 'token', 'settings', 'environment-snapshot'])
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(body.repo.setup, { ...stored, command: 'npm ci', approved: true }, 'the repository recipe is sent approved')
  assert.deepEqual(body.projectEnvironment.setup, { ...stored, approved: true }, 'the Environment recipe is sent approved')
  assert.deepEqual(definition.projectExecution, frozen.projectExecution, 'claim never rewrites the stored recipe')
})

test('URL repository settings reach local and cloud claims; an explicit clear suppresses legacy cloud verification', async t => {
  claimEnvironment(t, cloudEnvironment)
  for (const cloud of [false, true]) {
    process.env.MIKKA_BYOS_ENABLED = cloud ? '1' : '0'
    for (const settings of [{ verifyCommand: 'pnpm verify' }, { verifyCommand: null }, null]) {
      const probe = fixture()
      Object.assign(probe, { repositorySettings: settings })
      Object.assign(probe.repo, { verifyCommand: 'legacy cloud command' })
      if (cloud) {
        bindCloud(probe, { route: 'codex_cli', modelId: 'fixture-subscription-model' }, { computerBroker: true })
      }
      const response = await claim(probe, cloud ? preparedCloudClaim : preparedClaim)
      assert.equal(response.status, 200)
      const body = await response.json()
      assert.equal(body.verifyCommand, settings ? settings.verifyCommand ?? undefined : cloud ? 'legacy cloud command' : undefined)
      assert.deepEqual((probe as typeof probe & { settingsReads: unknown[][] }).settingsReads, [['member', probe.repo.remoteUrl]])
    }
  }
  const probe = fixture()
  bindCloud(probe, { route: 'codex_cli', modelId: 'fixture-subscription-model' }, { computerBroker: true })
  Object.assign(probe.repo, { remoteUrl: null, verifyCommand: 'private workspace command' })
  const response = await claim(probe, ['skill-preflight', 'policy', 'model-admission', 'secrets', 'claim', 'skill-claim', 'benchmark-claim', 'token'])
  assert.equal(response.status, 200)
  assert.equal((await response.json()).verifyCommand, 'private workspace command')
})


test('platform cloud claims inject the configured secret assignment with BYO off; an empty assignment stays omitted',async t =>{
  claimEnvironment(t, { ...cloudEnvironment, MIKKA_BYO_E2B_KEY: '0', WORKSPACE_SECRETS_KEY: '1'.repeat(64) })
  for(const configured of [true,false]) {
    const probe=fixture()
    const injection=configured ? {env:{TASK_SECRET:'synthetic-task-value',TASK_MODE:'fixture'},secretNames:['TASK_SECRET']} : {env:{},secretNames:[]}
    if(!configured)delete process.env.WORKSPACE_SECRETS_KEY
    Object.assign(probe, { secretInjection: injection })
    bindCloud(probe, { route: 'codex_cli', modelId: 'fixture-subscription-model' }, { computerBroker: true })
    const response=await claim(probe,preparedCloudClaim)
    assert.equal(response.status,200)
    assert.deepEqual(probe.subscriptionAdmissionCalls,[{scope:{workspaceId,ownerId:'member'},model:'fixture-subscription-model',route:'codex_cli'}])
    const body=await response.json()
    assert.deepEqual(body.taskEnv,configured ? injection.env : undefined)
    assert.deepEqual(body.taskSecretNames,configured ? injection.secretNames : undefined)
    // The run owner's own secrets join the workspace's (decision 2026-11-02-2120): the claim passes run.userId.
    assert.deepEqual((probe as typeof probe & {secretReads:unknown[][]}).secretReads.map(args=>[args[0],args[1],args[4]]),[[workspaceId,'synthetic/claim-fixture',probe.run.userId]])
  }
  for(const denial of ['authentication','device-scope','workspace-scope'] as const) {
    const probe=fixture()
    Object.assign(probe,{caller:denial==='authentication' ? null : {userId:'member',scopeDeviceId:denial==='device-scope' ? 'foreign-device' : 'device',scopeWorkspaceId:'foreign-workspace'},cloud:{subscription:{id:'binding',consumerId:'agent',workspaceId,route:'codex_cli',modelId:'fixture-subscription-model'}},secretInjection:{env:{TASK_SECRET:'must-not-leave'},secretNames:['TASK_SECRET']}})
    Object.assign(probe.device,{kind:'cloud',harnesses:[{harness:'codex',installed:true,toolApproval:true,computerBroker:true,subscriptionBroker:true}]})
    // The persisted ownership gate rejects a conflicting caller before policy or Secret preparation.
    const response=await claim(probe,[],denial==='workspace-scope')
    assert.equal(response.status,denial==='authentication' ? 401 : denial==='device-scope' ? 404 : 409)
    assert.equal((await response.text()).includes('must-not-leave'),false)
    assert.ok(!probe.preparation.includes('secrets'))
    assert.equal(probe.run.status,'queued')
    assert.equal(probe.run.leaseExpiresAt,null)
    assert.deepEqual(probe.secretReads,[])
    assert.deepEqual(probe.secretSnapshotReads,[])
    assert.deepEqual(probe.credentialOwners,[])
    assert.deepEqual(probe.nativeContextCalls,[])
  }
})

test('managed policy rejects an incapable worker before publication, claims or credentials',async()=>{
  for(const capability of [undefined,'2']) {
    const probe=fixture();probe.cliPolicy.policySnapshotRequired=true;probe.policyCapability=capability
    const response=await claim(probe,['skill-preflight','policy'])
    assert.equal(response.status,409);assert.equal(probe.run.status,'queued');assert.equal(probe.run.leaseExpiresAt,null)
    assert.equal((await response.json()).code,'policyConsumerUpgradeRequired')
  }
})
test('capable workers receive the signed final composed policy, not the earlier CLI layer',async()=>{
  const before=process.env.BETTER_AUTH_SECRET;process.env.BETTER_AUTH_SECRET='isolated-claim-policy-signing-fixture-only'
  try {
    const probe=fixture();probe.policyCapability='1';probe.cliPolicy.policySnapshotRequired=true
    probe.publication.policy.permissions.git_push='deny'
    const response=await claim(probe),body=await response.json();assert.equal(response.status,200)
    const context=policyDistributionContext('https://127.0.0.1/mikka','member','device','run',probe.cliPolicy)
    const verified=verifyPolicySnapshot(body.policySnapshot,context,{runId:'run',deviceId:'device',revision:body.policyRevision,policy:body.policy})
    assert.equal(verified.payload.policy.permissions.git_push,'deny')
    assert.equal(probe.cliPolicy.policy.permissions.git_push,'allow','the CLI layer is unchanged by the claim')
    assert.equal(body.policySnapshotRequired,true)
  } finally {if(before===undefined)delete process.env.BETTER_AUTH_SECRET;else process.env.BETTER_AUTH_SECRET=before}
})


test('Profile model, source or version changes keep ancestry but start a fresh native session', async () => {
  const profile = { profileId: 'default', version: 1, digest: 'frozen-role', scope: { ownerId: 'member', workspaceId }, targetEntry: { id: 'first', harness: 'codex', model: 'gpt-6-luna', source: { kind: 'subscription', connectionId: 'source-a' } } }
  const definition = { harness: 'codex' as 'codex' | 'claude_code', model: 'gpt-6-luna', subscription: { bindingId: 'binding-a', modelId: 'gpt-6-luna', route: 'codex_cli' }, agentProfile: profile }
  overrideDeploymentSwitch('byos', true)
  try { for (const lineage of ['retry', 'thread'] as const) {
    for (const change of ['same', 'model', 'source', 'version', 'harness'] as const) {
      const probe = fixture()
      Object.assign(probe.run, { agentDefinition: structuredClone(definition), ...(lineage === 'retry' ? { retryOf: 'profile-parent' } : { continuesRunId: 'profile-parent' }) })
      probe.lost = { deviceRepoId: 'repo', deviceId: 'device', sessionId: 'old-native-session', agentId: 'agent', baseBranch: probe.run.baseBranch, agentDefinition: structuredClone(definition) }
      if (lineage === 'retry') probe.checkpoint = validCheckpoint()
      const target = (probe.run as typeof probe.run & { agentDefinition: typeof definition }).agentDefinition
      if (change === 'model') target.model = target.agentProfile.targetEntry.model = 'other-currently-authorized-model'
      if (change === 'source') { target.agentProfile.targetEntry.source.connectionId = 'source-b'; target.subscription.bindingId = 'binding-b' }
      if (change === 'version') target.agentProfile.version++
      if (change === 'harness') { target.harness = target.agentProfile.targetEntry.harness = 'claude_code'; target.subscription.route = 'claude_code_cli' }
      target.subscription.modelId = target.model
      Object.assign(probe, { caller: { userId: 'member', scopeDeviceId: 'device', scopeWorkspaceId: workspaceId },
        cloud: { subscription: { id: target.subscription.bindingId, modelId: target.model, route: target.subscription.route, consumerId: 'agent', workspaceId } } })
      probe.device.harnesses = [{ harness: target.harness, installed: true, toolApproval: true, subscriptionBroker: true } as typeof probe.device.harnesses[number]]
      const preparation = ['skill-preflight','policy','model-admission','secrets','publication','claim','skill-claim','benchmark-claim','token','settings']
      if (lineage === 'retry') preparation.unshift('question-retry','checkpoint')
      const response = await claim(probe, preparation)
      assert.equal(response.status, 200, `${lineage}:${change}`)
      const body = await response.json()
      assert.equal(body.continuesRunId, 'profile-parent', `${lineage}:${change}`)
      assert.equal(body.resumeSessionId, change === 'same' ? 'old-native-session' : undefined, `${lineage}:${change}`)
    }
  } } finally { overrideDeploymentSwitch('byos', undefined) }
})

test('missing repository fails only the still-queued claim and publishes its end once', async () => {
  for (const change of ['none', 'claim', 'requeue', 'retry', 'stop', 'delete', 'workspace'] as const) {
    const probe = fixture()
    Object.assign(probe, { repo: undefined, beforeUpdate() {
      if (change === 'claim') probe.run.status = 'preparing'
      if (change === 'requeue') probe.run.claimRequeues++
      if (change === 'retry') probe.run.attempt++
      if (change === 'stop') probe.run.stopRequestedAt = new Date()
      if (change === 'delete') Object.assign(probe.run, { deletedAt: new Date() })
      if (change === 'workspace') probe.run.workspaceId = 'other-workspace'
    } })
    const response = await claim(probe, [], false)
    assert.equal(response.status, 409)
    assert.deepEqual(await response.json(), { error: 'Run is missing its agent, repository or issue.' })
    assert.equal(probe.run.status, change === 'none' ? 'failed' : change === 'claim' ? 'preparing' : 'queued', change)
    assert.deepEqual(probe.endedRuns, change === 'none' ? [{ ownerId: 'member', runId: 'run' }] : [], change)
  }
})

test('Profile claim rejection preserves its cause and safe diagnostic while fencing the queued row', async t => {
  const lines: string[] = []
  t.mock.method(console, 'warn', (line: string) => { lines.push(line) })
  for (const concurrentClaim of [false, true]) {
    const probe = fixture()
    const cause = new AgentProfileError('agentProfileModelUnavailable', 409, { detail: 'checking' })
    cause.message = 'PRIVATE_PROFILE instructions; Bearer synthetic-secret; private Skill content'
    const error = new AgentProfileAdmissionError({ detail: 'current_profile', cause })
    assert.equal(error.cause, cause)
    assert.equal(error.message, 'agentProfileUnavailable')
    Object.assign(probe, { claimError: error, ...(concurrentClaim ? { beforeUpdate: async () => {
      probe.run.status = 'preparing'; probe.run.leaseExpiresAt = new Date(Date.now() + 30_000)
    } } : {}) })
    const response = await claim(probe, ['skill-preflight', 'policy', 'secrets','publication', 'claim-rejected'])
    assert.equal(response.status, 409)
    const body = await response.json()
    assert.equal(body.code, 'agentProfileUnavailable')
    assert.equal(probe.run.status, concurrentClaim ? 'preparing' : 'failed')
    assert.equal(probe.run.stopReason, concurrentClaim ? null : 'blocked')
    assert.deepEqual(probe.endedRuns, concurrentClaim ? [] : [{ ownerId: 'member', runId: 'run' }])
    if (!concurrentClaim) assert.equal(probe.run.leaseExpiresAt, null)
    const logged = JSON.parse(lines.at(-1)!)
    assert.equal(logged.runId, 'run'); assert.equal(logged.code, 'agentProfileUnavailable'); assert.equal(logged.detail, 'current_profile')
    assert.deepEqual(logged.causes, [{ name: 'AgentProfileError', code: 'agentProfileModelUnavailable', detail: 'checking' }])
    for (const secret of ['PRIVATE_PROFILE', 'synthetic-secret', 'private Skill', probe.run.prompt]) {
      assert.ok(!JSON.stringify(body).includes(secret))
      assert.ok(!lines.at(-1)!.includes(secret))
    }
    for (const field of ['prompt', 'mcp', 'skills', 'skillReceipt', 'modelCredential']) assert.equal(Object.hasOwn(body, field), false)
  }
  assert.equal(lines.length, 2)
})

function protectedFixture() {
  const probe = fixture()
  const canary = `synthetic-claim-canary-${randomBytes(24).toString('hex')}`
  const secret = {
    id: 'protected-secret', revision: 'a'.repeat(64), name: 'VENDOR_KEY', kind: 'secret' as const, value: canary,
    delivery: { mode: 'protected' as const, http: { origin: 'https://api.example.com', header: 'authorization' as const,
      prefix: 'Bearer ', rules: [{ method: 'POST' as const, path: '/v1/messages', match: 'exact' as const }] } },
  }
  probe.secretCapability = TASK_SECRETS_VERSION
  probe.secretInjection = { env: { TASK_REGION: 'fixture' }, secretNames: [], protectedSecrets: [secret], unavailable: [], snapshot: 'a'.repeat(64) }
  return { probe, canary, secret }
}

function localExecutionIdentity(workspaceId: string | null): ExecutionIdentity {
  return { version: 1, requester: 'member', botId: null, botOwner: null, executionPrincipal: 'member', workspaceId,
    outputOwner: 'member', resourceBindings: [{ kind: 'device', id: 'device', ownerId: 'member', access: 'owner' }],
    billingAccount: { model: { kind: 'native_login', ownerId: 'member', resourceId: 'device', amount: 'provider_unknown' },
      runtime: { kind: 'local_device', ownerId: 'member', resourceId: 'device', amount: 'not_applicable' } },
    personalResourcePolicy: 'requester_only' }
}

test('the actual claim response carries an opaque sealed task grant bound to the locked run', async t => {
  claimEnvironment(t, { WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex') })
  const { probe, canary, secret } = protectedFixture()
  const response = await claim(probe, [...preparedClaim, 'secret-snapshot'])
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  const wire = await response.text(), body = JSON.parse(wire)
  for (const form of [canary, Buffer.from(canary).toString('base64')]) assert.equal(wire.includes(form), false)
  assert.deepEqual(body.taskEnv, { TASK_REGION: 'fixture' })
  assert.equal(body.taskSecretNames, undefined)
  assert.equal(body.modelCredential.kind, 'provider')
  assert.equal(body.subscriptionLease, undefined)
  assert.equal(body.taskSecrets.endpoint, 'https://127.0.0.1/v1/task-secrets/run')
  assert.deepEqual(body.taskSecrets.unavailable, [])
  assert.equal(body.taskSecrets.grants.length, 1)
  const grant = body.taskSecrets.grants[0]
  assert.deepEqual(Object.keys(grant).sort(), ['capability', 'expiresAt', 'name', 'origin'])
  const binding = { ownerId: 'member', workspaceId, repository: 'synthetic/claim-fixture', runId: 'run', deviceId: 'device', deviceTokenId: 'synthetic-device-token', attempt: 1 }
  const opened = openEgressCapability(grant.capability, binding)
  assert.equal(opened.secret, canary)
  assert.equal(opened.secretId, secret.id)
  assert.equal(opened.revision, secret.revision)
  assert.deepEqual(opened.http, secret.delivery.http)
  assert.ok(opened.expiresAt - opened.issuedAt <= EGRESS_CAPABILITY_TTL_MS)
  assert.ok(opened.expiresAt <= new Date(probe.run.leaseExpiresAt!).getTime())
  // Nothing renews a grant (decision 2026-11-17-2215): it expires exactly with the session lease of the claim.
  assert.equal(grant.expiresAt, new Date(probe.run.leaseExpiresAt!).toISOString())
  assert.equal(opened.expiresAt, new Date(probe.run.leaseExpiresAt!).getTime())
  for (const mismatch of [{ ownerId: 'other' }, { workspaceId: 'other' }, { repository: 'other/repo' }, { runId: 'other' },
    { deviceId: 'other' }, { deviceTokenId: 'other' }, { attempt: 2 }]) {
    assert.throws(() => openEgressCapability(grant.capability, { ...binding, ...mismatch }), { code: 'task_secret_unavailable', detail: 'binding_mismatch' })
  }
  assert.deepEqual(probe.locks, ['workspaces', 'workspace_members', 'issues', 'agent_runs'])
  assert.deepEqual(probe.secretReads.map(args => [args[0], args[1], args[4]]), [[workspaceId, 'synthetic/claim-fixture', 'member']])
  assert.deepEqual(probe.secretSnapshotReads.map(args => args.slice(0, 3)), [[workspaceId, 'synthetic/claim-fixture', 'member']])
  assert.equal(typeof (probe.secretSnapshotReads[0][3] as { select: unknown }).select, 'function')
})

test('protected and unconfigured secrets refuse old daemons before lease, publication or credentials', async () => {
  for (const capability of [undefined, '2']) for (const unconfigured of [false, true]) {
    const { probe, canary } = protectedFixture()
    probe.secretCapability = capability
    if (unconfigured) probe.secretInjection = { env: {}, secretNames: [], protectedSecrets: [], unavailable: ['VENDOR_KEY'] }
    const response = await claim(probe, ['skill-preflight', 'policy', 'secrets', 'daemon-upgrade'])
    assert.equal(response.status, 409)
    const wire = await response.text(), body = JSON.parse(wire)
    assert.equal(body.code, 'daemonUpgradeRequired')
    assert.equal(wire.includes(canary), false)
    assert.equal(body.taskSecrets, undefined)
    assert.equal(body.taskEnv, undefined)
    assert.equal(probe.run.leaseExpiresAt, null)
    assert.equal(probe.run.status, 'failed')
    assert.deepEqual(probe.credentialOwners, [])
    assert.deepEqual(probe.secretSnapshotReads, [])
  }
})

test('final response authorization rejects changed secret metadata, repository, attempt and device token', async t => {
  claimEnvironment(t, { WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex') })
  for (const change of ['revision', 'repository', 'attempt', 'device-token'] as const) {
    const { probe, canary } = protectedFixture()
    probe.credentialCapability = true
    probe.beforeToken = async () => {
      if (change === 'revision') probe.secretSnapshot = 'b'.repeat(64)
      if (change === 'repository') probe.repo.remoteUrl = 'https://github.com/other/repository.git'
      if (change === 'attempt') probe.run.attempt++
      if (change === 'device-token') Object.assign(probe.run, { deviceTokenId: 'rotated-device-token' })
    }
    const response = await claim(probe, [...preparedClaim, ...(change === 'revision' ? ['secret-snapshot'] : [])])
    assert.equal(response.status, 409, change)
    const wire = await response.text()
    for (const value of [canary, 'mikka-egress-v1.', 'fixture-claim-github-token', probe.run.prompt]) assert.equal(wire.includes(value), false, change)
    assert.deepEqual(probe.locks, ['workspaces', 'workspace_members', 'issues', 'agent_runs'])
    assert.deepEqual(probe.credentialOwners, ['member'])
    assert.equal(probe.secretSnapshotReads.length, change === 'revision' ? 1 : 0)
    // The refused claim is never left `preparing`: the claim lookup only takes queued runs, and an
    // open session keeps extending the lease. A changed read is requeued for the same device's next
    // claim; a changed attempt or device token ends this lease.
    const settled = probe as typeof probe & { requeued?: unknown[]; revokedTokens?: string[] }
    if (change === 'revision' || change === 'repository') {
      assert.equal(JSON.parse(wire).code, 'runRequeued', change)
      assert.equal(probe.run.status, 'queued', change)
      assert.equal(probe.run.leaseExpiresAt, null, change)
      assert.equal(settled.requeued?.length, 1, change)
      assert.deepEqual(settled.revokedTokens, ['run'], change)
    } else {
      assert.equal(probe.run.status, 'failed', change)
      assert.equal(probe.run.stopReason, 'blocked', change)
      assert.equal((probe.run as { failureDetails?: { code: string } }).failureDetails?.code, 'run_access_denied', change)
      assert.equal(settled.requeued, undefined, change)
    }
  }
})

test('a run whose claim changed underneath it CLAIM_REQUEUE_LIMIT times ends instead of being requeued again', async t => {
  claimEnvironment(t, { WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex') })
  const { probe } = protectedFixture()
  probe.credentialCapability = true
  Object.assign(probe.run, { claimRequeues: 3 })
  probe.beforeToken = async () => { probe.repo.remoteUrl = 'https://github.com/other/repository.git' }
  const response = await claim(probe, preparedClaim)
  assert.equal(response.status, 409)
  const body = await response.json()
  assert.equal(body.code, 'run_failed')
  assert.equal(body.detail, 'claim_requeue_limit')
  assert.equal(probe.run.status, 'failed')
  assert.equal(probe.run.stopReason, 'blocked')
  assert.equal((probe as typeof probe & { requeued?: unknown[] }).requeued, undefined)
})

test('a run whose skill receipt binds the refused claim ends instead of being requeued into a receipt conflict', async t => {
  claimEnvironment(t, { WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex') })
  const { probe } = protectedFixture()
  probe.credentialCapability = true
  Object.assign(probe, { skillReceiptRecorded: true })
  probe.beforeToken = async () => { probe.repo.remoteUrl = 'https://github.com/other/repository.git' }
  const response = await claim(probe, preparedClaim)
  assert.equal(response.status, 409)
  assert.equal((await response.json()).detail, 'claim_receipt_bound')
  assert.equal(probe.run.status, 'failed')
  assert.equal((probe as typeof probe & { requeued?: unknown[] }).requeued, undefined)
})

test('a changed valid frozen workspace identity cannot release a grant prepared for the earlier workspace', async t => {
  claimEnvironment(t, { WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex') })
  for (const changed of [false, true]) {
    const { probe, canary } = protectedFixture()
    Object.assign(probe.run, { agentDefinition: { harness: 'codex', credits, executionIdentity: localExecutionIdentity(workspaceId) } })
    probe.beforeToken = async () => {
      if (changed) Object.assign(probe.run, { agentDefinition: { harness: 'codex', credits, executionIdentity: localExecutionIdentity('53100000-0000-4000-8000-000000000099') } })
    }
    const response = await claim(probe, [...preparedClaim, ...(changed ? [] : ['secret-snapshot'])])
    assert.equal(response.status, changed ? 409 : 200)
    const wire = await response.text()
    assert.equal(wire.includes(canary), false)
    assert.deepEqual(probe.membershipReads, [[changed ? '53100000-0000-4000-8000-000000000099' : workspaceId, ['member']]], 'real execution identity revalidation reaches the valid workspace before the secret fence')
    if (changed) {
      assert.equal(wire.includes('mikka-egress-v1.'), false)
      // Access itself changed: this claim's lease ends with a reason instead of staying leased.
      assert.equal(probe.run.status, 'failed')
      assert.equal((probe.run as { failureDetails?: { code: string } }).failureDetails?.code, 'run_access_denied')
    }
    else assert.equal(openEgressCapability(JSON.parse(wire).taskSecrets.grants[0].capability).workspaceId, workspaceId)
    assert.deepEqual(probe.secretReads.map(args => args[0]), [workspaceId])
  }
})

test('Stop or lost membership during token issuance fences local and cloud subscription credentials and grants', async t => {
  claimEnvironment(t, { ...cloudEnvironment, MIKKA_BYO_E2B_KEY: '0', WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex') })
  for (const runtime of ['local', 'cloud', 'legacy-cloud']) for (const event of ['current', 'revoked', 'stop']) {
    const { probe, canary } = protectedFixture()
    probe.credentialCapability = true
    const nativeContext = { route: 'codex_cli', modelId: 'gpt-6-luna', revision: 1, accountId: 'fixture-account', expiresAt: '2030-01-01T00:00:00.000Z' }
    Object.assign(probe, { nativeContext })
    if (runtime !== 'local') bindCloud(probe, nativeContext)
    if (runtime !== 'legacy-cloud') frozenSubscription(probe)
    const prepared = runtime === 'local' ? preparedLocalSubscription : preparedCloudClaim
    probe.beforeToken = async () => {
      if (event === 'revoked') probe.workspaceMemberAllowed = false
      if (event === 'stop') probe.run.stopRequestedAt = new Date()
    }
    const allowed = event === 'current'
    const response = await claim(probe, allowed ? [...prepared, 'secret-snapshot'] : prepared)
    assert.equal(response.status, allowed ? 200 : 409)
    const wire = await response.text(), body = JSON.parse(wire)
    assert.equal(wire.includes(canary), false)
    assert.deepEqual(probe.membershipReads, allowed ? [[workspaceId, ['member']]] : [])
    assert.equal(probe.appCheckouts, event === 'revoked' ? 0 : 1)
    assert.equal(probe.nativeContextCalls.length, 1)
    assert.equal(probe.subscriptionGatewayGrants.length, 1)
    assert.deepEqual(probe.credentialOwners, ['member'])
    if (!allowed) {
      assert.deepEqual(body, { error: 'Run access changed before claim response.' })
      for (const value of ['mikka-egress-v1.', fixtureGatewayToken, 'fixture-claim-github-token', 'synthetic-only', probe.run.prompt]) assert.equal(wire.includes(value), false)
    } else {
      assert.equal(body.prompt, probe.run.prompt)
      assert.equal(body.mcp.token, 'synthetic-only')
      assert.equal(body.subscriptionBinding.consumerId, 'agent')
      assert.deepEqual(body.subscriptionContext, nativeContext)
      assert.equal(body.subscriptionLease, undefined)
      assert.equal(body.modelCredential.key, fixtureGatewayToken)
      assert.equal(body.github.token, 'fixture-claim-github-token')
      assert.equal(openEgressCapability(body.taskSecrets.grants[0].capability).workspaceId, workspaceId)
      assert.deepEqual(body.taskEnv, { TASK_REGION: 'fixture' })
    }
  }
})

test('selected Environments use sealed grants in both local and cloud claims without exposing protected values', async t => {
  claimEnvironment(t, { MIKKA_CLOUD_COMPUTER_TASKS: '1', WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex') })
  overrideDeploymentSwitch('byos', true)
  t.after(() => overrideDeploymentSwitch('byos', undefined))
  for (const runtime of ['local', 'cloud'] as const) {
    const { probe, canary, secret } = protectedFixture()
    const { snapshot } = selectEnvironment(probe, runtime)
    probe.environmentCapability = '1'
    probe.environmentInjection = { env: { TASK_MODE: 'fixture' }, secretNames: [], protectedSecrets: [secret], unavailable: [], snapshot: 'e'.repeat(64) }
    const preparation = runtime === 'cloud' ? preparedCloudClaim : preparedClaim
    const response = await claim(probe, [...preparation.map(step => step === 'secrets' ? 'environment-secrets' : step), 'environment-snapshot'])
    assert.equal(response.status, 200, runtime)
    const wire = await response.text(), body = JSON.parse(wire)
    for (const value of [canary, Buffer.from(canary).toString('base64')]) assert.equal(wire.includes(value), false, runtime)
    assert.deepEqual(body.taskEnv, { TASK_MODE: 'fixture' })
    assert.equal(body.taskSecretNames, undefined)
    assert.deepEqual(body.projectEnvironment, { id: snapshot.environment!.id, revision: 7, setup: snapshot.environment!.setup })
    const opened = openEgressCapability(body.taskSecrets.grants[0].capability, { ownerId: probe.run.userId, workspaceId,
      repository: 'synthetic/claim-fixture', runId: probe.run.id, deviceId: probe.device.id, deviceTokenId: 'synthetic-device-token', attempt: 1 })
    assert.equal(opened.secret, canary)
    assert.equal(opened.secretId, secret.id)
    assert.deepEqual(probe.secretReads, [], 'an Environment never widens to the ordinary Workspace collection')
    assert.deepEqual(probe.secretSnapshotReads, [], 'the final fence uses the same selected collection')
    assert.equal(probe.environmentSnapshotReads.length, 1)
    assert.equal(typeof (probe.environmentSnapshotReads[0][4] as { select: unknown }).select, 'function')
  }
})

test('Environment support alone cannot downgrade a protected Secret to a plaintext assignment', async () => {
  for (const capability of [undefined, '2']) {
    const { probe, canary, secret } = protectedFixture()
    selectEnvironment(probe)
    probe.environmentCapability = '1'
    probe.secretCapability = capability
    probe.environmentInjection = { env: {}, secretNames: [], protectedSecrets: [secret], unavailable: [], snapshot: 'e'.repeat(64) }
    const response = await claim(probe, ['skill-preflight', 'policy', 'environment-secrets', 'daemon-upgrade'])
    assert.equal(response.status, 409)
    const wire = await response.text(), body = JSON.parse(wire)
    assert.equal(body.code, 'daemonUpgradeRequired')
    assert.equal(wire.includes(canary), false)
    assert.equal(body.taskEnv, undefined)
    assert.equal(body.taskSecrets, undefined)
    assert.equal(probe.run.leaseExpiresAt, null)
    assert.deepEqual(probe.secretReads, [])
    assert.deepEqual(probe.environmentSnapshotReads, [])
    assert.equal(probe.appCheckouts, 0)
  }
})

test('the final Environment fence refuses changed metadata, removed references and a changed configuration revision', async () => {
  for (const change of ['metadata', 'missing-reference', 'configuration-revision'] as const) {
    const { probe, canary, secret } = protectedFixture()
    const { definition } = selectEnvironment(probe)
    probe.environmentCapability = '1'
    probe.environmentInjection = { env: { TASK_MODE: 'fixture' }, secretNames: [], protectedSecrets: [secret], unavailable: [], snapshot: 'e'.repeat(64) }
    probe.beforeToken = async () => {
      if (change === 'metadata') probe.environmentSnapshot = 'f'.repeat(64)
      if (change === 'missing-reference') probe.environmentSnapshotError = new CodedError('task_secret_unavailable', { detail: 'configuration' })
      if (change === 'configuration-revision') definition.projectExecution.environment!.revision++
    }
    const response = await claim(probe, [...preparedClaim.map(step => step === 'secrets' ? 'environment-secrets' : step),
      ...(change === 'configuration-revision' ? [] : ['environment-snapshot'])])
    assert.equal(response.status, 409, change)
    const wire = await response.text()
    for (const value of [canary, 'mikka-egress-v1.', probe.run.prompt, 'TASK_MODE']) assert.equal(wire.includes(value), false, change)
    assert.deepEqual(probe.secretReads, [])
    assert.equal(probe.environmentSnapshotReads.length, change === 'configuration-revision' ? 0 : 1)
    // A fresh claim can still go ahead with the current Environment: the same device gets it back.
    assert.equal(JSON.parse(wire).code, 'runRequeued', change)
    assert.equal(probe.run.status, 'queued', change)
    assert.equal(probe.run.leaseExpiresAt, null, change)
  }
})

test('device, Agent and repository identity are required before project admission', async () => {
  for (const mismatch of ['scope', 'agent', 'repository', 'device', 'legacy-key', 'endpoint']) {
    const probe = fixture()
    if (mismatch === 'scope') Object.assign(probe, { caller: { userId: 'member', scopeDeviceId: 'other-device', scopeWorkspaceId: workspaceId } })
    if (mismatch === 'agent') probe.agent.userId = 'other-owner'
    if (mismatch === 'repository') probe.repo.userId = 'other-owner'
    if (mismatch === 'device') probe.repo.deviceId = 'other-device'
    if (mismatch === 'legacy-key') probe.repo.repoPath = 'github.com/synthetic/claim-fixture'
    if (mismatch === 'endpoint') probe.repo.remoteUrl = 'https://github.com:8443/synthetic/claim-fixture.git'
    const response = await claim(probe, [], false)
    assert.equal(response.status, mismatch === 'scope' ? 404 : 409, mismatch)
    const error = mismatch === 'scope' ? 'Unknown device.' : mismatch === 'legacy-key' || mismatch === 'endpoint'
      ? 'Repository identity must be confirmed before scheduling a new thread.' : 'Run ownership unavailable.'
    assert.deepEqual(await response.json(), { error }, mismatch)
    assert.equal(probe.run.status, 'queued')
    assert.equal(probe.run.leaseExpiresAt, null)
    assert.deepEqual(probe.cloudGitHubLookups, [])
  }
})

test('persisted Task and Run ownership reject missing or conflicting scope before any claim preparation', async () => {
  for (const mismatch of ['missing-thread', 'missing-root', 'cloud-thread', 'cloud-root', 'pending-task', 'missing-run-workspace', 'foreign-task-workspace', 'frozen-null', 'frozen-workspace', 'claim-workspace'] as const) {
    const probe = fixture()
    if (mismatch.startsWith('cloud-')) bindCloud(probe)
    if (mismatch.endsWith('-thread')) probe.run.threadId = null
    if (mismatch.endsWith('-root')) probe.rootRunId = null
    if (mismatch === 'pending-task') probe.issue.ownershipState = 'pending'
    if (mismatch === 'missing-run-workspace') Object.assign(probe.run, { workspaceId: null })
    if (mismatch === 'foreign-task-workspace') probe.issue.workspaceId = '53100000-0000-4000-8000-000000000003'
    if (mismatch === 'frozen-null' || mismatch === 'frozen-workspace') Object.assign(probe.run, {
      agentDefinition: { harness: 'codex', credits, executionIdentity: localExecutionIdentity(mismatch === 'frozen-null' ? null : 'other-workspace') },
    })
    if (mismatch === 'claim-workspace') Object.assign(probe, { caller: { userId: 'member', scopeWorkspaceId: 'other-workspace' } })
    const response = await claim(probe, [], mismatch !== 'missing-run-workspace')
    assert.equal(response.status, 409, mismatch)
    assert.deepEqual(await response.json(), { error: 'Run ownership unavailable.' }, mismatch)
    assert.equal(probe.run.status, 'queued', mismatch)
    assert.equal(probe.run.leaseExpiresAt, null, mismatch)
    assert.deepEqual(probe.secretReads, [], mismatch)
    assert.deepEqual(probe.secretSnapshotReads, [], mismatch)
    assert.deepEqual(probe.credentialOwners, [], mismatch)
    assert.deepEqual(probe.nativeContextCalls, [], mismatch)
    assert.equal(probe.appCheckouts, 0, mismatch)
  }
})

for (const changed of ['frozen identity', 'thread binding', 'input digest', 'retry parent'] as const) test(`changing the ${changed} cannot release a grant prepared under the previous authority`, async t => {
  claimEnvironment(t, { WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex') })
  const { probe, canary } = protectedFixture()
  probe.credentialCapability = true
  Object.assign(probe.run, { agentDefinition: { harness: 'codex', credits, executionIdentity: localExecutionIdentity(workspaceId) } })
  probe.beforeToken = async () => {
    if (changed === 'thread binding') probe.run.threadId = 'other-thread'
    else if (changed === 'retry parent') probe.run.retryOf = 'other-task'
    else if (changed === 'input digest') Object.assign(probe.run, {
      agentDefinition: { harness: 'codex', credits, executionIdentity: localExecutionIdentity(workspaceId), inputDigest: 'a'.repeat(64) },
    })
    else Object.assign(probe.run, { agentDefinition: { harness: 'codex', credits } })
  }
  const response = await claim(probe, preparedClaim)
  assert.equal(response.status, 409)
  const wire = await response.text()
  for (const value of [canary, 'mikka-egress-v1.', 'fixture-claim-github-token', probe.run.prompt]) assert.equal(wire.includes(value), false)
  assert.deepEqual(probe.secretSnapshotReads, [])
  assert.deepEqual(probe.membershipReads, changed === 'frozen identity' ? [] : [[workspaceId, ['member']]])
  assert.deepEqual(probe.locks, ['workspaces', 'workspace_members', 'issues', 'agent_runs'])
  assert.equal(probe.run.status, 'failed')
  assert.equal((probe.run as { failureDetails?: { code: string } }).failureDetails?.code, 'run_access_denied')
})

test('claim delivers resolved gitIdentity from cliPolicy and omits it when unset', async () => {
  const { runAssignmentSchema } = await import('@mikka/protocol/device')
  const defaultProbe = fixture()
  defaultProbe.publication.pushBranch = 'mikka/claim-1'
  const defaultRes = await claim(defaultProbe)
  assert.equal(defaultRes.status, 200)
  const defaultBody = await defaultRes.json()
  assert.equal(defaultBody.gitIdentity, undefined)
  assert.equal(runAssignmentSchema.parse(defaultBody).gitIdentity, undefined)

  const configuredProbe = fixture()
  configuredProbe.publication.pushBranch = 'mikka/claim-1'
  Object.assign(configuredProbe.cliPolicy, {
    gitIdentity: { name: 'Alice Claim', email: 'alice@claim.example' },
  })
  const configuredRes = await claim(configuredProbe)
  assert.equal(configuredRes.status, 200)
  const configuredBody = await configuredRes.json()
  assert.deepEqual(configuredBody.gitIdentity, {
    name: 'Alice Claim',
    email: 'alice@claim.example',
  })
  assert.deepEqual(runAssignmentSchema.parse(configuredBody).gitIdentity, {
    name: 'Alice Claim',
    email: 'alice@claim.example',
  })
})
