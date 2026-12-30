// Actual adapters / Claude Agent SDK, local protocol CLI processes and Git.
// No provider, subscription credentials or external requests.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { runAssignmentSchema, type RunAssignment } from '@mikka/protocol'
import { createHostedBotRunner } from '../src/subscription-hosted-runner'
import { ToolApprovalGate } from '../src/agents/tool-approval'
import { buildChildEnv } from '../src/env'
import { createLogger } from '../src/log'
import { RunJournal } from '../src/runs/journal'
import { MemoryServer } from './memory-server'
import { Daemon } from '../src/main'
import { runPaths } from '../src/agents/run-context'
import { blueprintGrant, cleanupTempDirs, makeRepo, tempDir, waitFor } from './helpers'

const runners: Array<{ dispose(): Promise<void> }> = []
afterEach(async () => {
  await Promise.all(runners.splice(0).map(r => r.dispose()))
  vi.unstubAllEnvs()
  cleanupTempDirs()
})
const gatewayCredential = (harness: 'codex' | 'claude_code') => ({
  kind: 'provider' as const, protocol: harness === 'codex' ? 'openai' as const : 'anthropic' as const,
  key: 'mkg_' + 'g'.repeat(43),
  baseUrl: 'https://mikka.test/api/model-gateway/' + (harness === 'codex' ? 'openai/v1' : 'anthropic'),
})
const subscriptionContext = (harness: 'codex' | 'claude_code') => ({
  route: harness === 'codex' ? 'codex_cli' as const : 'claude_code_cli' as const,
  modelId: 'fixture-model', revision: 2, accountId: 'fixture-account',
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
})
async function fixture(harness: 'codex' | 'claude_code', effort?: RunAssignment['effort'], threadId?: string) {
  const root = tempDir('question-native-'), stateDir = join(root, 'adapters'), cwd = await makeRepo(), home = tempDir()
  mkdirSync(stateDir)
  const journal = new RunJournal(join(root, 'runs.json')), deviceId = randomUUID(), runId = randomUUID()
  const config = join(threadId ? join(stateDir, 'runs', runId, 'runtime-home') : home, harness === 'codex' ? '.codex' : '.claude')
  const context = subscriptionContext(harness)
  const link = new MemoryServer(deviceId).link()
  const binary = resolve(import.meta.dirname, 'fakes', harness === 'codex' ? 'fake-codex-subscription.mjs' : 'fake-claude-subscription.mjs')
  chmodSync(binary, 0o700)
  const runner = await createHostedBotRunner({ stateDir, link, binaries: { [harness]: binary }, journal })
  runners.push(runner)
  const assignment = { runId, deviceId, ...(threadId ? { issueId: null, threadId } : { issueId: randomUUID(), baseBranch: 'main' }),
    repoId: randomUUID(), harness,
    prompt: 'ORIGINAL_QUESTION', model: 'fixture-model', subscriptionContext: context, modelCredential: gatewayCredential(harness), ...(effort ? { effort } : {}), subscriptionBinding: { bindingId: randomUUID(), ownerId: 'owner',
      workspaceId: randomUUID(), consumerId: randomUUID(), route: context.route } } as RunAssignment
  const options = (id: string) => ({ runId: id, toolApproval: new ToolApprovalGate(id, { isLive: () => true }), cwd,
    model: assignment.model, ...(effort ? { effort } : {}), prompt: 'ORIGINAL_QUESTION', env: { ...buildChildEnv({ host: { PATH: process.env.PATH, HOME: home } }), FIXTURE_MACHINE_AUTH: '1', CODEX_HOME: join(home, '.codex') }, log: createLogger({ level: 'silent' }) })
  const original = await runner.start(assignment, options(runId))
  for await (const _event of original.events()) { /* actual adapter process */ }
  // Cold native resume tests verify on-disk session history, effort, and tamper fences after detach.
  await runner.closeIdleSessions()
  journal.put({ assignment, state: 'stopped', sessionId: original.sessionId, worktree: cwd, lastSeq: 0, error: null,
    stopReason: 'blocked', updatedAt: new Date().toISOString() })
  const nextId = randomUUID()
  const next: RunAssignment = { ...assignment, runId: nextId, prompt: 'FULL BRIEF MUST NOT REPLAY', requireSessionResume: true,
    continuesRunId: runId, resumeSessionId: original.sessionId, followUp: 'OWNER_ANSWER' }
  const resumedOptions = { ...options(nextId), prompt: next.prompt, requireSessionResume: true,
    continueSession: { runId, sessionId: original.sessionId, message: 'OWNER_ANSWER' } }
  const history = (_id: string) => harness === 'codex'
    ? join(config, 'sessions', 'fixture-subscription-thread.json')
    : join(config, 'projects', 'fixture-question.json')
  const observedEffort = (_id: string) => JSON.parse(readFileSync(join(config, 'fixture-effort.json'), 'utf8'))
  return { runner, assignment, next, resumedOptions, journal, stateDir, history, original, context, cwd, config, observedEffort }

}
for (const harness of ['codex', 'claude_code'] as const) {
  it(`${harness}: a new account in the same hosted worktree receives a clean CLI home`, async () => {
    const f = await fixture(harness, 'high', randomUUID())
    const marker = join(f.cwd, 'owner-draft.txt')
    writeFileSync(marker, 'keep this draft')
    const custom = tempDir('hosted-config-')
    writeFileSync(join(custom, 'host-settings'), 'unchanged')
    const before = { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR }
    const next = { ...f.next, requireSessionResume: undefined, resumeSessionId: undefined,
      subscriptionBinding: { ...f.next.subscriptionBinding!, bindingId: randomUUID() },
      subscriptionContext: { ...f.context, accountId: 'new-account' },
      taskEnv: { HOME: custom, CODEX_HOME: custom, CLAUDE_CONFIG_DIR: custom } }
    const options = { ...f.resumedOptions, env: { ...f.resumedOptions.env, CODEX_HOME: custom, CLAUDE_CONFIG_DIR: custom },
      continueSession: undefined, requireSessionResume: undefined, standaloneThread: true, prompt: 'NEW_DRAFT' }
    await expect(f.runner.start({ ...next, resumeSessionId: f.original.sessionId },
      { ...options, continueSession: f.resumedOptions.continueSession })).rejects.toThrow()
    const session = await f.runner.start(next, options)
    try {
      for await (const _event of session.events()) { /* local fixture CLI */ }
      const home = join(f.stateDir, 'runs', next.runId, 'runtime-home')
      const path = harness === 'codex' ? join(home, '.codex', 'sessions', 'fixture-subscription-thread.json')
        : join(home, '.claude', 'projects', 'fixture-question.json')
      expect(JSON.parse(readFileSync(path, 'utf8')).messages).toEqual(['NEW_DRAFT'])
      expect(JSON.parse(readFileSync(f.history(f.assignment.runId), 'utf8')).messages).toEqual(['ORIGINAL_QUESTION'])
      expect(readFileSync(marker, 'utf8')).toBe('keep this draft')
      expect(readFileSync(join(custom, 'host-settings'), 'utf8')).toBe('unchanged')
      expect(existsSync(join(custom, 'fixture-auth.json'))).toBe(false)
      expect(options.env.CODEX_HOME).toBe(custom)
      expect({ HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR }).toEqual(before)
    } finally { await session.cancel() }
  }, 45000)

  it(`${harness}: hosted thread resumes after gateway renewal and refuses a different thread`, async () => {
    const f = await fixture(harness, 'high', randomUUID())
    const next = runAssignmentSchema.parse({ ...f.next, requireSessionResume: undefined,
      subscriptionContext: { ...f.context, expiresAt: new Date(Date.now() + 7_200_000).toISOString() } })
    const options = { ...f.resumedOptions, requireSessionResume: undefined, standaloneThread: true }
    await expect(f.runner.start({ ...next, threadId: randomUUID() }, options)).rejects.toThrow()
    const session = await f.runner.start(next, options)
    try {
      for await (const _event of session.events()) { /* local fixture CLI */ }
      expect(session.sessionId).toBe(f.original.sessionId)
      expect(JSON.parse(readFileSync(f.history(next.runId), 'utf8')).messages).toEqual(['ORIGINAL_QUESTION', 'OWNER_ANSWER'])
    } finally { await session.cancel() }
  }, 45000)

  it(`${harness}: a missing native thread cannot replay the full brief in a new session`, async () => {
    const f = await fixture(harness, 'high', randomUUID())
    rmSync(f.history(f.assignment.runId))
    await expect(f.runner.start({ ...f.next, requireSessionResume: undefined },
      { ...f.resumedOptions, requireSessionResume: undefined, standaloneThread: true })).rejects.toThrow()
    expect(existsSync(join(f.stateDir, 'native-ledgers', f.next.runId + '.json'))).toBe(false)
  }, 45000)

  it(`${harness}: required subscription answer resumes original native history and session`, async () => {
    const f = await fixture(harness), session = await f.runner.start(f.next, f.resumedOptions)
    try {
      expect(session.sessionId).toBe(f.original.sessionId)
      for await (const _event of session.events()) { /* actual protocol / SDK */ }
      const history = JSON.parse(readFileSync(f.history(f.next.runId), 'utf8'))
      expect(history.messages).toEqual(['ORIGINAL_QUESTION', 'OWNER_ANSWER'])
      if (harness === 'codex') expect(JSON.parse(readFileSync(join(f.config, 'fixture-resume.json'), 'utf8')))
        .toEqual({ method: 'thread/resume', threadId: f.original.sessionId })
      expect(JSON.parse(readFileSync(join(f.stateDir, 'native-ledgers', f.next.runId + '.json'), 'utf8')))
        .toMatchObject({ scope: { runId: f.next.runId, bindingId: f.next.subscriptionBinding!.bindingId }, sessionId: f.original.sessionId })
      await expect(f.runner.start(f.next, { ...f.resumedOptions, toolApproval: new ToolApprovalGate(f.next.runId, { isLive: () => true }) })).rejects.toThrow()
      expect(JSON.parse(readFileSync(f.history(f.next.runId), 'utf8')).messages).toEqual(history.messages)
    } finally { await session.cancel() }
  }, 45000)
  it.each(['low', 'medium', 'high', 'xhigh', 'max'] as const)(`${harness}: frozen Profile effort reaches the native protocol and survives resume: %s`, async effort => {
    const f = await fixture(harness, effort)
    expect(f.observedEffort(f.assignment.runId)).toMatchObject({ transport: harness === 'codex' ? 'turn/start' : 'cli', effort, sessionId: f.original.sessionId })
    const session = await f.runner.start(f.next, f.resumedOptions)
    try {
      for await (const _event of session.events()) { /* actual official protocol / SDK process */ }
      expect(session.sessionId).toBe(f.original.sessionId)
      expect(f.observedEffort(f.next.runId)).toMatchObject({ effort, sessionId: f.original.sessionId })
      if (harness === 'claude_code') expect(f.observedEffort(f.next.runId).resumed).toBe(true)
      expect(JSON.parse(readFileSync(f.history(f.next.runId), 'utf8')).messages).toEqual(['ORIGINAL_QUESTION', 'OWNER_ANSWER'])
    } finally { await session.cancel() }
  }, 45000)
  it.each(['assignment', 'options', 'both'] as const)(`${harness}: rejects changed Profile effort on native resume: %s`, async drift => {
    const f = await fixture(harness, 'high')
    if (drift !== 'options') f.next.effort = 'low'
    if (drift !== 'assignment') f.resumedOptions.effort = 'low'
    await expect(f.runner.start(f.next, f.resumedOptions)).rejects.toThrow('subscription_hosted_runtime_unavailable')
    expect(existsSync(join(f.stateDir, 'native-ledgers', f.next.runId + '.json'))).toBe(false)
    expect(JSON.parse(readFileSync(f.history(f.assignment.runId), 'utf8')).messages).toEqual(['ORIGINAL_QUESTION'])
  }, 45000)
  it.each(['session', 'binding', 'owner', 'workspace', 'model', 'worktree', 'harness', 'ledger-account', 'ledger-revision', 'native-session', 'missing-history'] as const)(`${harness}: rejects question source drift: %s`, async drift => {
    const f = await fixture(harness)
    if (drift === 'session') f.next.resumeSessionId = f.resumedOptions.continueSession.sessionId = 'wrong-session'
    if (drift === 'binding') f.next.subscriptionBinding = { ...f.next.subscriptionBinding!, bindingId: randomUUID() }
    if (drift === 'owner') f.next.subscriptionBinding = { ...f.next.subscriptionBinding!, ownerId: 'another-owner' }
    if (drift === 'workspace') f.next.subscriptionBinding = { ...f.next.subscriptionBinding!, workspaceId: randomUUID() }
    if (drift === 'model') f.next.model = f.resumedOptions.model = 'another-model'
    if (drift === 'worktree') f.resumedOptions.cwd = await makeRepo()
    if (drift === 'harness') f.journal.get(f.assignment.runId)!.assignment.harness = harness === 'codex' ? 'claude_code' : 'codex'
    if (drift === 'ledger-account' || drift === 'ledger-revision') {
      const path = join(f.stateDir, 'native-ledgers', f.assignment.runId + '.json'), ledger = JSON.parse(readFileSync(path, 'utf8'))
      if (drift === 'ledger-account') ledger.scope.accountId = 'another-account'
      else ledger.scope.revision++
      writeFileSync(path, JSON.stringify(ledger))
    }
    if (drift === 'native-session') {
      f.resumedOptions.requireSessionResume = false // The trusted assignment must still force the SID fence.
      const path = f.history(f.assignment.runId), history = JSON.parse(readFileSync(path, 'utf8'))
      history.resumeSessionId = 'different-native-session'; writeFileSync(path, JSON.stringify(history))
    }
    if (drift === 'missing-history') rmSync(f.history(f.assignment.runId))
    await expect(f.runner.start(f.next, f.resumedOptions)).rejects.toThrow()
    expect(existsSync(join(runPaths(f.stateDir, f.next.runId).runDir, 'handoff.json'))).toBe(false)
  }, 45000)
}

