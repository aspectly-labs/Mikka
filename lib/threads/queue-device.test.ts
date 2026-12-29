import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import type { PoolClient } from 'pg'
import { db, withDatabaseClient } from '../db'
import { threadModelHarness } from '../model-order-plan'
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

test('a named model selects the matching CLI before the general preference', () => {
  const offer = (harness: 'codex' | 'claude_code', model: string) => ({
    harness, model, provider: 'openai', source: { kind: 'api_key' as const, keyId: 'key' },
  })
  const entries = [{ ...offer('codex', 'first'), id: '1' }, { ...offer('claude_code', 'second'), id: '2' }]
  const order = { preferredHarness: 'codex', entries } as const
  assert.equal(threadModelHarness(order), 'codex')
  assert.equal(threadModelHarness(order, 'second'), 'claude_code')
  assert.equal(threadModelHarness({ ...order, preferredHarness: 'claude_code' }, 'first'), 'codex')
  assert.equal(threadModelHarness(order, 'shared', [offer('claude_code', 'shared'), offer('codex', 'shared')]), 'codex')
  const extra = offer('claude_code', 'extra')
  assert.equal(threadModelHarness(order, 'extra', [extra]), 'claude_code')
  assert.equal(threadModelHarness(order, 'openai/extra', [extra]), 'claude_code')
  assert.equal(threadModelHarness(order, 'openai/second', [entries[1], offer('codex', 'second')]), 'claude_code')
  assert.equal(threadModelHarness(order, 'openai/second', [entries[1], offer('codex', 'openai/second')]), 'codex')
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
