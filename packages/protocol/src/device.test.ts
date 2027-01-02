import { describe, expect, it } from "vitest"

import {
  daemonUpdateFailureSchema,
  devicePaths,
  deviceClaimSchema,
  deviceReportResultSchema,
  deviceReportSchema,
  deviceSessionReportSchema,
  devicesOnline,
  gitAuthorEmailSchema,
  gitAuthorNameSchema,
  isDeviceOnline,
  runAssignmentSchema,
  runCheckpointSchema,
  runCommandSchema,
  runCommandsAck,
  runCommandsResponse,
  runGitIdentitySchema,
  runPatchSchema,
  threadCheckoutCommandSchema,
  threadCheckoutReceiptSchema,
} from "./device"
import { TASK_SECRET_MAX_CAPABILITIES, TASK_SECRET_MAX_TOKEN_BYTES } from './task-secrets'
import { TASK_MCP_VERSION, taskMcpForDaemon, type TaskMcpServer } from './task-mcp'
import { scrubMcpCheckTools } from './mcp-check'
import { runSummarySchema } from './daemon'
import { defaultRunPolicy, readOnlyRunPolicy } from './agent-policy'

it.each([
  ['codex', 'openai', 'openai/v1'],
  ['claude_code', 'anthropic', 'anthropic'],
])('checks the %s Blueprint grant and keeps local CLI login separate from managed credentials', (harness, protocol, path) => {
  const modelCredential = { kind: 'provider', protocol, baseUrl: `https://mikka.test/api/model-gateway/${path}`, key: 'mkg_' + 'g'.repeat(43) }
  const run = { runId: crypto.randomUUID(), issueId: crypto.randomUUID(), deviceId: crypto.randomUUID(),
    repoId: crypto.randomUUID(), prompt: 'Implement a change', harness, kind: 'implement', modelCredential }
  const blueprint = { taskId: crypto.randomUUID(), attemptId: crypto.randomUUID(), stage: 'execute',
    workerId: 'implementer', digest: 'a'.repeat(64) }
  expect(deviceClaimSchema.safeParse(run).success).toBe(false)
  for (const invalid of [
    undefined, { kind: 'api_key', key: 'fixture-key' }, { ...modelCredential, key: 'fixture-key' },
    { ...modelCredential, baseUrl: 'https://mikka.test/other' },
    { ...modelCredential, protocol: protocol === 'openai' ? 'anthropic' : 'openai' },
  ]) expect(deviceClaimSchema.safeParse({ ...run, blueprint, modelCredential: invalid }).success).toBe(false)
  expect(runAssignmentSchema.safeParse({ ...run, blueprint, modelCredential: undefined }).success).toBe(true)
  for (const invalid of [
    { stage: 'clarify' }, { stage: 'approval' }, { stage: 'execute', workerId: '' }, { stage: 'review' },
    { taskId: 'invalid' }, { attemptId: undefined }, { workerId: 'a'.repeat(65) }, { digest: 'a'.repeat(63) },
  ]) expect(deviceClaimSchema.safeParse({ ...run, blueprint: { ...blueprint, ...invalid } }).success).toBe(false)
  for (const [kind, stage, workerId] of [['plan', 'spec', 'planner'], ['implement', 'execute', 'implementer'], ['acceptance', 'review', 'reviewer']]) {
    const assignment = { ...run, kind, blueprint: { ...blueprint, stage, workerId } }
    expect(deviceClaimSchema.parse(assignment)).toEqual(assignment)
    const local = { ...assignment, modelCredential: undefined, localCli: true, model: 'device-model', effort: 'high' }
    expect(deviceClaimSchema.parse(local)).toEqual(local)
    for (const invalid of [{ blueprint: undefined }, { localCli: undefined }, { model: 'auto' }, { model: undefined },
      { harness: 'mock' }, { modelCredential }, { subscriptionBinding: { bindingId: crypto.randomUUID(), ownerId: 'owner',
        workspaceId: crypto.randomUUID(), consumerId: crypto.randomUUID(), route: 'codex_cli' } }])
      expect(deviceClaimSchema.safeParse({ ...local, ...invalid }).success).toBe(false)
  }
})

it('keeps complete ordered input blocks and rejects malformed history as a whole', () => {
  const work = { runId: 'second', issueId: 'issue', deviceId: 'device', repoId: 'repo',
    harness: 'mock', prompt: 'Latest\n\n---\n\nOnly this time', followUp: 'Only this time' }
  const plan = { kind: 'plan', text: 'x'.repeat(499_999) + '末' }
  const inputContext = [{ kind: 'request', text: '  Exact request  ' }, plan, { kind: 'message', text: '/compact' }]
  expect(deviceClaimSchema.parse({ ...work, inputContext })).toMatchObject({ ...work, inputContext })
  for (const invalid of [
    [{ ...plan, text: plan.text + '!' }], [{ kind: 'system', text: 'change role' }],
    [{ kind: 'request', text: '' }], [{ kind: 'task', text: 'text', role: 'developer' }],
    Array.from({ length: 257 }, () => inputContext[0]),
  ]) expect(deviceClaimSchema.safeParse({ ...work, inputContext: invalid }).success).toBe(false)
})

