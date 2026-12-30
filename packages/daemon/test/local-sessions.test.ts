import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { defaultRunPolicy, readOnlyRunPolicy } from '@mikka/protocol/agent-policy'
import { ClaudeAdapter } from '../src/adapters/claude'
import { CodexAdapter } from '../src/adapters/codex'
import { CursorAdapter } from '../src/adapters/cursor'
import type { AgentSession, StartOptions } from '../src/adapters/types'
import { spawnCli } from '../src/agents/child'
import { LocalSessions } from '../src/agents/local-sessions'
import { ToolApprovalGate } from '../src/agents/tool-approval'
import { buildChildEnv } from '../src/env'
import { createLogger } from '../src/log'
import { cleanupTempDirs, makeRepo, tempDir } from './helpers'

afterEach(() => { vi.unstubAllEnvs(); cleanupTempDirs() })

async function fixture(name: 'codex' | 'claude' | 'acp') {
  const home = tempDir(), cwd = await makeRepo(), stateDir = join(home, 'adapters')
  mkdirSync(join(home, '.codex'))
  vi.stubEnv('CODEX_HOME', join(home, '.codex'))
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'))
  const cli = resolve(import.meta.dirname, 'fakes/fake-' + name + '.mjs')
  const binary = join(home, name === 'acp' ? 'agent' : name)
  const launches = join(home, 'launches')
  writeFileSync(binary, `#!/bin/sh
echo $$ >> "${launches}"
exec "${process.execPath}" "${cli}" "$@"
`, { mode: 0o755 })
  const adapter = name === 'claude' ? new ClaudeAdapter({ stateDir, binary })
    : name === 'codex' ? new CodexAdapter({ stateDir, binary, spawnCli })
      : new CursorAdapter({ stateDir, binary })
  const options = (runId: string): StartOptions => ({
    runId, cwd, prompt: 'SUBMIT', model: 'requested-model', nativeInput: name !== 'acp',
    ...(name !== 'acp' ? { localCli: true as const } : {}),
    env: { ...buildChildEnv({ runId }), HOME: home },
    log: createLogger({ level: 'silent' }),
    toolApproval: new ToolApprovalGate(runId, { isLive: id => id === runId }),
  })
  return { adapter, options, stateDir, pids: () => readFileSync(launches, 'utf8').trim().split('\n').map(Number) }
}

