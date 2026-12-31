import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { captureFixtureLiveEffects } from '../tests/support/live-runtime'
import type { PoolClient } from 'pg'
import { observeCommitEffects } from './db/commit-effects'

const scheduledAfter = captureFixtureLiveEffects()
import { type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns } from './db/schema'

// Exercise the actual lease settlement writer with controlled persistence.
// No PostgreSQL, credentials, models or network calls are used.
const botId = '28700000-0000-4000-8000-000000000011'
const workspaceId = '28700000-0000-4000-8000-000000000012'
const now = new Date('2026-11-06T00:00:00.000Z')
let observedAt = now.getTime()
let scenario: 'expired' | 'queued' = 'expired'
const lost = { id: '28700000-0000-4000-8000-000000000041', userId: 'synthetic-owner', botId, workspaceId,
  agentId: 'agent', deviceId: 'device', deviceRepoId: 'repository', issueId: 'issue',
  status: 'running', kind: 'implement', prompt: 'Already authorized task', baseBranch: 'main',
  attempt: 1, stopRequestedAt: null, leaseExpiresAt: new Date(0) }
let inserted: Record<string, unknown> | undefined
let transactions = 0
let selections = 0
const dialect = new PgDialect()
const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim()
function queryOf(statement: SQL) {
  const query = dialect.sqlToQuery(statement)
  return { ...query, sql: normalize(query.sql) }
}
type Event = { botId: string; kind: string; payload: Record<string, unknown> }
const events: Event[] = [], revoked: string[] = []
const client = { async query(command: string) {
  assert.ok(['BEGIN', 'COMMIT', 'ROLLBACK'].includes(command))
  return { command, rows: [] }
} } as unknown as PoolClient
observeCommitEffects(client)
const tx = {
  session: { client },
  execute: async () => { throw Error('Unexpected transactional SQL in legacy retry fixture') },
  update(table: unknown) { assert.equal(table, agentRuns); return { set() { return { where() { return { returning: async () => [{ ...lost, status: 'failed' }] } } } } } },
  insert(table: unknown) { assert.equal(table, agentRuns); return { values: async (value: Record<string, unknown>) => { inserted = value } } },
}
const database = {
  execute: async () => { throw Error('A local disconnect cannot seek a replacement machine') },
  select() {
    let condition: SQL
    const selection = {
      from(value: unknown) { assert.equal(value, agentRuns); return selection },
      where(value: SQL) { condition = value; return selection },
      limit: async () => {
        const { params, sql: text } = queryOf(condition)
        assert.ok(params.includes(lost.userId))
        assert.match(text, /status='queued' AND "agent_runs"\."stopRequestedAt" IS NOT NULL/)
        assert.ok(!text.includes('retryOf'))
        selections++
        return scenario === 'expired' ? [lost] : []
      },
    }
    return selection
  },
  transaction: async (fn: (transaction: typeof tx) => Promise<unknown>) => {
    transactions++
    const scheduledBefore = scheduledAfter.length
    await client.query('BEGIN')
    try {
      const result = await fn(tx)
      assert.equal(scheduledAfter.length, scheduledBefore, 'retry effects stay behind COMMIT')
      await client.query('COMMIT')
      return result
    } catch (error) { await client.query('ROLLBACK'); throw error }
  },
}
mock.module(new URL('./db/index.ts', import.meta.url).href, { namedExports: {
  db: database,
  withDatabaseClient: () => { throw Error('Unexpected client for a local retry') },
  pool: { query: () => { throw Error('Unexpected resource read for a local retry') } },
} })
mock.module(new URL('./workspace-db.ts', import.meta.url).href, { namedExports: {
  workspaceDb: { transaction: () => { throw Error('A lost local lease cannot authorize another attempt') } },
  workspacePool: { query: () => { throw Error('Unexpected workspace query') } },
} })
mock.module(new URL('./coordinator-event-store.ts', import.meta.url).href, { namedExports: {
  recordCoordinatorEvent: async (_tx: unknown, event: Event) => { events.push(event) },
} })
mock.module(new URL('./coordinator/wake.ts', import.meta.url).href, { namedExports: { wakeCoordinator: () => { throw Error('Unexpected wake') } } })
mock.module(new URL('./mcp/worker.ts', import.meta.url).href, { namedExports: { revokeRunTokens: async (id: string) => { revoked.push(id) } } })
// The writer must schedule its exact committed source for downstream cleanup;
// recording storage and Factory reconciliation have separate persistence tests.
const stopRecordings = mock.fn((ids: string[]) => {
  assert.deepEqual(ids, [lost.id]); assert.equal(inserted, undefined); assert.deepEqual(revoked, [lost.id])
})
const afterEnded = mock.fn(async (userId: string, runId: string) => {
  assert.deepEqual([userId, runId], [lost.userId, lost.id]); assert.equal(inserted, undefined)
  assert.deepEqual(revoked, [lost.id]); assert.equal(stopRecordings.mock.callCount(), 1)
  return 0
})
mock.module(new URL('./captures/run-end.ts', import.meta.url).href, { namedExports: { stopRecordingsAfter: stopRecordings } })
mock.module(new URL('./run-completion-effects.ts', import.meta.url).href, { namedExports: { afterRunEnded: afterEnded } })
const recoveryHandoff = mock.fn(async (_pool: unknown, identity: unknown, prompt: string) => {
  assert.equal(identity, lost)
  return { prompt, briefing: '' }
})
mock.module(new URL('./factory/handoff.ts', import.meta.url).href, { namedExports: { factoryRecoveryHandoff: recoveryHandoff } })

test('unbound private Bot run is settled without authorizing a device retry', async t => {
  t.mock.method(Date, 'now', () => observedAt)
  const { reclaimLostRuns } = await import('./run-leases')
  await reclaimLostRuns(lost.userId, now)
  assert.equal(transactions, 1)
  assert.equal(inserted, undefined)
  assert.equal(recoveryHandoff.mock.callCount(), 0)
  assert.deepEqual(revoked, [lost.id])
  assert.equal(events.length, 1)
  assert.equal(events[0].botId, botId)
  assert.equal(events[0].kind, 'run_finished')
  assert.equal(events[0].payload.stopReason, 'device_lost')
  assert.match(String(events[0].payload.summary), /device disconnected.*resume/i)
  assert.equal(events[0].payload.noMachine, undefined)
  assert.equal(afterEnded.mock.callCount(), 1)
})

test('a queued retry does not trigger a second search for idle devices', async t => {
  selections = 0
  scenario = 'queued'
  observedAt = now.getTime()
  transactions = 0
  inserted = undefined
  events.length = 0
  revoked.length = 0
  stopRecordings.mock.resetCalls()
  afterEnded.mock.resetCalls()
  t.mock.method(Date, 'now', () => observedAt)
  const { reclaimLostRuns } = await import('./run-leases')
  await reclaimLostRuns(lost.userId, now)
  assert.equal(selections, 1)
  assert.equal(transactions, 0)
  assert.equal(inserted, undefined)
  assert.deepEqual(events, [])
  assert.deepEqual(revoked, [])
  assert.equal(stopRecordings.mock.callCount(), 0)
  assert.equal(afterEnded.mock.callCount(), 0)
})
