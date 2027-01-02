import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import type { PoolClient } from 'pg'
import { db, withDatabaseClient } from '../db'
import type { StandaloneAdmission } from './standalone-input'

const deviceId = randomUUID()
const threadId = randomUUID()
const workspaceId = randomUUID()
const repoId = randomUUID()
const botId = randomUUID()
const environmentId = randomUUID()
const input = {
  userId: 'owner', threadId, workspaceId, botId, machine: { kind: 'device', deviceId },
  message: 'hello', environmentId,
} satisfies StandaloneAdmission
const sourceRun = { id: randomUUID() } as NonNullable<StandaloneAdmission['sourceRun']>
const definition = {
  pinnedDeviceId: deviceId, executionIdentity: { workspaceId, botId },
  projectExecution: { repositoryKey: null, workspaceId, environment: { id: environmentId } },
}

function admission(request: StandaloneAdmission, rows: unknown[][][]) {
  const client = {
    async query(query: { text: string }, args: unknown[]) {
      const result = rows.shift()
      assert.ok(result, query.text)
      if (query.text.includes('from "threads"')) {
        assert.deepEqual(args, [threadId, 'owner', workspaceId, 'work', botId, environmentId])
      } else if (query.text.includes('from "agent_runs"') && query.text.endsWith('for share')) {
        assert.deepEqual(args, [sourceRun.id, 'owner', workspaceId, threadId, deviceId, 'implement', botId, sourceRun.id, 'owner', workspaceId])
      } else if (query.text.includes('from "workspace_environments"')) {
        assert.deepEqual(args, [environmentId, workspaceId, 'workspace', 'owner'])
      } else if (query.text.includes('from "device_repos"')) {
        assert.deepEqual(args, ['owner', deviceId, request.repositoryKey ?? `thread:${threadId}`, ...(request.sourceRun ? [repoId] : [])])
      } else if (query.text.startsWith('insert')) {
        assert.equal(request.sourceRun, undefined)
        assert.deepEqual(args.slice(1), [deviceId, 'owner', `thread:${threadId}`])
      }
      return { rows: result, rowCount: result.length }
    },
  } as unknown as PoolClient
  return withDatabaseClient(client, async () => {
    const { deviceThreadRepository, lockDeviceThread } = await import('./queue-device-target')
    const source = await lockDeviceThread(request, deviceId)
    return deviceThreadRepository(client, request, deviceId, source)
  })
}

test('a destination alone cannot choose a Worker or a credential', async () => {
  const { withStandaloneAdmission } = await import('./queue-admission')
  const client = {} as PoolClient
  const run = (request: StandaloneAdmission) => () => withStandaloneAdmission(client, request, async () => assert.fail('unexpected queue'))
  for (const machine of [input.machine, { ...input.machine, agentId: randomUUID() }, { kind: 'cloud' as const }]) {
    assert.throws(run({ ...input, machine, foremanAttemptId: randomUUID() }), { code: 'threadModelUnavailable' })
  }
  const target = { kind: 'device', deviceId, agentId: randomUUID(), model: 'model',
    entry: { id: 'implementer', harness: 'codex', model: 'model', source: { kind: 'api_key', keyId: randomUUID() } } } as const
  const selection = { selectionMode: 'picked' as const, target }
  assert.throws(run({ ...input, selection }), { code: 'threadCannotContinue' })
  assert.throws(run({ ...input, selection, foremanAttemptId: randomUUID() }), { code: 'threadCannotContinue' })
  assert.throws(run({ ...input, sourceRun }), { code: 'threadCannotContinue' })
  assert.throws(run({ ...input, selection, foremanAttemptId: randomUUID(), machine: { kind: 'cloud' } }),
    { code: 'threadCannotContinue' })
  assert.throws(run({ ...input, sourceRun, selection: { target, selectionMode: 'preference' }, foremanAttemptId: randomUUID() }),
    { code: 'threadCannotContinue' })
})

test('a model choice cannot replace a missing Worker on a prior turn', async () => {
  const { selectThreadAccount } = await import('./worker-selection')
  const { resolveContinuationRunModel } = await import('../thread-continue-runs')
  const { freezeWorkerDefinition } = await import('../agent-kit/worker')
  const keyId = randomUUID(), model = 'fixture-model'
  const agentDefinition = freezeWorkerDefinition({ harness: 'codex', instructions: '', prompt: input.message,
    parent: null, executionId: null, apiKey: { keyId, model } })
  const run = { ...sourceRun, workspaceId, agentDefinition }
  const choice = { model, source: { kind: 'api_key' as const, keyId } }
  await assert.rejects(selectThreadAccount({} as PoolClient, { ...input, sourceRun: run }, choice),
    { code: 'threadCannotContinue' })
  const previous = { harness: 'codex', runModel: { model, apiKeyId: keyId } } as Parameters<typeof resolveContinuationRunModel>[2]
  for (const selected of [undefined, choice])
    await assert.rejects(resolveContinuationRunModel(input.userId, run, previous, selected), { code: 'threadModelUnavailable' })
})

