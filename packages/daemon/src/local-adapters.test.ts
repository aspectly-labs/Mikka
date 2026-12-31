import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { deviceClaimSchema } from '@mikka/protocol/device'
import { blueprintGrant, cleanupTempDirs, makeRepo, subscriptionClaim, tempDir, waitFor } from '../test/helpers'
import { MemoryServer } from '../test/memory-server'
import { ToolApprovalGate } from './agents/tool-approval'
import { buildChildEnv } from './env'
import { HARNESS_PINS } from './harness-install'
import { createLogger } from './log'
import { createLocalAdapters } from './local-adapters'
import { RunJournal } from './runs/journal'

afterEach(cleanupTempDirs)

const token = 'mkg_' + 'a'.repeat(43)
const baseUrl = 'https://mikka.test/api/model-gateway/anthropic'
const runId = 'local-subscription'

async function fixture(harness: 'codex' | 'claude_code' = 'claude_code') {
  const stateDir = join(tempDir(), 'adapters')
  mkdirSync(stateDir)
  const binary = join(stateDir, 'cli.mjs')
  const adapter = harness === 'codex' ? 'codex' : 'claude'
  const target = pathToFileURL(resolve(import.meta.dirname, `../test/fakes/fake-${adapter}-subscription.mjs`))
  const version = (harness === 'codex' ? 'codex-cli ' : '') + HARNESS_PINS.harnesses[harness].version
  writeFileSync(binary, `#!/usr/bin/env node
if (process.argv[2] === '--version') console.log(${JSON.stringify(version)})
else await import(${JSON.stringify(target.href)})
`, { mode: 0o700 })
  const journalPath = join(stateDir, 'runs.json')
  const startHost = () => createLocalAdapters({
    stateDir, store: { root: join(stateDir, 'harness') }, journal: new RunJournal(journalPath),
    binaries: { [harness]: binary },
  })
  const { subscriptionBinding, modelCredential } = subscriptionClaim(harness === 'codex' ? 'openai' : 'anthropic')
  const model = 'fixture-model'
  const assignment = deviceClaimSchema.parse({
    runId, deviceId: 'device-1', issueId: randomUUID(), repoId: randomUUID(), harness, model, prompt: 'hello',
    blueprint: blueprintGrant(), subscriptionBinding, modelCredential: { ...modelCredential, key: token },
    subscriptionContext: { route: subscriptionBinding.route, modelId: model, revision: 3, accountId: 'acct-1', expiresAt: new Date(Date.now() + 60_000).toISOString() },
  })
  const options = {
    runId, cwd: await makeRepo(), prompt: assignment.prompt, model, env: buildChildEnv(),
    log: createLogger({ level: 'silent' }), toolApproval: new ToolApprovalGate(runId, { isLive: () => true }),
  }
  return { host: startHost(), startHost, assignment, options, stateDir, journalPath, binary }
}