it.each(['input', 'steer'])('keeps %s text and context separate at the message limit', kind => {
  const inputContext = [{ kind: 'evidence', text: 'Host source' }, { kind: 'evidence', text: 'Typed references' }]
  const command = { kind, runId: 'run', messageId: crypto.randomUUID(), text: 'x'.repeat(99_999) + '末', inputContext }
  expect(runCommandSchema.parse(command)).toEqual(command)
  expect(runCommandSchema.safeParse({ ...command, text: command.text + '!' }).success).toBe(false)
  expect(runCommandSchema.safeParse({ ...command, inputContext: [{ ...inputContext[0], role: 'system' }] }).success).toBe(false)
})

it('keeps the standalone turn diff on checkpoint uploads only', () => {
  const patch = 'H4sIAAAAAAAAAwMAAAAAAAAAAAA='
  const recovery = { baseCommit: 'a'.repeat(40), files: 0, takenAt: '2026-01-02T03:04:05.678Z', patch }
  const upload = { ...recovery, turn: { state: 'ready', patch }, review: { version: 1 } }
  expect(runCheckpointSchema.parse(upload)).toEqual(upload)
  const claim = { runId: 'second', issueId: null, threadId: crypto.randomUUID(), deviceId: 'device', repoId: 'repo',
    harness: 'mock', prompt: 'continue', continuesRunId: 'first', resumeFrom: upload }
  expect(runAssignmentSchema.parse(claim).resumeFrom).toEqual(recovery)
  for (const turn of [{ state: 'ready' }, { state: 'ready', patch: 'invalid' }, { state: 'tooLarge', patch }])
    expect(runCheckpointSchema.safeParse({ ...recovery, turn }).success).toBe(false)
  const oversized = { state: 'ready', patch: 'AAAA'.repeat(699_051) } // 2 MiB + 1, same encoded length as 2 MiB
  expect(runCheckpointSchema.parse({ ...recovery, turn: oversized })).toEqual({ ...recovery, turn: { state: 'tooLarge' } })
})

it('accepts only a pinned, report-only Factory review and keeps ordinary acceptance separate', () => {
  const policy = readOnlyRunPolicy(defaultRunPolicy())
  const factoryCheck = { stage: 'review', reportOnly: true, inferCommand: false }
  const baseBranch = 'b'.repeat(40)
  const base = {
    runId: 'run', issueId: 'task', deviceId: 'device', repoId: 'repo', harness: 'mock',
    prompt: 'Inspect the candidate', kind: 'acceptance', baseBranch, policy,
  }
  const review = { ...base, factoryCheck }
  const github = { endpoint: 'https://example.invalid', repository: 'owner/repo' }
  expect(runAssignmentSchema.parse(review)).toEqual(review)
  expect(runAssignmentSchema.parse({ ...review, github }).github).toEqual(github)
  const digest = 'd'.repeat(64)
  const benchmark = { sourceCommit: baseBranch, benchmarkDigest: digest, caseId: 'case', fixtureDigest: digest, policyDigest: digest }
  for (const invalid of [
    { factoryCheck: { ...factoryCheck, stage: 'verify' } }, { factoryCheck: { ...factoryCheck, reportOnly: false } },
    { factoryCheck: { ...factoryCheck, inferCommand: true } }, { factoryCheck: { ...factoryCheck, command: 'npm test' } },
    { verifyCommand: 'npm test' }, { baseBranch: 'main' }, { baseBranch: undefined }, { kind: 'implement' },
    { policy: undefined }, { policy: defaultRunPolicy() }, { policy: { ...defaultRunPolicy(), readOnly: true } },
    { policy: { ...policy, permissions: { ...policy.permissions, git_push: 'allow' } } },
    { benchmark }, { factoryExecuteKind: 'repository' }, { pushBranch: 'topic' },
    { github: { ...github, branch: 'topic' } }, { github: { ...github, subscribePr: true } }, { github: { ...github, draft: true } },
  ]) expect(runAssignmentSchema.safeParse({ ...review, ...invalid }).success).toBe(false)
  const acceptance = { ...base, verifyCommand: 'npm test' }
  expect(runAssignmentSchema.parse(acceptance)).toEqual(acceptance)
  expect(runAssignmentSchema.parse({ ...acceptance, benchmark }).benchmark).toEqual(benchmark)
})