for (const harness of ['codex', 'claude_code'] as const) {
  it.each(['question', 'subscription', 'api_key'])(`${harness}: daemon resumes %s on the original hosted session`, async kind => {
    const question = kind === 'question'
    vi.stubEnv('HOME', tempDir()); vi.stubEnv('CODEX_HOME', join(process.env.HOME!, '.codex')); vi.stubEnv('FIXTURE_MACHINE_AUTH', '1')
    const dataDir = tempDir('question-supervisor-'), repo = await makeRepo(), deviceId = randomUUID(), repoId = randomUUID()
    const server = new MemoryServer(deviceId)
    server.addRepo(deviceId, { repoId, name: 'Question fixture', path: repo })
    const link = Object.assign(server.link(), {
      prepareRunToolApproval: async (assignment: RunAssignment) => new ToolApprovalGate(assignment.runId, { isLive: () => true }),

    })
    const binary = resolve(import.meta.dirname, 'fakes', harness === 'codex' ? 'fake-codex-subscription.mjs' : 'fake-claude-subscription.mjs')
    const daemon = await new Daemon({ dataDir, flavor: 'dev', link, credential: 'synthetic', hostedSubscriptions: true,
      harnessBinaries: { [harness]: binary }, quotaSource: null, log: createLogger({ level: 'silent' }) }).start()
    const input = { issueId: randomUUID(), threadId: randomUUID(), repoId, baseBranch: 'main', harness, model: 'fixture-model', effort: 'high' as const,
      ...(question ? { kind: 'acceptance' as const, blueprint: blueprintGrant('review'), prompt: 'ORIGINAL_QUESTION', preserveQuestionWorktree: true }
        : { kind: 'implement' as const, blueprint: blueprintGrant(), prompt: 'FIRST_TURN' }),
      modelCredential: gatewayCredential(harness),
      ...(kind === 'api_key' ? {} : { subscriptionContext: subscriptionContext(harness),
        subscriptionBinding: { bindingId: randomUUID(), ownerId: 'owner', workspaceId: randomUUID(),
          consumerId: randomUUID(), route: harness === 'codex' ? 'codex_cli' as const : 'claude_code_cli' as const } }) }
    const finish = async (runId: string) => {
      await daemon.syncWithServer()
      await waitFor(() => daemon.supervisor.list().some(run => run.runId === runId))
      await daemon.supervisor.idle()
      return daemon.supervisor.get(runId)
    }
    try {
      const first = server.queueRun(deviceId, input), original = await finish(first)
      expect(original.sessionId).toBeTruthy()
      const next = server.queueRun(deviceId, { ...input, blueprint: { ...input.blueprint, attemptId: randomUUID() }, prompt: 'FULL BRIEF MUST NOT REPLAY', followUp: 'OWNER_ANSWER',
        continuesRunId: first, resumeSessionId: original.sessionId!, requireSessionResume: question })
      const resumed = await finish(next)
      expect(resumed).toMatchObject({ sessionId: original.sessionId, worktree: original.worktree })
      if (question) expect(new RunJournal(join(dataDir, 'runs.json')).get(next)?.questionResumeState).toBe('accepted')
      const config = join(process.env.HOME!, harness === 'codex' ? '.codex' : '.claude')
      expect(JSON.parse(readFileSync(join(config, 'fixture-effort.json'), 'utf8'))).toMatchObject({ effort: 'high', sessionId: original.sessionId })
      const historyPath = harness === 'codex' ? join(config, 'sessions', 'fixture-subscription-thread.json')
        : join(config, 'projects', 'fixture-question.json')
      const history = JSON.parse(readFileSync(historyPath, 'utf8'))
      expect(history.messages).toEqual([input.prompt, 'OWNER_ANSWER'])
    } finally { await daemon.stop() }
  }, 45000)
}

