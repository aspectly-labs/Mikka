// Real adapters/Claude Agent SDK with offline native CLI protocol fixtures.
// These tests run on a non-root Linux runner and never contact a provider.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, expect, it, vi } from 'vitest'
import { defaultRunPolicy, type RunAssignment } from '@mikka/protocol'
import { createHostedBotRunner } from '../src/subscription-hosted-runner'
import { MemoryServer } from './memory-server'
import { createLogger } from '../src/log'
import { ComputerBroker } from '../src/computer/broker.mjs'
import { ToolApprovalGate } from '../src/agents/tool-approval'
import { Daemon } from '../src/main'
import { RunJournal } from '../src/runs/journal'
import { runRuntimeTimings } from '../src/run-runtime-timing'
import { cleanupTempDirs, subscriptionClaim, makeRepo, tempDir, waitFor } from './helpers'

const runners: Array<{ dispose(): Promise<void> }> = []
afterEach(async () => {
  await Promise.all(runners.splice(0).map(r => r.dispose()))
  cleanupTempDirs()
})
const loopbackGatewayPattern = (harness: 'codex' | 'claude_code') =>
  harness === 'codex'
    ? /^http:\/\/127\.0\.0\.1:\d+\/api\/model-gateway\/openai\/v1$/
    : /^http:\/\/127\.0\.0\.1:\d+\/api\/model-gateway\/anthropic$/
