import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RunAssignment, RunCompletion } from '@mikka/protocol'
import { CodexAdapter } from '../src/adapters/codex'
import type { AgentAdapter, AgentEvent, ExitEvent, StartOptions } from '../src/adapters/types'
import { EventQueue, spawnCli } from '../src/agents/child'
import { LocalSessions, LocalTurns } from '../src/agents/local-sessions'
import { SessionGateway } from '../src/agents/session-gateway'
import { ToolApprovalGate } from '../src/agents/tool-approval'
import { runCli } from '../src/cli'
import { buildChildEnv } from '../src/env'
import { writeJsonAtomic } from '../src/fs-util'
import { HarnessInventory } from '../src/harnesses'
import { createLogger } from '../src/log'
import { Daemon } from '../src/main'
import { parseCursorSessionModels, probeHarnessModels } from '../src/model-probe'
import type { OutboxItem } from '../src/outbox'
import { daemonPaths } from '../src/paths'
import { runPolicy } from '../src/permissions'
import { RunJournal } from '../src/runs/journal'
import { RunSupervisor, type SupervisorDeps } from '../src/runs/supervisor'
import { createHostedBotRunner } from '../src/subscription-hosted-runner'
import { WorktreeManager } from '../src/worktrees'
import { cleanupTempDirs, makeRepo, subscriptionClaim, tempDir, waitFor } from './helpers'
import { MemoryServer } from './memory-server'

const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  cleanupTempDirs()
})

