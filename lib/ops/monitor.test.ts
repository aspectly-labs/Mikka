import assert from 'node:assert/strict'
import test from 'node:test'
import { SpanStatusCode, trace } from '@opentelemetry/api'
import type { Pool } from 'pg'
import { collectOperationalSignals } from './monitor'

const healthySignalsRow = {
  staleWake: 0,
  exhaustedWake: 0,
  expiredRunLease: 0,
  uncertainEffect: 0,
  staleEffect: 0,
  overdueAccountDeletion: 0,
  overdueSecretCleanup: 0,
  dueTotal: 0,
  dueSuccessful: 0,
  dispatchTotal: 0,
  dispatchStarted: 0,
}

type FakeStep = {
  connectError?: unknown
  onQuery?: (sql: string) => unknown
}

function makeFakePool(steps: FakeStep[]) {
  let index = 0
  const calls: Array<{ statements: string[]; released: number }> = []
  const pool = {
    async connect() {
      const step = steps[index++] ?? {}
      if (step.connectError !== undefined) throw step.connectError
      const record = { statements: [] as string[], released: 0 }
      calls.push(record)
      return {
        async query(sql: string) {
          record.statements.push(sql)
          if (step.onQuery) {
            const result = step.onQuery(sql)
            if (result !== undefined) return result
          }
          if (sql.startsWith('SELECT\n')) return { rows: [healthySignalsRow] }
          if (sql.includes('FROM ops_monitor_observations')) return { rows: [] }
          return { rows: [] }
        },
        release() {
          record.released += 1
        },
      }
    },
  }
  return { pool: pool as unknown as Pool, calls }
}

function mockActiveSpan(t: test.TestContext) {
  const attrs: Record<string, unknown> = {}
  let status: { code: SpanStatusCode } | undefined
  t.mock.method(trace, 'getActiveSpan', () => ({
    setAttributes(next: Record<string, unknown>) {
      Object.assign(attrs, next)
    },
    setStatus(next: { code: SpanStatusCode }) {
      status = next
    },
  }))
  return { attrs, getStatus: () => status }
}

test('readMonitorState failures record closed stage and code via cause chain without leaking secrets', async t => {
  const privateMarker = 'secret-read-state-payload'
  const cases: Array<{ name: string; step: FakeStep; expectedCode: string; expectRollback: boolean }> = [
    {
      name: 'connect ECONNREFUSED',
      step: { connectError: Object.assign(new Error(privateMarker), { code: 'ECONNREFUSED' }) },
      expectedCode: 'ECONNREFUSED',
      expectRollback: false,
    },
    {
      name: 'advisory lock timeout 55P03',
      step: {
        onQuery(sql) {
          if (sql.includes('pg_advisory_xact_lock')) throw Object.assign(new Error(privateMarker), { code: '55P03' })
        },
      },
      expectedCode: '55P03',
      expectRollback: true,
    },
    {
      name: 'permission denied 42501',
      step: {
        onQuery(sql) {
          if (sql.includes('FROM ops_monitor_observations')) throw Object.assign(new Error(privateMarker), { code: '42501' })
        },
      },
      expectedCode: '42501',
      expectRollback: true,
    },
    {
      name: 'unrecognized error maps to unknown',
      step: {
        onQuery(sql) {
          if (sql.includes('FROM ops_monitor_observations')) throw Object.assign(new Error(privateMarker), { code: 'P0001' })
        },
      },
      expectedCode: 'unknown',
      expectRollback: true,
    },
  ]

  for (const item of cases) {
    await t.test(item.name, async st => {
      const logged: unknown[][] = []
      st.mock.method(console, 'error', (...values: unknown[]) => { logged.push(values) })
      const span = mockActiveSpan(st)
      const { pool, calls } = makeFakePool([{}, item.step])

      const result = await collectOperationalSignals(pool)
      assert.equal(result.databaseAvailable, true)
      assert.equal(result.persisted, false)
      assert.deepEqual(logged, [['[ops] database probe failed', { stage: 'read_state', code: item.expectedCode }]])
      assert.deepEqual(span.attrs, { 'mikka.ops.database_stage': 'read_state', 'mikka.ops.database_code': item.expectedCode })
      assert.equal(span.getStatus()?.code, SpanStatusCode.ERROR)
      assert.ok(!JSON.stringify({ logged, attrs: span.attrs }).includes(privateMarker))

      if (item.expectRollback) {
        assert.equal(calls.length, 2)
        assert.equal(calls[1].statements.at(-1), 'ROLLBACK')
        assert.equal(calls[1].released, 1)
      }
    })
  }
})