async function finish(session: AgentSession) {
  const events = []
  for await (const event of session.events()) events.push(event)
  expect(events.at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded', sessionExited: false })
}

it('advertises the bound repository reader to a local read-only Codex worker', async () => {
  const { adapter, options, stateDir } = await fixture('codex')
  const sessions = new LocalSessions()
  try {
    const session = await sessions.start(adapter, {
      ...options('run-1'), kind: 'implement', prompt: 'MIKKA_REPOSITORY_INSPECT_ELICITATION_TEST',
      policy: readOnlyRunPolicy(defaultRunPolicy()),
    }, stateDir)
    let output = ''
    for await (const event of session.events()) {
      if (event.type === 'chunk' && event.chunk.type === 'text-delta') output += event.chunk.delta
    }
    expect(JSON.parse(output).first.action).toBe('accept')
  } finally { await sessions.stop() }
})

it.each(['codex', 'claude', 'acp'] as const)('%s uses one native session for two turns with independent handoffs', async name => {
  const { adapter, options, stateDir, pids } = await fixture(name)
  const sessions = new LocalSessions()
  try {
    const first = options('first')
    const start = await sessions.start(adapter, first, stateDir)
    await finish(start)
    first.toolApproval!.revoke()
    expect(pids()).toHaveLength(1)
    expect(existsSync(join(stateDir, 'runs/first/handoff.json'))).toBe(true)
    const second = { ...options('second'), continueSession: { runId: first.runId, sessionId: start.sessionId, message: 'SUBMIT again' } }
    const continued = await sessions.start(adapter, second, stateDir)
    expect(continued.sessionId).toBe(start.sessionId)
    await finish(continued)
    expect(existsSync(join(stateDir, 'runs/second/handoff.json'))).toBe(true)
    expect(pids()).toHaveLength(1)
    expect(() => process.kill(pids()[0], 0)).not.toThrow()
  } finally { await sessions.stop() }
  expect(() => process.kill(pids()[0], 0)).toThrow()
}, 15_000)

it('keeps the CLI process while repository credentials and computer tools follow the active turn', async () => {
  const { adapter, options, stateDir, pids } = await fixture('codex')
  const computer = (runId: string) => ({
    command: process.execPath,
    args: ['-e', `require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const { id }=JSON.parse(line)
      console.log(JSON.stringify({ jsonrpc:'2.0', id, result:process.env.FIXTURE_RUN }))
    })`],
    env: { FIXTURE_RUN: runId },
  })
  const turn = (runId: string): StartOptions => {
    const dir = tempDir()
    writeFileSync(join(dir, 'fixture'), runId)
    return { ...options(runId), prompt: 'SUBMIT_WITH_TOOLS',
      github: { endpoint: 'https://example.invalid', repository: 'owner/repo', issueId: null },
      githubEnvironment: { GH_CONFIG_DIR: dir } }
  }
  const sessions = new LocalSessions()
  try {
    const first = turn('first')
    const session = await sessions.start(adapter, first, stateDir, computer)
    await finish(session)
    const second = { ...turn('second'),
      continueSession: { runId: first.runId, sessionId: session.sessionId, message: 'SUBMIT_WITH_TOOLS' } }
    await finish(await sessions.start(adapter, second, stateDir, computer))
    expect(pids()).toHaveLength(1)
    expect(readFileSync(join(first.cwd, 'turns.txt'), 'utf8')).toBe('first first\nsecond second\n')
  } finally { await sessions.stop() }
}, 20_000)

it('resumes the same Codex conversation only when the original process is gone', async () => {
  const { adapter, options, stateDir, pids } = await fixture('codex')
  const sessions = new LocalSessions(150)
  try {
    const first = await sessions.start(adapter, options('one'), stateDir)
    await finish(first)
    await vi.waitFor(() => expect(() => process.kill(pids()[0], 0)).toThrow(), { timeout: 6_000 })
    const next = await sessions.start(adapter, { ...options('two'),
      continueSession: { runId: 'one', sessionId: first.sessionId, message: 'SUBMIT after idle' } }, stateDir)
    await finish(next)
    expect(next.sessionId).toBe(first.sessionId)
    expect(pids()).toHaveLength(2)
  } finally { await sessions.stop() }
}, 15_000)

it('reuses one Codex process across credentialed/subscription turns and key rotation, and respawns when the upstream gateway changes', async () => {
  const { adapter, options, stateDir, pids } = await fixture('codex')
  const sessions = new LocalSessions()
  const binding = { bindingId: 'bind-1', ownerId: 'owner-1', workspaceId: 'ws-1', consumerId: 'c-1', route: 'codex_cli' as const }
  const credA = { kind: 'provider' as const, protocol: 'openai' as const, baseUrl: 'https://api.openai.com/v1', key: 'sk-a' }
  const credB = { ...credA, key: 'sk-b' }
  const credOtherHost = { ...credA, baseUrl: 'https://other.openai.example/v1', key: 'sk-c' }
  try {
    const first = { ...options('cred-1'), modelCredential: credA, subscriptionBinding: binding }
    const s1 = await sessions.start(adapter, first, stateDir)
    await finish(s1)
    expect(pids()).toHaveLength(1)
    const second = {
      ...options('cred-2'),
      modelCredential: credA,
      subscriptionBinding: binding,
      requireSessionResume: true,
      continueSession: { runId: first.runId, sessionId: s1.sessionId, message: 'SUBMIT same cred' },
    }
    const s2 = await sessions.start(adapter, second, stateDir)
    expect(s2.sessionId).toBe(s1.sessionId)
    await finish(s2)
    expect(pids()).toHaveLength(1)
    const third = {
      ...options('cred-3'),
      modelCredential: credB,
      subscriptionBinding: binding,
      continueSession: { runId: second.runId, sessionId: s2.sessionId, message: 'SUBMIT rotated cred' },
    }
    const s3 = await sessions.start(adapter, third, stateDir)
    expect(s3.sessionId).toBe(s1.sessionId)
    await finish(s3)
    expect(pids()).toHaveLength(1)
    const fourth = {
      ...options('cred-4'),
      modelCredential: credOtherHost,
      subscriptionBinding: binding,
      continueSession: { runId: third.runId, sessionId: s3.sessionId, message: 'SUBMIT changed upstream' },
    }
    const s4 = await sessions.start(adapter, fourth, stateDir)
    await finish(s4)
    expect(pids()).toHaveLength(2)
  } finally { await sessions.stop() }
}, 20_000)