describe('SessionGateway loopback credential proxy', () => {
  it('swaps upstream bearer and API-key credentials across turns and fails closed while idle or unauthorized', async () => {
    const received: Array<{ path: string; auth?: string; apiKey?: string }> = []
    const upstream = createServer((req, res) => {
      received.push({
        path: req.url ?? '',
        auth: req.headers.authorization,
        apiKey: typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise<void>(accept => upstream.listen(0, '127.0.0.1', accept))
    cleanups.push(() => new Promise<void>(accept => upstream.close(() => accept())))
    const port = (upstream.address() as AddressInfo).port

    const gateway = new SessionGateway('openai')
    const local = await gateway.listen()
    cleanups.push(() => gateway.close())

    // Idle (unbound) returns 503 for valid local secret and 401 for wrong secret.
    const unauth = await fetch(`${local.baseUrl}/responses`, { headers: { authorization: 'Bearer wrong' } })
    expect(unauth.status).toBe(401)
    const missing = await fetch(`${local.baseUrl.replace('/api/model-gateway/openai/v1', '/other')}`, {
      headers: { authorization: `Bearer ${local.key}` },
    })
    expect(missing.status).toBe(404)
    const idle = await fetch(`${local.baseUrl}/responses`, { headers: { authorization: `Bearer ${local.key}` } })
    expect(idle.status).toBe(503)

    // Turn 1 credential binding
    const key1 = 'mkg_' + 'a'.repeat(43)
    const key2 = 'mkg_' + 'b'.repeat(43)
    const upstreamBase = `http://127.0.0.1:${port}/api/model-gateway/openai/v1`
    gateway.bind({ kind: 'provider', protocol: 'openai', baseUrl: upstreamBase, key: key1 })
    const r1 = await fetch(`${local.baseUrl}/responses?stream=true`, {
      method: 'POST',
      headers: { authorization: `Bearer ${local.key}`, 'x-api-key': local.key },
      body: '{}',
    })
    expect(r1.status).toBe(200)

    // Unbind between turns immediately fails closed again.
    gateway.unbind()
    const between = await fetch(`${local.baseUrl}/responses`, { headers: { authorization: `Bearer ${local.key}` } })
    expect(between.status).toBe(503)

    // Turn 2 rotated credential uses the exact same loopback URL & local secret.
    gateway.bind({ kind: 'provider', protocol: 'openai', baseUrl: upstreamBase, key: key2 })
    const r2 = await fetch(`${local.baseUrl}/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${local.key}` },
      body: '{}',
    })
    expect(r2.status).toBe(200)
    expect(received).toEqual([
      { path: '/api/model-gateway/openai/v1/responses?stream=true', auth: `Bearer ${key1}`, apiKey: key1 },
      { path: '/api/model-gateway/openai/v1/responses', auth: `Bearer ${key2}`, apiKey: undefined },
    ])
  })

  it('rejects path traversal, encoded dot segments, and duplicate auth headers without forwarding upstream', async () => {
    const upstreamHits: string[] = []
    const upstream = createServer((req, res) => {
      upstreamHits.push(req.url ?? '')
      res.writeHead(200)
      res.end('ok')
    })
    await new Promise<void>(accept => upstream.listen(0, '127.0.0.1', accept))
    cleanups.push(() => new Promise<void>(accept => upstream.close(() => accept())))
    const upPort = (upstream.address() as AddressInfo).port

    const gateway = new SessionGateway('openai')
    const local = await gateway.listen()
    cleanups.push(() => gateway.close())
    const gwPort = Number(new URL(local.baseUrl).port)
    gateway.bind({
      kind: 'provider',
      protocol: 'openai',
      baseUrl: `http://127.0.0.1:${upPort}/api/model-gateway/openai/v1`,
      key: 'mkg_' + 'c'.repeat(43),
    })

    const { request: httpRequest } = await import('node:http')
    const rawReq = (path: string, headers: Record<string, string | string[]>) =>
      new Promise<number>((accept, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port: gwPort, path, headers }, res => {
          res.resume()
          res.once('end', () => accept(res.statusCode ?? 0))
        })
        req.once('error', reject)
        req.end()
      })

    expect(await rawReq('/api/model-gateway/openai/v1/../../admin', { authorization: `Bearer ${local.key}` })).toBe(400)
    expect(await rawReq('/api/model-gateway/openai/v1/%2e%2e/admin', { authorization: `Bearer ${local.key}` })).toBe(400)
    expect(await rawReq('/api/model-gateway/openai/v1/responses', {
      'x-api-key': [local.key, 'spoofed'],
    })).toBe(401)
    expect(upstreamHits).toEqual([])
  })

  it('syncs Cursor isolated cursor-home on detach and rolls back lastRunId when a warm send rejects', async () => {
    const stateDir = tempDir(), cwd = await makeRepo()
    const baseOpts = (runId: string): StartOptions => ({
      runId, cwd, prompt: 'test', localCli: true as const,
      env: buildChildEnv({ runId }), log: createLogger({ level: 'silent' }),
      toolApproval: new ToolApprovalGate(runId, { isLive: () => true }),
    })

    const rootDir = join(stateDir, 'runs', 'cursor-r1', 'cursor-home', 'chats')
    mkdirSync(rootDir, { recursive: true })
    writeFileSync(join(rootDir, 'thread.json'), '{"id":"c1"}')
    const turns = new LocalTurns('cursor', stateDir, baseOpts('cursor-r1'))
    cleanups.push(() => turns.close())

    const queue = new EventQueue()
    expect(turns.idle(queue, { outcome: 'succeeded' })).toBe(true)

    const okSession = {
      sessionId: 'cursor-sess-1',
      events: async function* () {},
      async cancel() {},
      async send() {},
    }
    await turns.next(okSession, {
      ...baseOpts('cursor-r2'),
      continueSession: { runId: 'cursor-r1', sessionId: 'cursor-sess-1', message: 'turn 2' },
    }, stateDir, 'cursor')

    const queue2 = new EventQueue()
    expect(turns.idle(queue2, { outcome: 'succeeded' })).toBe(true)
    const failingSession = {
      ...okSession,
      async send() { throw new Error('warm pipe broken') },
    }
    await expect(turns.next(failingSession, {
      ...baseOpts('cursor-r3-failed'),
      continueSession: { runId: 'cursor-r2', sessionId: 'cursor-sess-1', message: 'turn 3' },
    }, stateDir, 'cursor')).rejects.toThrow('warm pipe broken')

    // Detach must sync cursor-home into cursor-r2 (last succeeded turn), NOT cursor-r3-failed.
    turns.syncHistoryAfterDetach()
    expect(readFileSync(join(stateDir, 'runs', 'cursor-r2', 'cursor-home', 'chats', 'thread.json'), 'utf8')).toBe('{"id":"c1"}')
    expect(() => readFileSync(join(stateDir, 'runs', 'cursor-r3-failed', 'cursor-home', 'chats', 'thread.json'), 'utf8')).toThrow()
  })
})