test('first admission reserves an empty logical workspace for this device and thread', async t => {
  const store = await import('../project-resources/store')
  t.mock.module('../project-resources/store', { namedExports: { ...store,
    withProjectResourceLease(user: string, workspace: string, work: (tx: typeof db) => unknown, requireExisting: boolean) {
      assert.deepEqual([user, workspace, requireExisting], ['owner', workspaceId, true])
      return work(db)
    },
  } })
  assert.deepEqual(await admission(input, [[[threadId]], [], [[{}, []]], [], [[repoId, null, null, null]]]),
    { id: repoId, repositoryKey: null, baseBranch: null })
})

test('a continuation reuses the locked checkout even if the device default branch changed', async () => {
  const repositoryKey = 'v2/github.com/example/app'
  const saved = { ...definition, projectExecution: { ...definition.projectExecution, repositoryKey } }
  const rows = [[[threadId]], [], [[randomUUID(), repoId, 'release', saved]], [[repoId, 'git@github.com:example/app.git', null, 'main']]]
  assert.deepEqual(await admission({ ...input, sourceRun, repositoryKey }, rows),
    { id: repoId, repositoryKey, baseBranch: 'release' })
})

test('missing thread, overlapping run, foreign device or workspace, and repository substitution fail closed', async () => {
  const request = { ...input, sourceRun }
  await assert.rejects(admission(input, [[]]), /threadCannotContinue/)
  await assert.rejects(admission(request, [[[threadId]], [[randomUUID()]]]), /runAlreadyActive/)
  await assert.rejects(admission(request, [[[threadId]], [], []]), /threadCannotContinue/)
  for (const saved of [
    { ...definition, executionIdentity: { workspaceId: randomUUID(), botId } },
    { ...definition, executionIdentity: { workspaceId, botId: null } },
    { ...definition, projectExecution: { ...definition.projectExecution, environment: null } },
    { ...definition, pinnedDeviceId: randomUUID() },
  ]) {
    await assert.rejects(admission(request, [[[threadId]], [], [[randomUUID(), repoId, null, saved]]]), /threadCannotContinue/)
  }
  const source = [[randomUUID(), repoId, null, definition]]
  await assert.rejects(admission({ ...request, repositoryKey: 'v2/github.com/example/app' }, [[[threadId]], [], source]), /threadCannotContinue/)
  await assert.rejects(admission(request, [[[threadId]], [], source, [[repoId, null, '/another/checkout', null]]]), /projectRepositoryDenied/)
})

test('a frozen multi-repository thread without a primary never picks the first configured checkout', async () => {
  const repositories = ['app', 'api'].map(name => ({ key: 'v2/github.com/example/' + name, baseBranch: null }))
  assert.deepEqual(await admission({ ...input, repositories }, [[[threadId]], [], [], [[repoId, null, null, null]]]),
    { id: repoId, repositoryKey: null, baseBranch: null })
})

test('new thread repository keys are canonical, unique and cover the explicit target', async () => {
  const { factoryThreadStart } = await import('./foreman-input')
  const start = { expectedOwnerId: 'owner', expectedWorkspaceId: workspaceId, botId, environmentId, requestId: randomUUID(), message: 'test' }
  const app = 'v2/github.com/example/app', api = 'v2/github.com/example/api'
  assert.deepEqual(factoryThreadStart.parse({ ...start, repositoryKeys: [app.toUpperCase(), api] }).repositoryKeys, [app, api])
  assert.deepEqual(factoryThreadStart.parse({ ...start, surface: 'bot', repositoryKeys: [app.toUpperCase()] }).repositoryKeys, [app])
  for (const extra of [{ repositoryKeys: [] }, { repositoryKeys: [app, app.toUpperCase()] }, { repositoryKeys: [api], repositoryKey: app },
    { delivery: 'pull_request', repositoryKey: app, surface: 'bot' }, { needsSpec: true, repositoryKey: app, surface: 'bot' }, { repositories: [{ key: app, baseBranch: 'main' }] }])
    assert.equal(factoryThreadStart.safeParse({ ...start, ...extra }).success, false)
})