it.each(['latest-history', 'stale-ledger-run', 'missing-latest-history'] as const)(
  'codex: explicit recovery of an accepted failed continuation preserves exact SID and scope: %s',
  async mode => {
    const f = await fixture('codex')
    const answered = await f.runner.start(f.next, f.resumedOptions)
    try { for await (const _event of answered.events()) { /* local protocol only */ } }
    finally { await answered.cancel() }
    // Model a transport failure after the answer and a completed tool result.
    // These are disposable journal/history fixtures, not production changes.
    const sourceHistory = JSON.parse(readFileSync(f.history(f.next.runId), 'utf8'))
    sourceHistory.messages.push('LATEST_FAILED_TOOL_RESULT')
    writeFileSync(f.history(f.next.runId), JSON.stringify(sourceHistory))
    f.journal.put({ assignment: f.next, state: 'failed', sessionId: f.original.sessionId, worktree: f.cwd,
      questionResumeState: 'accepted', lastSeq: 0, error: 'synthetic stream interruption', stopReason: 'error', updatedAt: new Date().toISOString() })
    const sourceLedgerPath = join(f.stateDir, 'native-ledgers', f.next.runId + '.json')
    const sourceLedger = JSON.parse(readFileSync(sourceLedgerPath, 'utf8'))
    expect(sourceLedger.scope).toMatchObject({ runId: f.next.runId, bindingId: f.next.subscriptionBinding!.bindingId,
      ownerId: f.next.subscriptionBinding!.ownerId, workspaceId: f.next.subscriptionBinding!.workspaceId,
      consumerId: f.next.subscriptionBinding!.consumerId, modelId: f.next.model, revision: 2 })
    const originalBytes = readFileSync(f.history(f.assignment.runId), 'utf8')
    const recoveryId = randomUUID(), message = 'RECOVER_WITHOUT_REANSWER'
    const assignment = { ...f.next, runId: recoveryId, continuesRunId: f.next.runId, followUp: message }
    const options = { ...f.resumedOptions, runId: recoveryId, toolApproval: new ToolApprovalGate(recoveryId, { isLive: () => true }),
      continueSession: { runId: f.next.runId, sessionId: f.original.sessionId, message } }
    if (mode === 'stale-ledger-run') {
      writeFileSync(sourceLedgerPath, JSON.stringify({ ...sourceLedger, scope: { ...sourceLedger.scope, runId: f.assignment.runId } }))
    }
    if (mode === 'missing-latest-history') rmSync(f.history(f.next.runId))
    if (mode !== 'latest-history') {
      await expect(f.runner.start(assignment, options)).rejects.toThrow()
      expect(existsSync(join(runPaths(f.stateDir, recoveryId).runDir, 'handoff.json'))).toBe(false)
    } else {
      const resumed = await f.runner.start(assignment, options)
      try {
        expect(resumed.sessionId).toBe(f.original.sessionId)
        for await (const _event of resumed.events()) { /* existing official adapter path */ }
        expect(JSON.parse(readFileSync(f.history(recoveryId), 'utf8')).messages)
          .toEqual(['ORIGINAL_QUESTION', 'OWNER_ANSWER', 'LATEST_FAILED_TOOL_RESULT', message])
        const recoveredLedger = JSON.parse(readFileSync(join(f.stateDir, 'native-ledgers', recoveryId + '.json'), 'utf8'))
        expect(recoveredLedger).toEqual({ ...sourceLedger, scope: { ...sourceLedger.scope, runId: recoveryId } })
        expect(JSON.parse(readFileSync(sourceLedgerPath, 'utf8'))).toEqual(sourceLedger)
        // The task's one native session store advances in place. Its ledger
        // keeps each continuation's binding without making a history copy.
        expect(JSON.parse(readFileSync(f.history(f.next.runId), 'utf8')))
          .toEqual({ ...sourceHistory, messages: [...sourceHistory.messages, message] })
      } finally { await resumed.cancel() }
    }
    if (mode === 'stale-ledger-run') expect(readFileSync(f.history(f.assignment.runId), 'utf8')).toBe(originalBytes)
    if (mode === 'missing-latest-history') expect(existsSync(f.history(f.assignment.runId))).toBe(false)
  }, 45000)