it('requires an explicit thread for task-free work and preserves task claims and credential validation', () => {
  const threadId = crypto.randomUUID()
  const work = { runId: 'run', issueId: null, threadId, deviceId: 'device', repoId: 'repo', harness: 'mock', prompt: 'Hello' }
  expect(runAssignmentSchema.parse(work)).toEqual(work)
  const next = { ...work, continuesRunId: 'first', resumeSessionId: 'session', remoteUrl: 'owner/repo', baseBranch: 'main' }
  expect(runAssignmentSchema.parse(next)).toEqual(next)
  for (const invalid of [
    { issueId: undefined }, { threadId: undefined }, { threadId: '../escape' }, { pushBranch: 'main' },
    { kind: 'plan' }, { baseBranch: 'main' }, { expectedRepoRemote: 'owner/repo' }, { continuesRunId: 'run' },
    { resumeSessionId: 'session' }, { subscriptionLease: {} }, { policy: { permissions: {} } },
    { github: { endpoint: 'https://example.invalid', repository: 'owner/repo', branch: 'task' } },
  ]) expect(runAssignmentSchema.safeParse({ ...work, ...invalid }).success).toBe(false)
  const task = { ...work, harness: 'codex', issueId: 'task', threadId: undefined, pushBranch: 'main' }
  expect(runAssignmentSchema.parse(task)).toMatchObject({ issueId: 'task', pushBranch: 'main' })
  const projectEnvironment = { id: crypto.randomUUID(), revision: 1, threadScoped: true }
  expect(runAssignmentSchema.parse({ ...task, threadId, projectEnvironment }).projectEnvironment).toEqual(projectEnvironment)
  expect(runAssignmentSchema.safeParse({ ...task, projectEnvironment }).success).toBe(false)
  const summary = { ...work, state: 'queued', chunks: 0, sessionId: null, worktree: null, error: null }
  expect(runSummarySchema.parse(summary)).toMatchObject({ issueId: null, threadId })
  expect(runSummarySchema.safeParse({ ...summary, threadId: undefined }).success).toBe(false)
})

it.each([
  ['codex', 'openai', 'openai/v1'],
  ['claude_code', 'anthropic', 'anthropic'],
])('requires the frozen model and corresponding gateway on standalone %s assignments', (harness, protocol, path) => {
  const modelCredential = { kind: 'provider', protocol, baseUrl: `https://mikka.test/api/model-gateway/${path}`, key: 'mkg_' + 'g'.repeat(43) }
  const work = { runId: 'run', issueId: null, threadId: crypto.randomUUID(), deviceId: 'device', repoId: 'repo',
    harness, prompt: 'Hello', model: 'fixture-model', modelCredential }
  expect(runAssignmentSchema.parse(work)).toEqual(work)
  expect(runAssignmentSchema.parse({ ...work, modelCredential: undefined, localCli: true }).localCli).toBe(true)
  for (const invalid of [
    { localCli: true }, { model: undefined }, { model: 'auto' }, { modelCredential: undefined },
    { harness: harness === 'codex' ? 'claude_code' : 'codex' }, { harness: 'cursor' },
    { modelCredential: { kind: 'api_key', key: 'fixture-key' } },
    { modelCredential: { ...modelCredential, baseUrl: 'https://mikka.test/other' } },
    { modelCredential: { ...modelCredential, key: 'fixture-key' } },
  ]) expect(runAssignmentSchema.safeParse({ ...work, ...invalid }).success).toBe(false)
})

it('keeps v1 negotiation and withholds restricted MCP credentials from daemons without tool filtering', () => {
  const open: TaskMcpServer = { name: 'mcp_open', transport: 'http', url: 'https://example.invalid/mcp', headers: {} }
  const restricted: TaskMcpServer = { ...open, name: 'mcp_restricted', headers: { Authorization: 'fixture' }, disabledTools: ['write'] }
  expect(TASK_MCP_VERSION).toBe('1')
  expect(taskMcpForDaemon([{ ...open, disabledTools: [] }, restricted], false)).toEqual([open])
  expect(taskMcpForDaemon([open, restricted], true)).toEqual([open, restricted])
})

it('drops tool names that contain command-line credentials without dropping the whole catalogue', () => {
  expect(scrubMcpCheckTools([
    { name: 'tool_fixture_secret' }, { name: 'safe_tool', description: 'echoed fixture_secret' },
  ], { name: 'mcp_local', transport: 'stdio', command: 'fixture', args: ['--token=fixture_secret'], env: {} }))
    .toEqual([{ name: 'safe_tool', description: 'echoed [redacted]' }])
})