it('routes a local subscription through the trusted gateway credential only', async () => {
  const f = await fixture()
  const previous = process.env.FIXTURE_MACHINE_AUTH
  process.env.FIXTURE_MACHINE_AUTH = '1'
  try {
    const session = await f.host.startSubscription(f.assignment, f.options)
    const events = []
    for await (const event of session.events()) events.push(event)
    expect(events.at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded' })
    const recorded = JSON.parse(readFileSync(join(f.stateDir, 'runs', runId, 'native-home', '.claude', 'fixture-auth.json'), 'utf8'))
    expect(recorded).toEqual({ tokenSha: createHash('sha256').update(token).digest('hex'), baseUrl })
    expect(JSON.stringify(events)).not.toContain(token)
  } finally {
    if (previous === undefined) delete process.env.FIXTURE_MACHINE_AUTH
    else process.env.FIXTURE_MACHINE_AUTH = previous
  }
})

it.each(['missing-adapter', 'missing-context', 'wrong-model', 'direct-key'] as const)('fails closed for %s without starting an official CLI', async reason => {
  const f = await fixture()
  if (reason === 'missing-adapter') f.host.adapters.clear()
  if (reason === 'missing-context') delete f.assignment.subscriptionContext
  if (reason === 'wrong-model') f.assignment.subscriptionContext!.modelId = 'other'
  if (reason === 'direct-key') f.assignment.modelCredential!.key = 'not-a-run-gateway-token'
  await expect(f.host.startSubscription(f.assignment, f.options)).rejects.toMatchObject({
    code: 'subscription_local_runtime_unavailable', detail: reason === 'wrong-model' ? 'model_mismatch' : 'assignment_invalid',
  })
})

it.each([
  'E2B_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN',
  'AWS_ACCESS_KEY_ID', 'DATABASE_URL', 'NODE_OPTIONS', 'CODEX_HOME',
])('refuses inherited %s before starting a subscription CLI', async name => {
  const { host, assignment, options } = await fixture()
  const env = { ...options.env, [name]: 'placeholder' }
  await expect(host.startSubscription(assignment, { ...options, env })).rejects.toMatchObject({
    code: 'subscription_local_runtime_unavailable', detail: 'env_not_clean',
  })
})

it('refuses to continue another account’s session without a matching journal entry', async () => {
  const { host, assignment, options } = await fixture()
  const continueSession = { sessionId: 'other-session', runId: 'other-run', message: 'continue' }
  await expect(host.startSubscription({
    ...assignment, issueId: null, continuesRunId: continueSession.runId, resumeSessionId: continueSession.sessionId,
  }, { ...options, continueSession })).rejects.toMatchObject({
    code: 'subscription_local_runtime_unavailable', detail: 'assignment_invalid',
  })
})

it.each(['codex', 'claude_code'] as const)('%s answers a suspended Factory question only on the original account and session', async harness => {
  const { host, startHost, assignment, options, stateDir, journalPath } = await fixture(harness)
  const original = await host.startSubscription(assignment, options)
  for await (const _event of original.events()) { /* drain the actual local adapter */ }
  const questionId = randomUUID()
  new RunJournal(journalPath).put({
    assignment, state: 'stopped', sessionId: original.sessionId, worktree: options.cwd, lastSeq: 0, error: null,
    stopReason: 'asked_human', waitingQuestionId: questionId, updatedAt: new Date().toISOString(),
  })
  expect(readFileSync(journalPath, 'utf8')).not.toContain(token)

  // Re-open the persisted journal with a fresh claim and gateway token.
  const restarted = startHost()
  const next = deviceClaimSchema.parse({
    ...assignment, runId: randomUUID(), prompt: 'Full brief must never replay', followUp: 'Owner answer', questionId,
    requireSessionResume: true, continuesRunId: assignment.runId, resumeSessionId: original.sessionId,
    blueprint: { ...assignment.blueprint, attemptId: randomUUID() },
    modelCredential: { ...assignment.modelCredential, key: 'mkg_' + 'b'.repeat(43) },
  })
  const resume = {
    ...options, runId: next.runId, prompt: next.prompt, requireSessionResume: true,
    toolApproval: new ToolApprovalGate(next.runId, { isLive: () => true }),
    continueSession: { runId: assignment.runId, sessionId: original.sessionId, message: next.followUp! },
  }
  const refusal = { code: 'subscription_local_runtime_unavailable', detail: 'assignment_invalid' }
  for (const changed of [
    { subscriptionBinding: { ...next.subscriptionBinding, bindingId: randomUUID() } },
    { subscriptionBinding: { ...next.subscriptionBinding, ownerId: 'other-owner' } },
    { subscriptionContext: { ...next.subscriptionContext, accountId: 'other-account' } },
    { subscriptionContext: { ...next.subscriptionContext, revision: 4 } },
    { blueprint: { ...next.blueprint, taskId: randomUUID() } },
    { issueId: randomUUID() }, { questionId: randomUUID() }, { repoId: randomUUID() }, { deviceId: randomUUID() },
    { resumeSessionId: 'another-session' }, { requireSessionResume: false },
  ]) {
    const drift = deviceClaimSchema.parse({ ...next, ...changed })
    await expect(restarted.startSubscription(drift, resume)).rejects.toMatchObject(refusal)
  }
  await expect(restarted.startSubscription(next, { ...resume, continueSession: undefined })).rejects.toMatchObject(refusal)
  await expect(restarted.startSubscription(next, { ...resume, cwd: tempDir() })).rejects.toMatchObject(refusal)
  const resumed = await restarted.startSubscription(next, resume)
  for await (const _event of resumed.events()) { /* wait for the answer */ }
  expect(resumed.sessionId).toBe(original.sessionId)
  const history = join(stateDir, 'runs', next.runId, harness === 'codex'
    ? 'codex-home/sessions/fixture-subscription-thread.json'
    : 'native-home/.claude/projects/fixture-question.json')
  expect(JSON.parse(readFileSync(history, 'utf8')).messages).toEqual([assignment.prompt, next.followUp])

  const journal = new RunJournal(journalPath)
  journal.put({ assignment: next, state: 'failed', sessionId: resumed.sessionId, worktree: options.cwd,
    lastSeq: 0, error: null, questionResumeState: 'starting', updatedAt: new Date().toISOString() })
  const recovery = deviceClaimSchema.parse({ ...next, runId: randomUUID(), continuesRunId: next.runId,
    followUp: 'Explicit recovery', blueprint: { ...next.blueprint, attemptId: randomUUID() } })
  const recover = () => startHost().startSubscription(recovery, {
    ...resume, runId: recovery.runId, toolApproval: new ToolApprovalGate(recovery.runId, { isLive: () => true }),
    continueSession: { ...resume.continueSession, runId: next.runId, message: recovery.followUp! },
  })
  await expect(recover()).rejects.toMatchObject(refusal)
  journal.update(next.runId, { questionResumeState: 'accepted' })
  const recovered = await recover()
  for await (const _event of recovered.events()) { /* wait for explicit recovery */ }
  expect(recovered.sessionId).toBe(original.sessionId)
  expect(JSON.parse(readFileSync(history.replace(next.runId, recovery.runId), 'utf8')).messages)
    .toEqual([assignment.prompt, next.followUp, recovery.followUp])
})

for (const harness of ['codex', 'claude_code'] as const)
it.each(['question', 'turn'])(`${harness} local supervisor carries a %s through restart`, async kind => {
  const question = kind === 'question'
  const { Daemon } = await import('./main')
  const { binary, assignment, options } = await fixture(harness)
  const dataDir = tempDir('local-question-')
  const { deviceId, repoId } = assignment
  const server = new MemoryServer(deviceId)
  server.addRepo(deviceId, { repoId, name: 'Local question', path: options.cwd })
  const run = async (job: typeof assignment) => {
    const link = Object.assign(server.link(), {
      prepareRunToolApproval: async (claim: typeof assignment) => new ToolApprovalGate(claim.runId, { isLive: () => true }),
    })
    const daemon = await new Daemon({ dataDir, flavor: 'dev', link, credential: 'synthetic',
      harnessBinaries: { [harness]: binary }, quotaSource: null, log: options.log }).start()
    try {
      const id = server.queueRun(deviceId, job)
      await daemon.syncWithServer()
      await waitFor(() => daemon.supervisor.list().some(entry => entry.runId === id))
      await daemon.supervisor.idle()
      return new RunJournal(join(dataDir, 'runs.json')).get(id)!
    } finally { await daemon.stop() }
  }
  const input = { ...assignment, runId: randomUUID(), threadId: randomUUID(), baseBranch: 'main',
    ...(question ? { kind: 'acceptance' as const, blueprint: blueprintGrant('review'), prompt: 'ORIGINAL_QUESTION', preserveQuestionWorktree: true }
      : { kind: 'implement' as const, blueprint: blueprintGrant(), prompt: 'FIRST_TURN' }) }
  const first = await run(input)
  if (question) expect(first.waitingQuestionId).toBeTruthy()
  expect(first.sessionId).toBeTruthy()
  const next = await run({
    ...input, runId: randomUUID(), blueprint: { ...input.blueprint, attemptId: randomUUID() },
    continuesRunId: input.runId, questionId: first.waitingQuestionId, requireSessionResume: question,
    resumeSessionId: first.sessionId!, followUp: 'OWNER_ANSWER', prompt: 'Full brief must never replay',
  })
  expect(next).toMatchObject({ sessionId: first.sessionId, worktree: first.worktree })
  if (question) expect(next.questionResumeState).toBe('accepted')
  const history = join(dataDir, 'adapters', 'runs', next.assignment.runId, harness === 'codex'
    ? 'codex-home/sessions/fixture-subscription-thread.json'
    : 'native-home/.claude/projects/fixture-question.json')
  expect(JSON.parse(readFileSync(history, 'utf8')).messages).toEqual([input.prompt, 'OWNER_ANSWER'])
})
