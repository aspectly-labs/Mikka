import assert from 'node:assert/strict'
import { after, mock, test } from 'node:test'
import { agents, bots, devices } from './db/schema'
import { DEFAULT_AGENT_DEFINITION } from './agent-kit/builtin'
import { makeSnapshot } from './agent-kit/definition'
import { personalWorkerMailboxScopeMatches } from './personal-mailbox-capability'
import { overrideDeploymentSwitch } from './deployment-switches'

// Real dispatch functions, controlled persistence. These tests never open a
// database or invoke a provider and do not prove FK/locking behavior.
const owner = 'synthetic-owner', botId = '28700000-0000-4000-8000-000000000011'
const workspaceId = '28700000-0000-4000-8000-000000000012'
const agentId = '28700000-0000-4000-8000-000000000013', repoId = '28700000-0000-4000-8000-000000000014', issueId = '28700000-0000-4000-8000-000000000015'
const connectionId = '28700000-0000-4000-8000-000000000019'
const repoUrl = 'https://github.com/example/fixture.git'
const execution = { status: 'running' as const, id: '28700000-0000-4000-8000-000000000016', snapshot: makeSnapshot('28700000-0000-4000-8000-000000000017', 1, { ...DEFAULT_AGENT_DEFINITION, tools: ['mailbox_inbox'] }, 'HOST', { harness: 'ai_sdk', model: 'synthetic' }) }
let ownedBot = true, botQueries = 0
const inserted: Record<string, unknown>[] = []
const database = {
  select() {
    let table: unknown
    const query = { from(value: unknown) { table = value; return query }, where() { return query }, async limit() {
      if (table === agents) return [{ id: agentId, deviceId: 'device', harness: 'codex', instructions: 'Fixture' }]
      if (table === devices) return [{ enabled: true, harnesses: [{ harness: 'codex', installed: true }] }]
      assert.equal(table, bots); botQueries++; return ownedBot ? [{ workspaceId }] : []
    } }; return query
  },
}
mock.module(new URL('./db/index.ts', import.meta.url).href, { namedExports: { db: database, pool: { query: async (sql: string, params: unknown[] = []) => {
  if (sql.startsWith('SELECT "workspaceId" FROM bots')) {
    assert.deepEqual(params, [botId, owner]); assert.ok(sql.includes('"ownerId"=$2'))
    return { rows: ownedBot ? [{ workspaceId }] : [], rowCount: ownedBot ? 1 : 0 }
  }
  return { rows: [], rowCount: 0 }
} }, withDatabaseClient: () => { throw Error('Factory transactions are outside the mailbox snapshot producer fixture') } } })
mock.module(new URL('./device-repositories.ts', import.meta.url).href, { namedExports: { ensureDeviceRepository: async (userId: string, deviceId: string, repo: string) => {
  assert.equal(userId, owner); assert.equal(deviceId, 'device'); assert.equal(repo, repoUrl)
  return { id: repoId, baseBranch: 'main' }
} } })
// This suite owns producer snapshots. Real admission/locking is tested separately against PostgreSQL.
mock.module(new URL('./run-admission-store.ts', import.meta.url).href, { namedExports: { acceptLocalRun: async (input: { id: string; definition: unknown }) => {
  inserted.push({ agentDefinition: input.definition }); return { runId: input.id }
} } })
mock.module(new URL('./issue-access.ts', import.meta.url).href, { namedExports: { requireUser: () => { throw Error('Unexpected user session lookup') }, issueForUser: async (id: string) => { assert.equal(id, owner); return { id: issueId, workspaceId, ownershipState: 'bound', title: 'Fixture', content: null } } } })
mock.module(new URL('./subscription-repository.ts', import.meta.url).href, { namedExports: { SubscriptionRepository: class {
  async nativeBinding(userId: string, consumerId: string, harness: string, _bindingId?: string, namespace?: string) {
    assert.deepEqual([userId, consumerId, harness, namespace], [owner, agentId, 'codex', workspaceId])
    return { id: '28700000-0000-4000-8000-000000000018', ownerId: owner, consumerId: agentId, workspaceId, connectionId, connectionRevision: 1, modelId: 'fixture', route: 'codex_cli' }
  }
} } })
after(() => {
  overrideDeploymentSwitch('personalMailbox', undefined)
  overrideDeploymentSwitch('byos', undefined)
})

test('actual personal producer freezes the task workspace with or without a Bot and keeps mailbox-off namespace reads query-free', async () => {
  const { queueRun } = await import('./agent-runs')
  overrideDeploymentSwitch('byos', true)
  overrideDeploymentSwitch('personalMailbox', true)
  for (const bot of [botId, null]) {
    await queueRun(owner, { issueId, agentId, repo: repoUrl, model: 'fixture' }, bot, execution)
    assert.equal(personalWorkerMailboxScopeMatches('codex', inserted.at(-1)!.agentDefinition, { botId: bot, workspaceId }), true)
  }
  ownedBot = false
  const count = inserted.length
  await assert.rejects(queueRun(owner, { issueId, agentId, repo: repoUrl, model: 'fixture' }, botId, execution), { code: 'botNotFound' })
  assert.equal(inserted.length, count)
  overrideDeploymentSwitch('personalMailbox', false)
  // Identity authorization still applies with the mailbox off; only the
  // mailbox namespace projection is skipped.
  ownedBot = true
  const lookups = botQueries
  await queueRun(owner, { issueId, agentId, repo: repoUrl, model: 'fixture' }, botId, execution)
  assert.equal(botQueries, lookups)
  assert.equal((inserted.at(-1)!.agentDefinition as { mailbox?: unknown }).mailbox, undefined)
})
