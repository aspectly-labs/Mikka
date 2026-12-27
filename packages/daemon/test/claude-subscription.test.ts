import { ToolApprovalGate } from "../src/agents/tool-approval"
import { randomUUID } from 'node:crypto'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import {
  ClaudeAdapter,
  ClaudeInitializationError
} from "../src/adapters/claude"
import { buildChildEnv } from "../src/env"
import { createLogger } from "../src/log"
import { runRuntimeTimings } from '../src/run-runtime-timing'
import { cleanupTempDirs, gatewayCredential, subscriptionClaim, makeRepo, tempDir, waitFor } from "./helpers"

afterEach(cleanupTempDirs)

it('the installed official CLI acknowledges an exact SDK user frame without starting a model turn', async () => {
  const directory = tempDir(), sessionId = randomUUID(), uuid = randomUUID()
  let send!: () => void, acknowledged!: () => void
  const input = new Promise<void>(resolve => { send = resolve })
  const accepted = new Promise<void>(resolve => { acknowledged = resolve })
  const abort = new AbortController()
  const timeout = setTimeout(() => abort.abort(), 15_000)
  const session = query({
    prompt: (async function* () {
      await input
      // Official protocol: append/replay the user frame without querying the
      // model. This tests the shipped binary with no credential or paid call.
      yield { type: 'user' as const, uuid, session_id: sessionId, parent_tool_use_id: null, shouldQuery: false,
        message: { role: 'user' as const, content: [{ type: 'text' as const, text: 'Offline protocol acknowledgement.' }] } }
      await new Promise<void>(() => {})
    })(),
    options: { cwd: directory, sessionId, abortController: abort, extraArgs: { 'replay-user-messages': null },
      settingSources: [], tools: [], mcpServers: {},
      env: { PATH: process.env.PATH, HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude'), DISABLE_NON_ESSENTIAL_TRAFFIC: '1',
        ANTHROPIC_API_KEY: gatewayCredential('anthropic').key, ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/api/model-gateway/anthropic' },
    },
  })
  const frames: string[] = []
  const read = (async () => {
    for await (const message of session) if (message.type === 'user' && message.session_id === sessionId && message.uuid === uuid) {
      frames.push(message.uuid); acknowledged()
    }
  })()
  void read.catch(() => {})
  try {
    await session.initializationResult()
    expect(await session.accountInfo()).toMatchObject({ apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY', tokenSource: 'none' })
    send()
    await Promise.race([accepted, new Promise<never>((_, reject) => abort.signal.addEventListener('abort', () => reject(Error('Official CLI acknowledgement timed out')), { once: true }))])
    expect(frames).toEqual([uuid])
  } finally {
    clearTimeout(timeout); send(); session.close(); abort.abort(); await read.catch(() => {})
  }
})

it('records execution acceptance only for the exact task user acknowledgement after authentication', async () => {
  let allow!: () => void, entered!: () => void
  const verified = new Promise<void>(resolve => { allow = resolve })
  const verifying = new Promise<void>(resolve => { entered = resolve })
  const { adapter, options, processReceipt } = await fixture('fixture-early-init')
  let checks = 0
  options.toolApproval = new ToolApprovalGate(options.runId, { isLive: async () => {
    if (++checks === 2) { entered(); await verified }
    return true
  } })
  const observation = runRuntimeTimings.begin(options.runId, 'fixture-device', 'claude_code')
  const accepted = vi.spyOn(runRuntimeTimings, 'agentAccepted')
  let session: Awaited<ReturnType<typeof adapter.start>> | undefined
  const starting = adapter.start({ ...options, prompt: 'HANG' })
  try {
    await verifying
    expect(JSON.parse(readFileSync(processReceipt, 'utf8')).prompts).toBe(0)
    expect(accepted).not.toHaveBeenCalled()
    allow()
    session = await starting
    await waitFor(() => accepted.mock.calls.length > 0)
    expect(accepted.mock.calls).toEqual([[options.runId, 'claude_user_ack']])
    expect(JSON.parse(readFileSync(processReceipt, 'utf8')).prompts).toBe(1)
    expect(observation.finish()?.agentAccepted?.kind).toBe('claude_user_ack')
  } finally {
    allow()
    await (session ?? await starting.catch(() => undefined))?.cancel()
    observation.close(); accepted.mockRestore()
  }
})

it('bounds hung CLI initialization and closes its process without delivering a prompt', async () => {
  const { adapter, options, processReceipt } = await fixture('fixture-timeout')
  const started = Date.now()
  const starting = adapter.start(options)
  const refused = expect(starting).rejects.toMatchObject({ name: 'ClaudeInitializationError', code: 'claude_code_initialization_timeout', message: 'Claude Code initialization timed out' })
  await waitFor(() => existsSync(processReceipt))
  const receipt = () => JSON.parse(readFileSync(processReceipt, 'utf8')) as { pid: number; prompts: number }
  const pid = receipt().pid
  await refused
  expect(Date.now() - started).toBeGreaterThanOrEqual(29_000)
  expect(Date.now() - started).toBeLessThan(40_000)
  expect(receipt().prompts).toBe(0)
  expect(() => process.kill(pid, 0)).toThrow()
})

it('revokes a hung initializer promptly instead of waiting for its startup budget', async () => {
  const { adapter, options, processReceipt } = await fixture('fixture-timeout')
  const refused = expect(adapter.start(options)).rejects.toBeInstanceOf(ClaudeInitializationError)
  await waitFor(() => existsSync(processReceipt))
  const receipt = JSON.parse(readFileSync(processReceipt, 'utf8')) as { pid: number; prompts: number }
  const revoked = Date.now()
  options.toolApproval.revoke()
  await refused
  expect(Date.now() - revoked).toBeLessThan(5_000)
  expect(JSON.parse(readFileSync(processReceipt, 'utf8')).prompts).toBe(0)
  expect(() => process.kill(receipt.pid, 0)).toThrow()
})

it('rechecks revocation after initialization before delivering the first prompt', async () => {
  const { adapter, options, processReceipt } = await fixture()
  const isLive = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
  options.toolApproval = new ToolApprovalGate(options.runId, { isLive })
  await expect(adapter.start(options)).rejects.toThrow()
  expect(isLive).toHaveBeenCalledTimes(2)
  expect(JSON.parse(readFileSync(processReceipt, 'utf8')).prompts).toBe(0)
})

async function fixture(model?: string) {
  const home = tempDir("mikka-claude-owner-")
  mkdirSync(join(home, ".claude"))
  writeFileSync(
    join(home, ".claude", ".credentials.json"),
    "DO NOT READ synthetic native state"
  )
  const binary = resolve(
    import.meta.dirname,
    "fakes/fake-claude-subscription.mjs"
  )
  chmodSync(binary, 0o755)
  const stateDir = tempDir()
  const adapter = new ClaudeAdapter({ stateDir, binary })
  const options = {
    ...subscriptionClaim('anthropic'), model,
    runId: "external-claude",
    toolApproval: new ToolApprovalGate("external-claude", { isLive: () => true }),
    cwd: await makeRepo(),
    prompt: "hello",
    env: buildChildEnv({ host: { PATH: process.env.PATH, HOME: home } }),
    log: createLogger({ level: "silent" })
  }
  return { adapter, options, processReceipt: join(stateDir, 'runs', options.runId, 'native-home', '.claude', 'fixture-process.json') }
}

it('disables only PR attribution in the ordinary native SDK launch', async () => {
  const { adapter, options, processReceipt } = await fixture()
  const session = await adapter.start(options)
  const events = []
  for await (const event of session.events()) events.push(event)
  expect(events.at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded' })
  const settings = JSON.parse(readFileSync(join(processReceipt, '..', 'fixture-settings.json'), 'utf8'))
  // Omitting commit keeps Claude Code's default commit attribution.
  expect(settings.attribution).toEqual({ pr: '' })
  expect(settings.sandbox).toEqual({ enabled: false })
  expect(settings.deny).toEqual([])
})

for (const [prompt, category] of [
  ["FAIL", "api_error:authentication_failed"],
  ["CRASH", "cli_exited_early"],
  ["API_ERROR", "api_error:overloaded"],
  ["MAX_TURNS", "max_turns"],
  ["IMAGE_ERROR", "image_error"],
]) {
  it(`names the ${prompt} failure class and redacts its native diagnostics`, async () => {
    const { adapter, options } = await fixture()
    const childLogger = options.log.child<string>({})
    const child = vi.spyOn(options.log, 'child').mockReturnValue(childLogger)
    const warn = vi.spyOn(childLogger, 'warn').mockImplementation(() => {})
    try {
      const session = await adapter.start({ ...options, prompt })
      const events = []
      for await (const event of session.events()) events.push(event)
      expect(events.at(-1)).toMatchObject({
        type: "exit",
        outcome: "failed",
        error: `Claude subscription execution failed (${category})`
      })
      expect(JSON.stringify(events)).not.toMatch(/mkg_|fixturesecret|private/)
      const logged = warn.mock.calls.find(([entry]) => (entry as { event?: string }).event === 'claude_subscription_turn_failed')
      expect(logged?.[0]).toMatchObject({ category })
      if (prompt !== "CRASH") expect(logged?.[0]).toMatchObject({ is_error: true, subtype: prompt === "MAX_TURNS" ? "error_max_turns" : expect.any(String) })
      if (prompt === "API_ERROR") expect(logged?.[0]).toMatchObject({ subtype: "success", api_error_status: 529, terminal_reason: "api_error", assistant_error: "overloaded" })
      if (prompt === "CRASH") expect((logged?.[0] as { stderr: string }).stderr).toContain("private upstream diagnostic [REDACTED]")
      if (prompt === "API_ERROR") expect((logged?.[0] as { stderr: string }).stderr).toContain("upstream said Authorization: Bearer [REDACTED]")
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/mkg_|fixturesecret/)
    } finally { warn.mockRestore(); child.mockRestore() }
  })
}