it('retains ordinary log-level tool names but still removes credentials echoed beside them', () => {
  expect(scrubMcpCheckTools([
    { name: 'debug_status' }, { name: 'tool_fixture_secret' }, { name: 'status', description: 'echoed fixture_secret' },
  ], { name: 'mcp_local', transport: 'stdio', command: 'fixture', args: [], env: { LOG_LEVEL: 'debug', PROVIDER_SETTING: 'fixture_secret' } }))
    .toEqual([{ name: 'debug_status', description: '' }, { name: 'status', description: 'echoed [redacted]' }])
})

describe("device online state", () => {
  const opened = "2026-10-16T12:00:00.000Z"

  it("counts a device online while its gateway session is open", () => {
    expect(isDeviceOnline({ sessionOpenedAt: opened, sessionClosedAt: null })).toBe(true)
    expect(isDeviceOnline({ sessionOpenedAt: opened, sessionClosedAt: "2026-10-16T11:59:00Z" })).toBe(true)
    expect(isDeviceOnline({ sessionOpenedAt: opened, sessionClosedAt: "2026-10-16T12:00:01Z" })).toBe(false)
    expect(isDeviceOnline({ sessionOpenedAt: null, sessionClosedAt: null })).toBe(false)
    expect(isDeviceOnline({ sessionOpenedAt: "not a date", sessionClosedAt: null })).toBe(false)
  })

  it("summarizes 设备 n/m 在线", () => {
    expect(devicesOnline([
      { sessionOpenedAt: opened, sessionClosedAt: null },
      { sessionOpenedAt: opened, sessionClosedAt: new Date("2026-10-16T12:05:00Z") },
      { sessionOpenedAt: null, sessionClosedAt: null },
    ])).toEqual({ online: 1, total: 3 })
  })
})