async function fixture(harness: 'codex' | 'claude_code' = 'claude_code', collectCliTiming?: boolean) {
  const root = tempDir('machine-direct-'), stateDir = join(root, 'adapters'), home = join(root, 'home')
  mkdirSync(stateDir); mkdirSync(home)
  const runId = randomUUID(), deviceId = randomUUID(), cwd = await makeRepo()
  const never = vi.fn(async () => { throw Error('No operation may contact Mikka for credentials or proxying') })
  const link = Object.assign(new MemoryServer(deviceId).link(), {
    nativeContext: never, githubLease: never,
  })
  const fixtureName = harness === 'codex' ? 'fake-codex-subscription.mjs' : 'fake-claude-subscription.mjs'
  const binary = join(root, fixtureName)
  copyFileSync(resolve(import.meta.dirname, 'fakes', fixtureName), binary)
  chmodSync(binary, 0o700)
  const assignment: RunAssignment = { runId, deviceId, issueId: randomUUID(), repoId: randomUUID(), baseBranch: 'main',
    harness, prompt: 'hello', model: 'fixture-model',
    taskEnv: { FIXTURE_MACHINE_AUTH: '1', FIXTURE_MACHINE_VALUE: 'ordinary-machine-environment' },
    ...subscriptionClaim(harness === 'codex' ? 'openai' : 'anthropic'),
    subscriptionContext: { route: harness === 'codex' ? 'codex_cli' : 'claude_code_cli', accountId: 'fixture-account', revision: 2,
      modelId: 'fixture-model', expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
  }
  const gateway = assignment.modelCredential!
  const gate = new ToolApprovalGate(runId, { isLive: () => true })
  const options = { runId, toolApproval: gate, cwd, prompt: 'hello', model: 'fixture-model',
    env: { PATH: process.env.PATH!, HOME: home, CODEX_HOME: join(home, '.codex'), XDG_CONFIG_HOME: join(home, '.config'), GH_CONFIG_DIR: join(home, '.config', 'gh') }, log: createLogger({ level: 'silent' }) }
  const config = join(home, harness === 'codex' ? '.codex' : '.claude')
  const journal = new RunJournal(join(root, 'runs.json'))
  const runner = await createHostedBotRunner({ stateDir, link, journal, binaries: { [harness]: binary }, collectCliTiming })
  runners.push(runner)
  return { root, stateDir, gateway, home, cwd, config, link, journal, never, binary, assignment, options, gate, runner }
}
const collect = async (session: Awaited<ReturnType<Awaited<ReturnType<typeof createHostedBotRunner>>['start']>>) => {
  const events = []; for await (const event of session.events()) events.push(event); return events
}

for (const harness of ['codex', 'claude_code'] as const) {
  it.each(['subscription', 'api_key'] as const)(`${harness} uses only the admitted %s gateway credential in the child process`, async source => {
    const f = await fixture(harness)
    if (source === 'api_key') {
      delete f.assignment.subscriptionBinding
      delete f.assignment.subscriptionContext
    }
    const other = {
      ANTHROPIC_API_KEY: 'other', ANTHROPIC_BASE_URL: 'https://other.invalid', ANTHROPIC_AUTH_TOKEN: 'other',
      ANTHROPIC_CUSTOM_HEADERS: 'Authorization: other', ANTHROPIC_PROFILE: 'other',
      CLAUDE_CODE_OAUTH_TOKEN: 'other', CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '4', CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_USE_FOUNDRY: '1', CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '0',
      OPENAI_API_KEY: 'other', OPENAI_BASE_URL: 'https://other.invalid', CODEX_API_KEY: 'other', MIKKA_MODEL_API_KEY: 'other',
    }
    f.assignment.taskEnv = { ...f.assignment.taskEnv, ...other }
    // Record only the names that reached the offline CLI. The fixture
    // independently verifies the endpoint and hashes the synthetic token.
    copyFileSync(f.binary, join(f.root, 'delegate.mjs'))
    const observed = join(f.root, 'auth-names.json')
    writeFileSync(f.binary, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
const names = ${JSON.stringify(Object.keys(other))}.filter(name => name in process.env)
writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ names, managed: process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST === '1' }))
await import('./delegate.mjs')
`)
    const session = await f.runner.start(f.assignment, { ...f.options, env: { ...f.options.env, ...other } })
    expect((await collect(session)).at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded' })
    expect(JSON.parse(readFileSync(observed, 'utf8'))).toEqual(harness === 'codex'
      ? { names: ['MIKKA_MODEL_API_KEY'], managed: false }
      : { names: ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST'], managed: true })
    if (f.gateway.kind !== 'provider') throw Error('missing gateway credentials')
    const auth = JSON.parse(readFileSync(join(f.config, 'fixture-auth.json'), 'utf8')) as { tokenSha: string; baseUrl: string }
    expect(auth.baseUrl).toMatch(loopbackGatewayPattern(harness))
    expect(auth.tokenSha).toMatch(/^[a-f0-9]{64}$/)
    // Upstream gateway key stays inside SessionGateway and never enters the CLI environment.
    expect(auth.tokenSha).not.toBe(createHash('sha256').update(f.gateway.key).digest('hex'))
    expect(f.never).not.toHaveBeenCalled()
  })

  it.each(['default', 'acceptance_host', 'repository'] as const)(`${harness} collects CLI timing only for an explicit diagnostic opt-in (%s)`, async source => {
    const f = await fixture(harness, source === 'acceptance_host' ? true : undefined)
    // Normal personal-device claims have no cloud-only task environment.
    delete f.assignment.taskEnv
    if (source === 'repository') f.assignment.taskEnv = { CLOUD_STARTUP_TIMING: '1' }
    const before = structuredClone(f.assignment)
    const observation = runRuntimeTimings.begin(f.assignment.runId, f.assignment.deviceId, harness)
    try {
      const session = await f.runner.start(f.assignment, { ...f.options,
        env: { ...f.options.env, FIXTURE_MACHINE_AUTH: '1' } })
      expect((await collect(session)).at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded' })
      const receipt = observation.finish()!
      if (source === 'default') {
        expect(receipt.officialCliTiming).toBeUndefined()
        expect(receipt.mcpHttpTiming).toBeUndefined()
      }
      else expect(receipt.officialCliTiming).toMatchObject({ harness, source: 'official_cli_otlp',
        collection: 'best_effort', flush: 'not_confirmed', cliExitObserved: true, events: [] })
      expect(f.assignment).toEqual(before)
      expect(f.never).not.toHaveBeenCalled()
    } finally { observation.close() }
  })
}

it.each([true, false])('Codex clears inherited compression only with timing enabled (%s)', async enabled => {
  const f = await fixture('codex', enabled)
  const options = { ...f.options, env: { ...f.options.env, FIXTURE_TIMING_ENV: '1',
    OTEL_EXPORTER_OTLP_LOGS_COMPRESSION: 'none' } }
  f.assignment.taskEnv = { ...f.assignment.taskEnv, OTEL_EXPORTER_OTLP_COMPRESSION: 'gzip' }
  const assignmentBefore = structuredClone(f.assignment), envBefore = { ...options.env }
  expect((await collect(await f.runner.start(f.assignment, options))).at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded' })
  expect(JSON.parse(readFileSync(join(f.config, 'fixture-timing-env.json'), 'utf8'))).toEqual({
    logsCompression: enabled ? null : 'none', genericCompression: enabled ? null : 'gzip', exporterConfigured: enabled,
  })
  expect(f.assignment).toEqual(assignmentBefore)
  expect(options.env).toEqual(envBefore)
  expect(f.never).not.toHaveBeenCalled()
})

it.each(['codex', 'claude_code'] as const)('%s consumes claim credentials and uses ordinary HOME/env/Git without a separate credential lease', async harness => {
  const f = await fixture(harness)
  if (harness === 'codex') {
    writeFileSync(join(f.root, 'codex-code-mode-host'), '#!/bin/sh\nprintf code-mode-host-ready\n', { mode: 0o700 })
  }
  const session = await f.runner.start(f.assignment, { ...f.options, prompt: 'PROBE_MACHINE' })
  const events = await collect(session)
  expect(events.at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded', sessionIdle: true })
  expect(f.never).not.toHaveBeenCalled()
  const auth = JSON.parse(readFileSync(join(f.config, 'fixture-auth.json'), 'utf8')) as { tokenSha: string; baseUrl: string }
  expect(auth.baseUrl).toMatch(loopbackGatewayPattern(harness))
  expect(auth.tokenSha).not.toBe(createHash('sha256').update(f.gateway.key).digest('hex'))
  expect(JSON.parse(readFileSync(join(f.config, 'fixture-machine.json'), 'utf8')))
    .toEqual({ home: f.home, cwd: realpathSync(f.cwd), value: 'ordinary-machine-environment', git: realpathSync(join(f.cwd, '.git')),
      ...(harness === 'codex' ? { companion: 'code-mode-host-ready' } : {}) })
  expect(execFileSync('git', ['config', 'mikka.machineProbe'], { cwd: f.cwd, encoding: 'utf8' }).trim()).toBe('actual-directory')
  for (const path of ['runtime-git', 'runtime-home', 'native-home', 'codex-home', 'verify-git'])
    expect(existsSync(join(f.stateDir, 'runs', f.assignment.runId, path))).toBe(false)
  expect(existsSync(join(f.stateDir, 'native-brokers'))).toBe(false)
  const ledger = readFileSync(join(f.stateDir, 'native-ledgers', f.assignment.runId + '.json'), 'utf8')
  expect(JSON.parse(ledger)).toMatchObject({ scope: { ownerId: 'fixture-owner', accountId: 'fixture-account' }, sessionId: session.sessionId })
  expect(ledger + JSON.stringify(events)).not.toContain(f.gateway.key)
  const checked = await f.runner.command(f.cwd, 'git config mikka.verifyProbe actual-directory && printf ready > verify-probe', false, 10_000)
  expect(checked).toMatchObject({ exitCode: 0, timedOut: false, timing: { createMs: 0 } })
  expect(execFileSync('git', ['config', 'mikka.verifyProbe'], { cwd: f.cwd, encoding: 'utf8' }).trim()).toBe('actual-directory')
  expect(readFileSync(join(f.cwd, 'verify-probe'), 'utf8')).toBe('ready')
})

it.each(['codex', 'claude_code'] as const)('%s uses a delivered GitHub credential even when MCP was unavailable', async harness => {
  const f = await fixture(harness)
  f.assignment.github = { endpoint: 'https://mikka.example/api/runs/github-token', repository: 'owner/repo', branch: 'mikka/test',
    token: 'synthetic-actual-github-token', expiresAt: null }
  const ghDir = join(f.home, '.config', 'gh'); mkdirSync(ghDir, { recursive: true })
  writeFileSync(join(ghDir, 'hosts.yml'), 'enterprise.example:\n    oauth_token: keep-enterprise\n')
  const events = await collect(await f.runner.start(f.assignment, f.options))
  expect(events.at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded' })
  expect(f.never).not.toHaveBeenCalled()
  const native = readFileSync(join(ghDir, 'hosts.yml'), 'utf8')
  expect(native).toContain('synthetic-actual-github-token')
  expect(native).toContain('keep-enterprise')
  expect(existsSync(join(f.stateDir, 'runs', f.assignment.runId, 'github', 'bin', 'gh'))).toBe(false)
})

it.each(['codex', 'claude_code'] as const)('%s forwards the active turn credential through SessionGateway across warm key rotation without exposing raw keys', async harness => {
  const f = await fixture(harness)
  const observedAuth: string[] = []
  const upstream = createServer((req, res) => {
    observedAuth.push(String(harness === 'codex' ? req.headers.authorization : req.headers['x-api-key']))
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const port = (upstream.address() as AddressInfo).port
  const upstreamBaseUrl = `http://127.0.0.1:${port}/api/model-gateway/${harness === 'codex' ? 'openai/v1' : 'anthropic'}`
  const key1 = 'mkg_' + '1'.repeat(43)
  const key2 = 'mkg_' + '2'.repeat(43)
  try {
    f.assignment.modelCredential = { kind: 'provider', protocol: harness === 'codex' ? 'openai' : 'anthropic', baseUrl: upstreamBaseUrl, key: key1 }
    const s1 = await f.runner.start(f.assignment, { ...f.options, prompt: 'PROBE_GATEWAY' })
    expect((await collect(s1)).at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded', sessionIdle: true })
    const p1 = JSON.parse(readFileSync(join(f.config, 'fixture-process.json'), 'utf8')) as { pid: number; prompts: number }
    const auth = JSON.parse(readFileSync(join(f.config, 'fixture-auth.json'), 'utf8')) as { tokenSha: string; baseUrl: string }
    expect(auth.baseUrl).toMatch(loopbackGatewayPattern(harness))
    expect(auth.tokenSha).not.toBe(createHash('sha256').update(key1).digest('hex'))
    expect(observedAuth).toEqual([harness === 'codex' ? `Bearer ${key1}` : key1])

    // Record Turn 1 in journal so Turn 2 passes hosted continuation scope checks.
    f.journal.put({ assignment: f.assignment, state: 'succeeded', sessionId: s1.sessionId, worktree: f.cwd, lastSeq: 0, error: null, updatedAt: new Date().toISOString() })
    const run2Id = randomUUID()
    const assignment2: RunAssignment = {
      ...f.assignment, runId: run2Id, continuesRunId: f.assignment.runId, resumeSessionId: s1.sessionId,
      requireSessionResume: true, followUp: 'PROBE_GATEWAY', prompt: 'FULL BRIEF MUST NOT REPLAY',
      modelCredential: { ...f.assignment.modelCredential, key: key2 },
    }
    const s2 = await f.runner.start(assignment2, {
      ...f.options, runId: run2Id, toolApproval: new ToolApprovalGate(run2Id, { isLive: () => true }),
      requireSessionResume: true,
      continueSession: { runId: f.assignment.runId, sessionId: s1.sessionId, message: 'PROBE_GATEWAY' },
    })
    expect(s2.sessionId).toBe(s1.sessionId)
    expect((await collect(s2)).at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded', sessionIdle: true })
    const p2 = JSON.parse(readFileSync(join(f.config, 'fixture-process.json'), 'utf8')) as { pid: number; prompts: number }
    expect(p2).toEqual({ pid: p1.pid, prompts: 2 })
    expect(observedAuth).toEqual([
      harness === 'codex' ? `Bearer ${key1}` : key1,
      harness === 'codex' ? `Bearer ${key2}` : key2,
    ])
    expect(existsSync(join(f.stateDir, 'native-brokers'))).toBe(false)
    expect(f.never).not.toHaveBeenCalled()
  } finally {
    await new Promise<void>(resolve => upstream.close(() => resolve()))
  }
})

it.each([
  ['codex', 'subscription'], ['claude_code', 'subscription'],
  ['codex', 'api_key'], ['claude_code', 'api_key'],
] as const)('%s starts an owned desktop with %s credentials without changing the credential owner', async (harness, source) => {
  const f = await fixture(harness)
  const binding = structuredClone(f.assignment.subscriptionBinding!)
  f.assignment.policy = { ...defaultRunPolicy(), permissions: { ...defaultRunPolicy().permissions, computer_use: 'allow' } }
  f.assignment.computer = { botId: randomUUID(), ownerId: 'fixture-owner', display: ':2' }
  if (source === 'api_key') {
    delete f.assignment.subscriptionBinding; delete f.assignment.subscriptionContext
    f.assignment.modelCredential = { kind: 'provider', protocol: harness === 'codex' ? 'openai' : 'anthropic',
      baseUrl: 'https://provider.example/v1', key: 'fixture-direct-provider-key' }
  }
  const before = structuredClone(f.assignment)
  // Use the real local grant code. This fixture sends no desktop action, so
  // it needs neither a listening socket nor a display/provider process.
  const broker = new ComputerBroker({ socketPath: join(f.root, 'computer.sock'),
    driver: { installed: true, version: 'fixture', path: '/fake', fingerprint: 'f'.repeat(64) },
    permitted: (runId: string) => runId === f.assignment.runId,
  })
  const spec = vi.spyOn(broker, 'spec'), revoke = vi.spyOn(broker, 'revoke')
  const runner = await createHostedBotRunner({ stateDir: f.stateDir, link: f.link, binaries: { [harness]: f.binary }, computerBroker: broker })
  runners.push(runner)
  try {
    const session = await runner.start(f.assignment, { ...f.options, policy: f.assignment.policy })
    expect((await collect(session)).at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded' })
    expect(JSON.parse(readFileSync(join(f.config, 'fixture-process.json'), 'utf8')).prompts).toBe(1)
    expect(spec).toHaveBeenCalledExactlyOnceWith(f.assignment.runId, 'allow', { display: ':2' })
    expect(revoke).toHaveBeenCalledExactlyOnceWith(spec.mock.results[0]!.value!.token)
    const ledger = join(f.stateDir, 'native-ledgers', f.assignment.runId + '.json')
    if (source === 'subscription') {
      expect(JSON.parse(readFileSync(ledger, 'utf8'))).toMatchObject({ sessionId: session.sessionId, scope: {
        runId: f.assignment.runId, bindingId: binding.bindingId, ownerId: binding.ownerId,
        workspaceId: binding.workspaceId, consumerId: binding.consumerId, route: binding.route,
        accountId: 'fixture-account', modelId: 'fixture-model', revision: 2,
      } })
    } else expect(existsSync(ledger)).toBe(false)
    const auth = JSON.parse(readFileSync(join(f.config, 'fixture-auth.json'), 'utf8')) as { tokenSha: string; baseUrl: string }
    expect(auth.baseUrl).toMatch(loopbackGatewayPattern(harness))
    expect(auth.tokenSha).not.toBe(createHash('sha256').update(source === 'subscription' ? f.gateway.key : 'fixture-direct-provider-key').digest('hex'))
    expect(f.assignment).toEqual(before)
    expect(f.never).not.toHaveBeenCalled()
  } finally { await broker.close() }
})

it.each(['codex', 'claude_code'] as const)('%s refuses a subscription desktop before CLI startup when its broker is missing', async harness => {
  const f = await fixture(harness)
  f.assignment.policy = { ...defaultRunPolicy(), permissions: { ...defaultRunPolicy().permissions, computer_use: 'allow' } }
  f.assignment.computer = { botId: randomUUID(), ownerId: 'fixture-owner', display: ':2' }
  await expect(f.runner.start(f.assignment, { ...f.options, policy: f.assignment.policy })).rejects.toMatchObject({
    code: 'subscription_hosted_runtime_unavailable', detail: 'computer_unavailable',
  })
  expect(existsSync(join(f.config, 'fixture-process.json'))).toBe(false)
  expect(f.never).not.toHaveBeenCalled()
})

it.each(['codex', 'claude_code'] as const)('%s stops its actual CLI immediately after a local pushed stop', async harness => {
  const f = await fixture(harness)
  const session = await f.runner.start(f.assignment, { ...f.options, prompt: 'HANG' })
  const finished = collect(session)
  const file = join(f.config, 'fixture-process.json')
  const receipt = await waitFor(() => existsSync(file) && JSON.parse(readFileSync(file, 'utf8')) as { pid: number; prompts: number })
  const kill = vi.spyOn(process, 'kill')
  try {
    const began = Date.now(); f.gate.revoke()
    await finished
    expect(Date.now() - began).toBeLessThan(5000)
    expect(kill.mock.calls.filter(([pid]) => pid === -receipt.pid).map(([, signal]) => signal))
      .toEqual(['SIGTERM', 'SIGKILL'])
  } finally { kill.mockRestore() }
  expect(() => process.kill(receipt.pid, 0)).toThrow()
  expect(f.never).not.toHaveBeenCalled()
  await expect(session.send('must never be delivered')).rejects.toThrow()
})

it.each(['route', 'model', 'missing-context', 'stopped'] as const)('refuses %s before any CLI receives the prompt', async reason => {
  // The trusted diagnostic switch must not weaken the ordinary run gates.
  const f = await fixture('claude_code', true)
  if (reason === 'route') f.assignment.subscriptionContext!.route = 'codex_cli'
  if (reason === 'model') f.assignment.model = 'wrong-model'
  if (reason === 'missing-context') delete f.assignment.subscriptionContext
  if (reason === 'stopped') f.gate.revoke()
  await expect(f.runner.start(f.assignment, f.options)).rejects.toThrow()
  expect(existsSync(join(f.config, 'fixture-process.json'))).toBe(false)
  expect(f.never).not.toHaveBeenCalled()
})

it('rejects a direct provider key for subscriptions before starting the CLI', async () => {
  const f = await fixture()
  f.assignment.modelCredential!.key = 'fixture-direct-provider-key'
  await expect(f.runner.start(f.assignment, f.options)).rejects.toThrow()
  expect(existsSync(join(f.config, 'fixture-process.json'))).toBe(false)
  expect(f.never).not.toHaveBeenCalled()
})

it('Claude uses the exact catalogue model from the claim without a remote check', async () => {
  const f = await fixture()
  const model = 'claude-haiku-5-5'
  f.assignment.model = model
  f.assignment.subscriptionContext!.modelId = model
  expect((await collect(await f.runner.start(f.assignment, { ...f.options, model }))).at(-1))
    .toMatchObject({ type: 'exit', outcome: 'succeeded' })
  expect(f.never).not.toHaveBeenCalled()
  expect(JSON.parse(readFileSync(join(f.stateDir, 'native-ledgers', f.assignment.runId + '.json'), 'utf8')).scope.modelId).toBe(model)
})

it.each(['codex', 'claude_code'] as const)('the %s runner refuses a model different from its prepared credential lease', async harness => {
  const f = await fixture(harness)
  await expect(f.runner.start(f.assignment, { ...f.options, model: 'another-model' })).rejects.toThrow()
  expect(existsSync(join(f.config, 'fixture-process.json'))).toBe(false)
  expect(f.never).not.toHaveBeenCalled()
})

it.each([
  ['codex', 'allow'], ['codex', 'deny'],
  ['claude_code', 'allow'], ['claude_code', 'deny'],
] as const)('retains local %s computer policy %s without server authorization', async (harness, permission) => {
  const f = await fixture(harness); let executions = 0
  const broker = new ComputerBroker({ socketPath: join(f.root, 'computer.sock'),
    driver: { installed: true, version: 'fixture', path: '/fake', fingerprint: 'f'.repeat(64) }, permitted: () => true,
    execute: async (_driver, call, display) => { executions++; expect(display).toBe(':2'); return { content: [{ type: 'text', text: JSON.stringify(call) }] } },
  })
  await broker.listen()
  try {
    f.assignment.policy = { ...defaultRunPolicy(), permissions: { ...defaultRunPolicy().permissions, computer_use: permission } }
    f.assignment.computer = { botId: randomUUID(), ownerId: 'fixture-owner', display: ':2' }
    const runner = await createHostedBotRunner({ stateDir: f.stateDir, link: f.link, binaries: { [harness]: f.binary }, computerBroker: broker })
    runners.push(runner)
    const started = runner.start(f.assignment, { ...f.options, policy: f.assignment.policy, prompt: 'COMPUTER' })
    if (permission === 'deny') {
      await expect(started).rejects.toThrow(); expect(executions).toBe(0); return
    }
    const finished = collect(await started)
    expect((await finished).at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded' })
    expect(executions).toBe(1)
    expect(f.never).not.toHaveBeenCalled()
  } finally { await broker.close() }
})

it.each([true, false])('advertises hosted execution only with the installed local gate factory: %s', async available => {
  const f = await fixture()
  f.link.prepareRunToolApproval = available ? async assignment => new ToolApprovalGate(assignment.runId, { isLive: () => true }) : undefined
  const registered = vi.spyOn(f.link, 'registerDevice')
  const daemon = new Daemon({ dataDir: join(f.root, 'daemon'), flavor: 'dev', link: f.link, credential: 'synthetic-device', hostedSubscriptions: true,
    harnessBinaries: { claude_code: f.binary }, quotaSource: null, modelProbe: false, log: createLogger({ level: 'silent' }) })
  try {
    await daemon.start(); await daemon.syncWithServer()
    const advertised = registered.mock.calls.at(-1)?.[1].harnesses.find(info => info.harness === 'claude_code')
    expect(advertised?.installed).toBe(true)
    expect(advertised?.subscriptionBroker).toBe(true)
    expect(advertised?.subscriptionModelCatalogue).toBe(true)
    expect(advertised?.toolApproval).toBe(available ? true : undefined)
    expect(f.never).not.toHaveBeenCalled()
  } finally { await daemon.stop() }
})
