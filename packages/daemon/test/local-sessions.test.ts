import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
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

it.each(['codex', 'claude', 'acp'] as const)('%s uses one native session for two turns with independent handoffs', async name => {
  const { adapter, options, stateDir, pids } = await fixture(name)
  const sessions = new LocalSessions()
  try {
    const first = options('first')
    const start = await sessions.start(adapter, first, stateDir, false)
    await finish(start)
    first.toolApproval!.revoke()
    expect(pids()).toHaveLength(1)
    expect(existsSync(join(stateDir, 'runs/first/handoff.json'))).toBe(true)
    const second = { ...options('second'), continueSession: { runId: first.runId, sessionId: start.sessionId, message: 'SUBMIT again' } }
    const continued = await sessions.start(adapter, second, stateDir, false)
    expect(continued.sessionId).toBe(start.sessionId)
    await finish(continued)
    expect(existsSync(join(stateDir, 'runs/second/handoff.json'))).toBe(true)
    expect(pids()).toHaveLength(1)
    expect(() => process.kill(pids()[0], 0)).not.toThrow()
  } finally { await sessions.stop() }
  expect(() => process.kill(pids()[0], 0)).toThrow()
}, 15_000)