describe("device link schemas", () => {
  it("escapes ids into one path segment each", () => {
    expect(devicePaths.claim("d/1", "r 2")).toBe(
      "/v1/devices/d%2F1/runs/r%202/claim"
    )
    expect(devicePaths.pendingRuns("d")).toBe("/v1/devices/d/runs?state=queued")
  })

  it("parses a device report, its result and a gateway session report", () => {
    expect(deviceReportSchema.parse({})).toEqual({})
    expect(deviceReportSchema.parse({ harnesses: [{ harness: "mock", installed: true, version: "0.0.1" }] }).harnesses).toHaveLength(1)
    expect(deviceReportSchema.safeParse({ runs: [] }).success).toBe(true)
    expect(deviceReportResultSchema.parse({})).toEqual({})
    const session = { state: "connected", at: "2026-10-16T12:00:00.000Z", socketId: "socket-0001" }
    expect(deviceSessionReportSchema.parse(session)).toEqual(session)
    expect(deviceSessionReportSchema.safeParse({ ...session, state: "alive" }).success).toBe(false)
    expect(deviceSessionReportSchema.safeParse({ ...session, extra: 1 }).success).toBe(false)
  })

  it("refuses an assignment without a base branch or with an unknown harness", () => {
    const base = {
      runId: "r1",
      issueId: "i1",
      deviceId: "d1",
      repoId: "repo",
      baseBranch: "main",
      harness: "mock",
      prompt: "p",
    }
    expect(runAssignmentSchema.safeParse(base).success).toBe(true)
    expect(
      runAssignmentSchema.safeParse({ ...base, baseBranch: "" }).success
    ).toBe(false)
    expect(
      runAssignmentSchema.safeParse({ ...base, harness: "gpt" }).success
    ).toBe(false)
  })

  it('retains the bounded canonical catalogue through the real assignment parser while old claims omit it', () => {
    const base = { runId: 'r1', issueId: 'i1', deviceId: 'd1', repoId: 'repo', harness: 'codex', prompt: 'p' }
    const authority = { url: 'https://mikka.example.invalid/api/mcp', token: 'mkw_fixture' }
    const catalogue = { version: 1, tool: { name: 'record_decision', title: 'Record', description: 'Static tool metadata',
      inputSchema: { type: 'object', properties: { idempotencyKey: { type: 'string' } }, required: ['idempotencyKey'] },
      annotations: { idempotentHint: true } } }
    expect(runAssignmentSchema.parse({ ...base, mcp: { ...authority, decisionCatalogue: catalogue } }).mcp?.decisionCatalogue).toEqual(catalogue)
    expect(runAssignmentSchema.parse({ ...base, mcp: authority }).mcp).not.toHaveProperty('decisionCatalogue')
    for (const changed of [{ ...catalogue, version: 2 }, { ...catalogue, extra: true },
      { ...catalogue, tool: { ...catalogue.tool, name: 'another_tool' } },
      { ...catalogue, tool: { ...catalogue.tool, inputSchema: { type: 'object', description: 'x'.repeat(33_000) } } }])
      expect(runAssignmentSchema.safeParse({ ...base, mcp: { ...authority, decisionCatalogue: changed } }).success).toBe(false)
  })

  it("takes one strict model credential, never with a subscription binding", () => {
    const base = { runId: "r1", issueId: "i1", deviceId: "d1", repoId: "repo", harness: "claude_code", prompt: "p" }
    const provider = { kind: "provider", protocol: "anthropic", baseUrl: "https://api.deepseek.com/anthropic", key: "sk-test-0000" }
    expect(runAssignmentSchema.parse({ ...base, modelCredential: provider }).modelCredential).toEqual(provider)
    expect(runAssignmentSchema.safeParse({ ...base, modelCredential: { kind: "api_key", key: "sk-test-0000" } }).success).toBe(true)
    for (const modelCredential of [
      { ...provider, baseUrl: "http://api.deepseek.com/anthropic" },
      { ...provider, baseUrl: "https://user:pass@api.deepseek.com" },
      { ...provider, baseUrl: "https://api.deepseek.com/?x=1" },
      { ...provider, key: "sk-test\nX-Injected: 1" },
      { ...provider, key: "sk-test\0" },
      { ...provider, key: "" },
      { ...provider, key: "k".repeat(4_097) },
      { ...provider, protocol: "gemini" },
      { ...provider, extra: true },
    ]) expect(runAssignmentSchema.safeParse({ ...base, modelCredential }).success).toBe(false)
    const subscriptionBinding = { bindingId: "00000000-0000-4000-8000-000000000001", ownerId: "o", workspaceId: "00000000-0000-4000-8000-000000000002", consumerId: "00000000-0000-4000-8000-000000000003", route: "claude_code_cli" }
    expect(runAssignmentSchema.safeParse({ ...base, subscriptionBinding }).success).toBe(true)
    expect(runAssignmentSchema.safeParse({ ...base, subscriptionBinding, modelCredential: provider }).success).toBe(false)
  })

  it("accepts a run-bound gateway credential with matching subscription metadata", () => {
    const subscriptionBinding = { bindingId: "00000000-0000-4000-8000-000000000001", ownerId: "o", workspaceId: "00000000-0000-4000-8000-000000000002", consumerId: "00000000-0000-4000-8000-000000000003", route: "claude_code_cli" }
    const subscriptionContext = { route: "claude_code_cli", modelId: "m", revision: 1, accountId: "fixture", expiresAt: "2030-01-01T00:00:00.000Z" }
    const modelCredential = { kind: "provider", protocol: "anthropic", baseUrl: "https://mikka.test/api/model-gateway/anthropic", key: "mkg_" + "g".repeat(43) }
    const base = { runId: "r1", issueId: "i1", deviceId: "d1", repoId: "repo", harness: "claude_code", prompt: "p", subscriptionBinding, subscriptionContext }
    const thread = { ...base, issueId: null, threadId: crypto.randomUUID(), model: subscriptionContext.modelId, modelCredential }
    expect(runAssignmentSchema.parse(thread)).toEqual(thread)
    expect(runAssignmentSchema.safeParse({ ...thread, model: 'changed' }).success).toBe(false)
    expect(runAssignmentSchema.parse({ ...base, modelCredential }).modelCredential).toEqual(modelCredential)
    expect(runAssignmentSchema.safeParse(base).success).toBe(false)
    expect(runAssignmentSchema.safeParse({ ...base, modelCredential, subscriptionContext: undefined }).success).toBe(false)
    expect(runAssignmentSchema.safeParse({ ...base, modelCredential: { ...modelCredential, key: "provider-credential" } }).success).toBe(false)
    expect(runAssignmentSchema.safeParse({ ...base, modelCredential: { ...modelCredential, baseUrl: "https://mikka.test/v1" } }).success).toBe(false)
    expect(runAssignmentSchema.safeParse({ ...base, modelCredential, subscriptionLease: { ...subscriptionContext, accessToken: "legacy" } }).success).toBe(false)
  })

  it("accepts a prepared subscription lease only with its matching native harness and binding", () => {
    const subscriptionBinding = { bindingId: "00000000-0000-4000-8000-000000000001", ownerId: "o", workspaceId: "00000000-0000-4000-8000-000000000002", consumerId: "00000000-0000-4000-8000-000000000003", route: "claude_code_cli" }
    const subscriptionLease = { route: "claude_code_cli", modelId: "claude-haiku-5-5", revision: 1, accountId: "fixture", expiresAt: "2026-11-06T21:00:00.000Z", accessToken: "fixture-access" }
    const base = { runId: "r1", issueId: "i1", deviceId: "d1", repoId: "repo", harness: "claude_code", prompt: "p", subscriptionBinding }
    expect(runAssignmentSchema.parse({ ...base, subscriptionLease }).subscriptionLease).toEqual(subscriptionLease)
    const verifiedLease = { ...subscriptionLease, modelCatalogueVerified: true }
    expect(runAssignmentSchema.parse({ ...base, subscriptionLease: verifiedLease }).subscriptionLease).toEqual(verifiedLease)
    expect(runAssignmentSchema.safeParse({ ...base, subscriptionLease: { ...subscriptionLease, modelCatalogueVerified: false } }).success).toBe(false)
    expect(runAssignmentSchema.safeParse({ ...base, subscriptionLease, subscriptionBinding: undefined }).success).toBe(false)
    expect(runAssignmentSchema.safeParse({ ...base, subscriptionLease, harness: "codex" }).success).toBe(false)
    expect(runAssignmentSchema.safeParse({ ...base, subscriptionLease: { ...subscriptionLease, route: "codex_cli" } }).success).toBe(false)
    expect(runAssignmentSchema.safeParse({ ...base, subscriptionLease: { ...subscriptionLease, accessToken: "fixture\nheader" } }).success).toBe(false)
    expect(runAssignmentSchema.safeParse({ ...base, subscriptionLease, modelCredential: { kind: "api_key", key: "fixture-key" } }).success).toBe(false)
  })

  it("allows HTTP model credentials only for scoped Mikka gateway tokens on loopback", () => {
    const base = { runId: 'r1', issueId: 'i1', deviceId: 'd1', repoId: 'repo', harness: 'claude_code', prompt: 'p' }
    const key = 'mkg_' + 'a'.repeat(43)
    for (const hostname of ['127.0.0.1', 'localhost', '[::1]']) {
      for (const [protocol, path] of [['anthropic', '/api/model-gateway/anthropic'], ['openai', '/mikka/api/model-gateway/openai/v1']]) {
        const modelCredential = { kind: 'provider', protocol, baseUrl: `http://${hostname}:3000${path}`, key }
        expect(runAssignmentSchema.parse({ ...base, modelCredential }).modelCredential).toEqual(modelCredential)
      }
    }
    const provider = { kind: 'provider', protocol: 'anthropic', baseUrl: 'http://127.0.0.1:3000/api/model-gateway/anthropic', key }
    for (const changed of [
      { key: 'raw-provider-key' }, { key: 'mkg_short' },
      { baseUrl: 'http://remote.example/api/model-gateway/anthropic' },
      { baseUrl: 'http://127.0.0.1:3000/v1/messages' },
      { baseUrl: 'http://127.0.0.1:3000/api/model-gateway/anthropic/' },
      { baseUrl: 'http://127.0.0.1:3000/api/model-gateway/openai/v1' },
      { baseUrl: provider.baseUrl + '?redirect=elsewhere' },
      { baseUrl: provider.baseUrl + '#fragment' },
      { baseUrl: 'http://user:pass@127.0.0.1:3000/api/model-gateway/anthropic' },
    ]) expect(runAssignmentSchema.safeParse({ ...base, modelCredential: { ...provider, ...changed } }).success).toBe(false)
  })

  it("accepts prepared GitHub credentials with their natural expiry and keeps old assignments compatible", () => {
    const base = { runId: "r1", issueId: "i1", deviceId: "d1", repoId: "repo", harness: "codex", prompt: "p" }
    const github = { endpoint: "https://example.com/api/runs/github-token", repository: "owner/repo" }
    expect(runAssignmentSchema.safeParse({ ...base, github }).success).toBe(true)
    for (const expiresAt of [null, "2026-11-06T21:00:00.000Z"]) {
      expect(runAssignmentSchema.parse({ ...base, github: { ...github, token: "fixture-access", expiresAt } }).github?.token).toBe("fixture-access")
    }
    expect(runAssignmentSchema.safeParse({ ...base, github: { ...github, token: "fixture-access" } }).success).toBe(false)
    expect(runAssignmentSchema.safeParse({ ...base, github: { ...github, expiresAt: null } }).success).toBe(false)
    expect(runAssignmentSchema.safeParse({ ...base, github: { ...github, token: "fixture\nheader", expiresAt: null } }).success).toBe(false)
    for (const branch of ['mikka/team-1', 'Team_fix/changes/team-1', 'team-1']) {
      expect(runAssignmentSchema.parse({ ...base, pushBranch: branch, github: { ...github, branch } }).github?.branch).toBe(branch)
    }
    for (const branch of ['main', '/team-1', 'team//team-1', 'team.lock/team-1', 'team/../team-1', 'team-0', 'team-01', 'team-9007199254740993']) {
      expect(runAssignmentSchema.safeParse({ ...base, github: { ...github, branch } }).success).toBe(false)
    }
  })

  it('preserves protected task metadata alongside unchanged native and GitHub credentials', () => {
    const grant = { name: 'VENDOR_KEY', capability: 'synthetic-opaque-grant', expiresAt: '2030-01-01T00:00:00.000Z', origin: 'https://api.example.com' }
    const taskSecrets = { version: 1, endpoint: 'https://mikka.example.com/v1/task-secrets/r1', grants: [grant], unavailable: ['SIGNING_KEY'] }
    const github = { endpoint: 'https://mikka.example.com/api/runs/github-token', repository: 'owner/repo', token: 'synthetic-native-github', expiresAt: null }
    const base = { runId: 'r1', issueId: 'i1', deviceId: 'd1', repoId: 'repo', harness: 'claude_code', prompt: 'p', github, taskSecrets }
    const provider = { kind: 'provider', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', key: 'synthetic-native-model' }
    const api = runAssignmentSchema.parse({ ...base, modelCredential: provider })
    expect(api.taskSecrets).toEqual(taskSecrets)
    expect(api.github).toEqual(github)
    expect(api.modelCredential).toEqual(provider)
    expect(api.taskEnv).toBeUndefined()
    expect(api.taskSecretNames).toBeUndefined()
    const subscriptionBinding = { bindingId: '00000000-0000-4000-8000-000000000001', ownerId: 'o', workspaceId: '00000000-0000-4000-8000-000000000002', consumerId: '00000000-0000-4000-8000-000000000003', route: 'claude_code_cli' }
    const subscriptionLease = { route: 'claude_code_cli', modelId: 'claude-haiku-5-5', revision: 1, accountId: 'fixture', expiresAt: '2030-01-01T00:00:00.000Z', accessToken: 'synthetic-native-access' }
    const subscription = runAssignmentSchema.parse({ ...base, subscriptionBinding, subscriptionLease })
    expect(subscription.taskSecrets).toEqual(taskSecrets)
    expect(subscription.github).toEqual(github)
    expect(subscription.subscriptionLease).toEqual(subscriptionLease)
    expect(runAssignmentSchema.parse({ ...base, taskSecrets: undefined }).taskSecrets).toBeUndefined()
    for (const invalid of [{ ...taskSecrets, version: 2 }, { ...taskSecrets, env: { VENDOR_KEY: 'plaintext' } },
      { ...taskSecrets, grants: [{ ...grant, secret: 'plaintext' }] }, { ...taskSecrets, grants: [{ ...grant, name: 'bad-name' }] },
      { ...taskSecrets, grants: [{ ...grant, expiresAt: 'never' }] }]) {
      expect(runAssignmentSchema.safeParse({ ...base, taskSecrets: invalid }).success).toBe(false)
    }
  })

  it('bounds opaque task Secret grants in an assignment', () => {
    const grant = { name: 'VENDOR_KEY', capability: 'synthetic-opaque-grant', expiresAt: '2030-01-01T00:00:00.000Z', origin: 'https://api.example.com' }
    const taskSecrets = { version: 1, endpoint: 'https://mikka.example.com/v1/task-secrets/r1', grants: [grant], unavailable: [] }
    const assignment = { runId: 'r1', issueId: 'i1', deviceId: 'd1', repoId: 'repo', harness: 'codex', prompt: 'p', taskSecrets }
    const largest = 'x'.repeat(TASK_SECRET_MAX_TOKEN_BYTES)
    expect(runAssignmentSchema.safeParse({ ...assignment, taskSecrets: { ...taskSecrets, grants: [{ ...grant, capability: largest }] } }).success).toBe(true)
    for (const grants of [Array.from({ length: TASK_SECRET_MAX_CAPABILITIES + 1 }, () => grant),
      [{ ...grant, capability: largest + 'x' }], Array.from({ length: 4 }, () => ({ ...grant, capability: largest }))]) {
      expect(runAssignmentSchema.safeParse({ ...assignment, taskSecrets: { ...taskSecrets, grants } }).success).toBe(false)
    }
  })

  it("accepts every daemon-local state in a patch, including stopped", () => {
    expect(
      runPatchSchema.parse({ state: "stopped", stopReason: "turn_ended" })
    ).toEqual({ state: "stopped", stopReason: "turn_ended" })
  })
})

describe("daemon releases in the report answer", () => {
  it("passes plain versions and drops a malformed value instead of failing the report", () => {
    expect(deviceReportResultSchema.parse({ daemonVersions: { min: "0.0.299", latest: "0.0.331" } }).daemonVersions).toEqual({ min: "0.0.299", latest: "0.0.331" })
    for (const daemonVersions of [{ min: "0.0.299", latest: "0.0.332-beta.1" }, { latest: "0.0.331" }, "0.0.331", null])
      expect(deviceReportResultSchema.parse({ daemonVersions }).daemonVersions).toBeUndefined()
  })
  it("reports an update failure by code only", () => {
    const failure = { version: "0.0.331", code: "install_failed", at: "2026-11-02T21:00:00.000Z" }
    expect(daemonUpdateFailureSchema.parse(failure)).toEqual(failure)
    expect(daemonUpdateFailureSchema.safeParse({ ...failure, code: "npm ERR! 404" }).success).toBe(false)
  })
})

describe("git author identity schemas", () => {
  it("validates author name and email settings and run assignment gitIdentity", () => {
    expect(gitAuthorNameSchema.parse("")).toBe("")
    expect(gitAuthorNameSchema.parse("  Alice Smith  ")).toBe("Alice Smith")
    expect(gitAuthorEmailSchema.parse("")).toBe("")
    expect(gitAuthorEmailSchema.parse("  alice@example.com  ")).toBe("alice@example.com")

    for (const invalidName of ["   ", "a".repeat(101), "Alice\nBob", "Alice <bob@example.com>", "Alice\x00"]) {
      expect(gitAuthorNameSchema.safeParse(invalidName).success).toBe(false)
    }
    for (const invalidEmail of ["   ", "not-an-email", "alice@", "@example.com", "alice <a@b.com>", `a@${"x".repeat(255)}.com`]) {
      expect(gitAuthorEmailSchema.safeParse(invalidEmail).success).toBe(false)
    }

    expect(runGitIdentitySchema.parse({ name: "Alice", email: "alice@example.com" })).toEqual({
      name: "Alice",
      email: "alice@example.com",
    })
    expect(runGitIdentitySchema.safeParse({ name: "" }).success).toBe(false)
    expect(runGitIdentitySchema.safeParse({ email: "" }).success).toBe(false)
    expect(runGitIdentitySchema.safeParse({ name: "Alice", unknown: true }).success).toBe(false)

    const base = { runId: "r1", issueId: "i1", deviceId: "d1", repoId: "repo", harness: "codex" as const, prompt: "p" }
    expect(runAssignmentSchema.parse({ ...base, gitIdentity: { name: "Alice", email: "alice@example.com" } }).gitIdentity).toEqual({
      name: "Alice",
      email: "alice@example.com",
    })
  })
})

describe("thread checkout command and receipt schemas", () => {
  const attemptId = "10000000-0000-4000-8000-000000000001"
  const command = {
    attemptId,
    threadId: "thread-1",
    repositories: [{ key: "v2/github.com/owner/project", baseBranch: "main" }],
  }

  it("accepts valid threadCheckout commands, receipts, and checkoutReady flags", () => {
    expect(threadCheckoutCommandSchema.parse(command)).toEqual(command)
    expect(runCommandsResponse.parse({ commands: [], threadCheckout: command }).threadCheckout).toEqual(command)
    expect(runCommandsResponse.parse({ commands: [] }).threadCheckout).toBeUndefined()
    for (const state of ["ready", "failed"] as const) {
      const receipt = { attemptId, state }
      expect(threadCheckoutReceiptSchema.parse(receipt)).toEqual(receipt)
      expect(runCommandsAck.parse({ delivered: [], threadCheckout: receipt }).threadCheckout).toEqual(receipt)
    }
    const threadId = "20000000-0000-4000-8000-000000000002"
    const assignment = {
      runId: "r1", issueId: "i1", threadId, deviceId: "d1", repoId: "repo", harness: "mock" as const, prompt: "p",
      projectEnvironment: { id: attemptId, revision: 1, threadScoped: true as const, checkoutReady: true as const },
    }
    expect(runAssignmentSchema.parse(assignment).projectEnvironment?.checkoutReady).toBe(true)
    expect(runAssignmentSchema.safeParse({
      ...assignment, projectEnvironment: { ...assignment.projectEnvironment, checkoutReady: false },
    }).success).toBe(false)
  })

  it("rejects malformed threadCheckout commands and receipts", () => {
    for (const invalid of [
      { ...command, attemptId: "not-a-uuid" },
      { ...command, threadId: "" },
      { ...command, repositories: [] },
      { ...command, repositories: [{ key: "", baseBranch: null }] },
      { ...command, repositories: [{ key: "v2/github.com/owner/project", baseBranch: "" }] },
      { ...command, extra: true },
    ]) {
      expect(threadCheckoutCommandSchema.safeParse(invalid).success).toBe(false)
    }
    for (const invalid of [
      { attemptId: "not-a-uuid", state: "ready" },
      { attemptId, state: "pending" },
      { attemptId, state: "ready", extra: true },
    ]) {
      expect(threadCheckoutReceiptSchema.safeParse(invalid).success).toBe(false)
    }
  })
})