test('persistObservation failures record closed stage and code including state conflicts without leaking secrets', async t => {
  const privateMarker = 'secret-persist-payload'
  const cases: Array<{ name: string; step: FakeStep; expectedCode: string; expectRollback: boolean }> = [
    {
      name: 'optimistic concurrency conflict records opsMonitorStateConflict',
      step: {
        onQuery(sql) {
          if (sql.includes('FROM ops_monitor_observations')) return { rows: [{ id: 'other-row-id', collector: null }] }
        },
      },
      expectedCode: 'opsMonitorStateConflict',
      expectRollback: true,
    },
    {
      name: 'connect ECONNREFUSED',
      step: { connectError: Object.assign(new Error(privateMarker), { code: 'ECONNREFUSED' }) },
      expectedCode: 'ECONNREFUSED',
      expectRollback: false,
    },
    {
      name: 'undefined table 42P01',
      step: {
        onQuery(sql) {
          if (sql.startsWith('INSERT INTO ops_monitor_observations')) throw Object.assign(new Error(privateMarker), { code: '42P01' })
        },
      },
      expectedCode: '42P01',
      expectRollback: true,
    },
    {
      name: 'trigger exception P0001 maps to unknown',
      step: {
        onQuery(sql) {
          if (sql.startsWith('INSERT INTO ops_monitor_observations')) throw Object.assign(new Error(privateMarker), { code: 'P0001' })
        },
      },
      expectedCode: 'unknown',
      expectRollback: true,
    },
  ]

  for (const item of cases) {
    await t.test(item.name, async st => {
      const logged: unknown[][] = []
      st.mock.method(console, 'error', (...values: unknown[]) => { logged.push(values) })
      const span = mockActiveSpan(st)
      const { pool, calls } = makeFakePool([{}, {}, item.step])

      const result = await collectOperationalSignals(pool)
      assert.equal(result.databaseAvailable, true)
      assert.equal(result.persisted, false)
      assert.deepEqual(logged, [['[ops] database probe failed', { stage: 'persist', code: item.expectedCode }]])
      assert.deepEqual(span.attrs, { 'mikka.ops.database_stage': 'persist', 'mikka.ops.database_code': item.expectedCode })
      assert.equal(span.getStatus()?.code, SpanStatusCode.ERROR)
      assert.ok(!JSON.stringify({ logged, attrs: span.attrs }).includes(privateMarker))

      if (item.expectRollback) {
        assert.equal(calls.length, 3)
        assert.equal(calls[2].statements.at(-1), 'ROLLBACK')
        assert.equal(calls[2].released, 1)
      }
    })
  }
})

test('broken telemetry during read_state or persist failure preserves persisted=false and client cleanup', async t => {
  t.mock.method(trace, 'getActiveSpan', () => { throw new Error('telemetry-broken') })
  t.mock.method(console, 'error', () => { throw new Error('console-broken') })

  const { pool: readPool, calls: readCalls } = makeFakePool([
    {},
    {
      onQuery(sql) {
        if (sql.includes('FROM ops_monitor_observations')) throw Object.assign(new Error('denied'), { code: '42501' })
      },
    },
  ])
  const readResult = await collectOperationalSignals(readPool)
  assert.equal(readResult.databaseAvailable, true)
  assert.equal(readResult.persisted, false)
  assert.equal(readCalls[1].statements.at(-1), 'ROLLBACK')
  assert.equal(readCalls[1].released, 1)

  const { pool: persistPool, calls: persistCalls } = makeFakePool([
    {},
    {},
    {
      onQuery(sql) {
        if (sql.startsWith('INSERT INTO ops_monitor_observations')) throw Object.assign(new Error('timeout'), { code: '57014' })
      },
    },
  ])
  const persistResult = await collectOperationalSignals(persistPool)
  assert.equal(persistResult.databaseAvailable, true)
  assert.equal(persistResult.persisted, false)
  assert.equal(persistCalls[2].statements.at(-1), 'ROLLBACK')
  assert.equal(persistCalls[2].released, 1)
})