describe('Persistent session edge cases (dead-process fallback, pauseGoal, quota, safePoint)', () => {
  it('falls back cleanly to native resume when an idle local Codex process is killed externally', async () => {
    const home = tempDir(), cwd = await makeRepo(), stateDir = join(home, 'adapters')
    mkdirSync(join(home, '.codex'))
    vi.stubEnv('CODEX_HOME', join(home, '.codex'))
    const cli = resolve(import.meta.dirname, 'fakes/fake-codex.mjs')
    const binary = join(home, 'codex')
    const launches = join(home, 'launches')
    writeFileSync(binary, `#!/bin/sh\necho $$ >> "${launches}"\nexec "${process.execPath}" "${cli}" "$@"\n`, { mode: 0o755 })
    const adapter = new CodexAdapter({ stateDir, binary, spawnCli })
    const sessions = new LocalSessions()
    cleanups.push(() => sessions.stop())

    const opts = (runId: string): StartOptions => ({
      runId, cwd, prompt: 'SUBMIT', model: 'requested-model', nativeInput: true, localCli: true as const,
      env: { ...buildChildEnv({ runId }), HOME: home },
      log: createLogger({ level: 'silent' }),
      toolApproval: new ToolApprovalGate(runId, { isLive: () => true }),
    })

    const s1 = await sessions.start(adapter, opts('turn-1'), stateDir)
    const e1: AgentEvent[] = []
    for await (const ev of s1.events()) e1.push(ev)
    expect(e1.at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded', sessionIdle: true })
    const [pid1] = readFileSync(launches, 'utf8').trim().split('\n').map(Number)
    expect(pid1).toBeGreaterThan(0)

    // Kill the warm CLI externally while idle and wait for exit.
    process.kill(pid1!, 'SIGKILL')
    await waitFor(() => {
      try { process.kill(pid1!, 0); return false } catch { return true }
    }, 3_000)

    const s2 = await sessions.start(adapter, {
      ...opts('turn-2'),
      continueSession: { runId: 'turn-1', sessionId: s1.sessionId, message: 'SUBMIT after crash' },
    }, stateDir)
    expect(s2.sessionId).toBe(s1.sessionId)
    const e2: AgentEvent[] = []
    for await (const ev of s2.events()) e2.push(ev)
    expect(e2.at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded', sessionIdle: true })
    const pids = readFileSync(launches, 'utf8').trim().split('\n').map(Number)
    expect(pids).toHaveLength(2)
    expect(pids[1]).not.toBe(pid1)
  })

  it('falls back to native resume when an idle hosted Codex CLI process is killed externally', async () => {
    const root = tempDir('hosted-dead-'), stateDir = join(root, 'adapters'), home = join(root, 'home')
    mkdirSync(stateDir); mkdirSync(home)
    const cwd = await makeRepo(), deviceId = randomUUID(), run1 = randomUUID(), run2 = randomUUID()
    const binary = join(root, 'fake-codex-subscription.mjs')
    copyFileSync(resolve(import.meta.dirname, 'fakes', 'fake-codex-subscription.mjs'), binary)
    chmodSync(binary, 0o700)
    const journal = new RunJournal(join(root, 'runs.json'))
    const runner = await createHostedBotRunner({ stateDir, link: new MemoryServer(deviceId).link(), journal, binaries: { codex: binary } })
    cleanups.push(() => runner.dispose())

    const assignment1: RunAssignment = {
      runId: run1, deviceId, issueId: randomUUID(), repoId: randomUUID(), baseBranch: 'main',
      harness: 'codex', prompt: 'TURN_1', model: 'fixture-model',
      taskEnv: { FIXTURE_MACHINE_AUTH: '1' },
      ...subscriptionClaim('openai'),
      subscriptionContext: { route: 'codex_cli', accountId: 'acct', revision: 1, modelId: 'fixture-model', expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
    }
    const baseOpts = (id: string): StartOptions => ({
      runId: id, toolApproval: new ToolApprovalGate(id, { isLive: () => true }), cwd, prompt: 'TURN_1', model: 'fixture-model',
      env: { PATH: process.env.PATH!, HOME: home, CODEX_HOME: join(home, '.codex') }, log: createLogger({ level: 'silent' }),
    })

    const s1 = await runner.start(assignment1, baseOpts(run1))
    for await (const _ of s1.events()) { /* drain */ }
    const procFile = join(home, '.codex', 'fixture-process.json')
    const p1 = JSON.parse(readFileSync(procFile, 'utf8')) as { pid: number; prompts: number }
    journal.put({ assignment: assignment1, state: 'succeeded', sessionId: s1.sessionId, worktree: cwd, lastSeq: 0, error: null, updatedAt: new Date().toISOString() })

    process.kill(p1.pid, 'SIGKILL')
    await waitFor(() => {
      try { process.kill(p1.pid, 0); return false } catch { return true }
    }, 3_000)

    const assignment2: RunAssignment = {
      ...assignment1, runId: run2, continuesRunId: run1, resumeSessionId: s1.sessionId,
      requireSessionResume: true, followUp: 'TURN_2', prompt: 'NO_REPLAY',
    }
    const s2 = await runner.start(assignment2, {
      ...baseOpts(run2), requireSessionResume: true,
      continueSession: { runId: run1, sessionId: s1.sessionId, message: 'TURN_2' },
    })
    expect(s2.sessionId).toBe(s1.sessionId)
    const e2: AgentEvent[] = []
    for await (const ev of s2.events()) e2.push(ev)
    expect(e2.at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded' })
    const p2 = JSON.parse(readFileSync(procFile, 'utf8')) as { pid: number }
    expect(p2.pid).not.toBe(p1.pid)
    expect(JSON.parse(readFileSync(join(home, '.codex', 'fixture-resume.json'), 'utf8'))).toEqual({
      method: 'thread/resume', threadId: s1.sessionId,
    })
  })

  it('refuses idle transition on pauseGoal, quota_exhausted, goal_stopped, and failure outcomes', async () => {
    const stateDir = tempDir(), cwd = await makeRepo()
    const options: StartOptions = {
      runId: 'run-guard', cwd, prompt: 'test', env: buildChildEnv(), log: createLogger({ level: 'silent' }),
      toolApproval: new ToolApprovalGate('run-guard', { isLive: () => true }),
    }
    const turns = new LocalTurns('codex', stateDir, options)
    cleanups.push(() => turns.close())
    const queue = new EventQueue()
    expect(turns.idle(queue, { outcome: 'failed', error: 'quota', quota: { resetsAt: null } })).toBe(false)
    expect(turns.idle(queue, { outcome: 'succeeded', stopReason: 'quota_exhausted' })).toBe(false)
    expect(turns.idle(queue, { outcome: 'succeeded', stopReason: 'goal_stopped' })).toBe(false)
    expect(turns.idle(queue, { outcome: 'cancelled' })).toBe(false)
    turns.preventIdle()
    expect(turns.idle(queue, { outcome: 'succeeded' })).toBe(false)
  })

  it('emits safePoint.session "idle" for settled persistent turns and "exited" for stopped/quota/exited turns', async () => {
    async function runWithExit(exit: ExitEvent) {
      const root = tempDir(), repo = await makeRepo(), runId = `run-${randomUUID().slice(0, 8)}`
      const journal = new RunJournal(join(root, 'journal.json'))
      let completion: RunCompletion | undefined
      const releaseControl = vi.fn(async () => {})
      const adapter: AgentAdapter = {
        harness: 'mock', capabilities: { supportsInterject: false, supportsResume: false }, envAllow: [],
        async start() {
          return { sessionId: 'sess-1', events: async function* () { yield exit }, async cancel() {}, async send() {} }
        },
        async resume() { throw new Error('unexpected') },
      }
      const deps: SupervisorDeps = {
        adapterStateDir: join(root, 'adapters'), journal, log: createLogger({ level: 'silent' }),
        worktrees: new WorktreeManager(join(root, 'worktrees')), adapters: new Map([['mock', adapter]]),
        repository: () => ({ repoId: 'repo', name: 'fixture', path: repo }),
        baseRef: async () => 'main', prepareRepository: async () => {},
        saveCheckpoint: async id => ({ runId: id, takenAt: '2026-12-30T10:00:00.000Z' }),
        acquireWorkspaceControl: async () => ({ setWorktree() {}, release: releaseControl }),
        outbox: {
          push(_id: string, item: OutboxItem) { if (item.kind === 'complete') completion = item.completion },
          async compact() {}, lastChunkSeq() { return 0 },
        } as unknown as SupervisorDeps['outbox'],
      }
      const supervisor = new RunSupervisor(deps)
      cleanups.push(() => supervisor.stop())
      supervisor.start({
        runId, deviceId: 'dev-1', issueId: randomUUID(), policy: runPolicy(undefined),
        repoId: 'repo', harness: 'mock', prompt: 'work',
        leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      })
      await supervisor.idle()
      return { completion, releaseControl }
    }

    const idleRun = await runWithExit({ type: 'exit', outcome: 'succeeded', sessionExited: false, sessionIdle: true })
    expect(idleRun.completion?.report.safePoint?.session).toBe('idle')
    expect(idleRun.releaseControl).toHaveBeenCalledWith(false, { sessionIdle: true })

    const exitedRun = await runWithExit({ type: 'exit', outcome: 'succeeded' })
    expect(exitedRun.completion?.report.safePoint?.session).toBe('exited')
    expect(exitedRun.releaseControl).toHaveBeenCalledWith(true)

    const quotaRun = await runWithExit({
      type: 'exit', outcome: 'failed', error: 'quota reached',
      quota: { resetsAt: null },
    })
    expect(quotaRun.completion?.report.safePoint?.session).toBe('exited')
    expect(quotaRun.releaseControl).toHaveBeenCalledWith(true)
  })
})

describe('Cursor local CLI discovery and self-hosted ownServer model probing', () => {
  it('parses Cursor ACP configOptions (flat and grouped) and models.availableModels', () => {
    const fromConfig = parseCursorSessionModels({
      sessionId: 's1',
      configOptions: [{
        id: 'model',
        category: 'model',
        type: 'select',
        currentValue: 'claude-4-sonnet',
        options: [
          { value: 'auto', name: 'Auto' },
          { group: 'featured', name: 'Featured', options: [
            { value: 'claude-4-sonnet', name: 'Claude 4 Sonnet' },
            { value: 'gpt-5-codex', name: 'GPT-5 Codex' },
          ] },
        ],
      }],
    })
    expect(fromConfig).toEqual({
      models: ['claude-4-sonnet', 'gpt-5-codex'],
      modelSlots: [
        { slot: 'claude-4-sonnet', model: 'claude-4-sonnet', name: 'Claude 4 Sonnet' },
        { slot: 'gpt-5-codex', model: 'gpt-5-codex', name: 'GPT-5 Codex' },
      ],
      defaultModelSlot: 'claude-4-sonnet',
    })

    const fromLegacy = parseCursorSessionModels({
      sessionId: 's2',
      models: {
        currentModelId: 'grok-4',
        availableModels: [{ modelId: 'grok-4', name: 'Grok 4' }, { modelId: 'auto', name: 'Auto' }],
      },
    })
    expect(fromLegacy).toEqual({
      models: ['grok-4'],
      modelSlots: [{ slot: 'grok-4', model: 'grok-4', name: 'Grok 4' }],
      defaultModelSlot: 'grok-4',
    })
  })

  it('discovers local Cursor CLI binary and models without breaking Codex/Claude discovery', async () => {
    const root = tempDir()
    const binDir = join(root, 'bin')
    mkdirSync(binDir)
    const agent = join(binDir, 'agent')
    writeFileSync(agent, `#!/usr/bin/env node
let buf = ""
process.stdin.on("data", chunk => {
  buf += chunk.toString("utf8")
  let nl
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const msg = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1)
    if (msg.id === 1) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }) + "\\n")
    else if (msg.id === 2) process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: 2,
      result: { sessionId: "probe", models: { currentModelId: "cursor-sonnet", availableModels: [{ modelId: "cursor-sonnet", name: "Cursor Sonnet" }] } },
    }) + "\\n")
  }
})
`, { mode: 0o755 })
    vi.stubEnv('PATH', `${binDir}:${process.env.PATH ?? ''}`)

    const probed = await probeHarnessModels('cursor', agent, { scratchDir: root, localCli: true })
    expect(probed).toMatchObject({ models: ['cursor-sonnet'], defaultModelSlot: 'cursor-sonnet' })

    const inventory = new HarnessInventory({ dataDir: root }, {
      store: { root, platform: 'linux-x64' },
      log: createLogger({ level: 'silent' }),
      adapters: new Set(['claude_code', 'codex', 'cursor']),
      computerBroker: false, toolApproval: true, nativeContext: true,
    })
    await inventory.start()
    expect(inventory.harnesses.map(h => h.harness)).toEqual(['claude_code', 'codex', 'cursor'])
    expect(inventory.harnesses.find(h => h.harness === 'cursor')).toMatchObject({
      harness: 'cursor', installed: true, localCli: true, models: ['cursor-sonnet'], defaultModelSlot: 'cursor-sonnet',
    })
  })

  it('enables local model discovery on self-hosted ownServer daemons', async () => {
    const dir = tempDir()
    const fakeCursor = join(dir, 'agent')
    writeFileSync(fakeCursor, `#!/usr/bin/env node
let buf = ""
process.stdin.on("data", chunk => {
  buf += chunk.toString("utf8")
  let nl
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const msg = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1)
    if (msg.id === 1) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }) + "\\n")
    else if (msg.id === 2) process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: 2,
      result: { sessionId: "probe", models: { currentModelId: "self-hosted-model", availableModels: [{ modelId: "self-hosted-model", name: "Self Hosted" }] } },
    }) + "\\n")
  }
})
`, { mode: 0o755 })
    const server = new MemoryServer('own-device')
    const link = {
      ...server.link(),
      serverUrl: 'https://own.test/mikka',
      nativeContext: async () => { throw new Error('unused') },
      prepareRunToolApproval: async (assignment: RunAssignment) => new ToolApprovalGate(assignment.runId, { isLive: () => true }),
    }
    const daemon = await new Daemon({
      dataDir: tempDir(), flavor: 'prod', link, expectedOwnerId: 'owner-1',
      harnessBinaries: { cursor: fakeCursor },
      log: createLogger({ level: 'silent' }),
    }).start()
    cleanups.push(() => daemon.stop())
    const cursor = daemon.status().harnesses.find(h => h.harness === 'cursor')
    expect(cursor).toMatchObject({ harness: 'cursor', installed: true, localCli: true, models: ['self-hosted-model'] })
  })
})

describe('Stranded preparing-phase command delivery and mikka daemon logout', () => {
  it('delivers commands that arrived while a run was preparing as soon as its native session opens', async () => {
    const server = new MemoryServer('prep-device')
    server.addRepo('prep-device', { repoId: 'prep-repo', name: 'Prep', path: await makeRepo() })
    const fixturesDir = tempDir()
    writeFileSync(join(fixturesDir, 'slow.jsonl'), [
      { t: 0, chunk: { type: 'start', messageId: 'm1' } },
      { t: 500, submit: { summary: 'done' } },
      { t: 510, exit: { outcome: 'succeeded' } },
    ].map(l => JSON.stringify(l)).join('\n'))

    let releasePrep!: () => void
    let enterPrep!: () => void
    const inPrep = new Promise<void>(r => { enterPrep = r })
    const prepGate = new Promise<void>(r => { releasePrep = r })
    const link = {
      ...server.link(),
      prepareRunDrive: async () => {
        enterPrep()
        await prepGate
        return { folders: [], async pull() { return true }, async push() { return true } }
      },
    }
    const daemon = await new Daemon({
      dataDir: tempDir(), flavor: 'dev', agentSandbox: null, link, credential: 'fixture',
      harnesses: [{ harness: 'mock', installed: true, version: 'fixture' }],
      fixturesDir, mockSpeed: 1, quotaSource: null, log: createLogger({ level: 'silent' }),
    }).start()
    cleanups.push(() => daemon.stop())
    await waitFor(() => daemon.status().session === 'open')

    const runId = server.queueRun('prep-device', {
      issueId: 'prep-issue', repoId: 'prep-repo', baseBranch: 'main',
      harness: 'mock', prompt: 'initial', fixture: 'slow',
    })
    await inPrep
    // Queue a user follow-up message while the run is still in `preparing`.
    server.sendInput(runId, 'ARRIVED_DURING_PREPARING')
    await daemon.syncWithServer()
    // Release preparation WITHOUT pushing another work event; onSessionReady must trigger re-sync and deliver.
    releasePrep()
    await daemon.supervisor.idle()
    expect(JSON.stringify(server.chunksFor(runId))).toContain('ARRIVED_DURING_PREPARING')
  })

  it('mikka daemon logout clears saved auth cleanly without touching native harness data', async () => {
    const dataDir = tempDir()
    const paths = daemonPaths(dataDir)
    const serverUrl = 'https://logout.test/mikka'
    const ownerId = 'owner-logout'
    const credential = 'orv_' + 'x'.repeat(43)
    writeJsonAtomic(paths.device, { serverUrl, ownerId, deviceId: 'dev-logout', credential })
    // Create native harness artifacts that logout MUST preserve.
    mkdirSync(join(paths.harness, 'codex'), { recursive: true })
    writeFileSync(join(paths.harness, 'codex', 'keep.txt'), 'native-binary-data')
    mkdirSync(join(paths.adapterState, 'runs', 'old-run'), { recursive: true })
    writeFileSync(join(paths.adapterState, 'runs', 'old-run', 'history.json'), '{"ok":true}')

    const out: string[] = []
    const err: string[] = []
    const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l) }

    // Wrong server refuses without modifying credentials.
    expect(await runCli(['daemon', 'logout', '--data-dir', dataDir, '--server', 'https://other.test/mikka'], io)).toBe(1)
    expect(JSON.parse(readFileSync(paths.device, 'utf8')).credential).toBe(credential)

    // Correct server signs out cleanly and preserves harness/adapter files.
    expect(await runCli(['daemon', 'logout', '--data-dir', dataDir, '--server', serverUrl], io)).toBe(0)
    expect(out.at(-1)).toBe('Signed out.')
    const after = JSON.parse(readFileSync(paths.device, 'utf8'))
    expect(after.credential).toBeUndefined()
    expect(after.deviceId).toBe('dev-logout')
    expect(readFileSync(join(paths.harness, 'codex', 'keep.txt'), 'utf8')).toBe('native-binary-data')
    expect(readFileSync(join(paths.adapterState, 'runs', 'old-run', 'history.json'), 'utf8')).toBe('{"ok":true}')

    // Second logout on signed-out profile succeeds cleanly.
    expect(await runCli(['daemon', 'logout', '--data-dir', dataDir, '--server', serverUrl], io)).toBe(0)
    expect(err.length).toBeGreaterThan(0)
  })
})
