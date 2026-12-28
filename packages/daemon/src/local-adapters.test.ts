import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { RunAssignment } from '@mikka/protocol'
import { cleanupTempDirs, makeRepo, tempDir } from '../test/helpers'
import { ToolApprovalGate } from './agents/tool-approval'
import { buildChildEnv } from './env'
import { MANAGED_HARNESSES } from './harness-install'
import { createLogger } from './log'
import { createLocalAdapters } from './local-adapters'

afterEach(cleanupTempDirs)

const token = 'mkg_' + 'a'.repeat(43)
const baseUrl = 'https://mikka.test/api/model-gateway/anthropic'
const runId = 'local-subscription'

async function fixture() {
  const stateDir = join(tempDir(), 'adapters')
  const host = createLocalAdapters({
    stateDir, store: { root: join(stateDir, 'harness') },
    binaries: { claude_code: resolve(import.meta.dirname, '../test/fakes/fake-claude-subscription.mjs') },
  })
  const assignment = {
    runId, deviceId: 'device-1', harness: 'claude_code', model: 'claude-test',
    subscriptionBinding: { bindingId: 'b', ownerId: 'o', workspaceId: 'w', consumerId: 'c', route: 'claude_code_cli' },
    subscriptionContext: { route: 'claude_code_cli', modelId: 'claude-test', revision: 3, accountId: 'acct-1', expiresAt: new Date(Date.now() + 60_000).toISOString() },
    modelCredential: { kind: 'provider', protocol: 'anthropic', baseUrl, key: token },
  } as unknown as RunAssignment
  const options = {
    runId, cwd: await makeRepo(), prompt: 'hello', model: 'claude-test', env: buildChildEnv(),
    log: createLogger({ level: 'silent' }), toolApproval: new ToolApprovalGate(runId, { isLive: () => true }),
  }
  return { host, assignment, options, stateDir }
}

it('provides adapters only for the managed harnesses', () => {
  const stateDir = tempDir()
  const { adapters } = createLocalAdapters({ stateDir, store: { root: join(stateDir, 'harness') } })
  expect(new Set(adapters.keys())).toEqual(new Set(MANAGED_HARNESSES))
})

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
