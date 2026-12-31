import { resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { defaultRunPolicy } from '@mikka/protocol/agent-policy'
import { ToolApprovalGate } from '../src/agents/tool-approval'
import { ClaudeAdapter } from '../src/adapters/claude'
import { createLogger } from '../src/log'
import { cleanupTempDirs, makeRepo, tempDir } from './helpers'

afterEach(cleanupTempDirs)
it.each([false, true])('keeps Claude Code in bypassPermissions with its own sandbox off (native input %s)', async nativeInput => {
  const cwd = await makeRepo()
  const gate = new ToolApprovalGate('run-1', { isLive: () => true })
  const adapter = new ClaudeAdapter({ stateDir: tempDir(), binary: resolve(import.meta.dirname, 'fakes/fake-claude.mjs') })
  const session = await adapter.start({ runId: 'run-1', cwd, prompt: 'PERMISSION_MODE_TEST', nativeInput, policy: defaultRunPolicy(), env: { PATH: process.env.PATH ?? '' }, log: createLogger(), toolApproval: gate })
  let output = ''
  for await (const event of session.events()) if (event.type === 'chunk' && event.chunk.type === 'text-delta') output += event.chunk.delta
  // Decision 2026-11-01-2335: nothing is asked per tool, local and E2B alike.
  expect(JSON.parse(output)).toEqual({ permissionMode: 'bypassPermissions', skipPermissions: true, sandbox: { enabled: false }, permissionPromptTool: nativeInput ? 'stdio' : null })
})

it('never treats a non-question tool permission request as user input', async () => {
  const adapter = new ClaudeAdapter({ stateDir: tempDir(), binary: resolve(import.meta.dirname, 'fakes/fake-claude.mjs') })
  const session = await adapter.start({ runId: 'run-1', cwd: await makeRepo(), prompt: 'APPROVAL_TEST', nativeInput: true,
    env: { PATH: process.env.PATH ?? '' }, log: createLogger(), toolApproval: new ToolApprovalGate('run-1', { isLive: () => true }) })
  let output = ''
  for await (const event of session.events()) {
    expect(event.type).not.toBe('input')
    if (event.type === 'chunk' && event.chunk.type === 'text-delta') output += event.chunk.delta
  }
  expect(JSON.parse(output)).toMatchObject({ first: { behavior: 'deny' }, replay: { behavior: 'deny' } })
})

it('stops the CLI when the run gate is revoked', async () => {
  const cwd = await makeRepo()
  const gate = new ToolApprovalGate('run-2', { isLive: () => true })
  const adapter = new ClaudeAdapter({ stateDir: tempDir(), binary: resolve(import.meta.dirname, 'fakes/fake-claude.mjs') })
  const session = await adapter.start({ runId: 'run-2', cwd, prompt: 'HANG', env: { PATH: process.env.PATH ?? '' }, log: createLogger(), toolApproval: gate })
  gate.revoke()
  const events = []
  for await (const event of session.events()) events.push(event)
  expect(events.at(-1)?.type).toBe('exit')
})
