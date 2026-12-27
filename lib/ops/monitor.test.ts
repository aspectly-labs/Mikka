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

type FailureCase = {
  name: string
  step: FakeStep
  expectedCode: string
  expectRollback: boolean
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

const throwOnMatch = (needle: string, message: string, code: string): FakeStep => ({
  onQuery(sql) {
    if (sql.includes(needle)) throw Object.assign(new Error(message), { code })
  },
})

async function runFailureCases(
  t: test.TestContext,
  stage: 'read_state' | 'persist',
  leadingSteps: FakeStep[],
  privateMarker: string,
  cases: FailureCase[],
) {
  for (const item of cases) {
    await t.test(item.name, async st => {
      const logged: unknown[][] = []
      st.mock.method(console, 'error', (...values: unknown[]) => { logged.push(values) })
      const span = mockActiveSpan(st)
      const { pool, calls } = makeFakePool([...leadingSteps, item.step])

      const result = await collectOperationalSignals(pool)
      assert.equal(result.databaseAvailable, true)
      assert.equal(result.persisted, false)
      assert.deepEqual(logged, [['[ops] database probe failed', { stage, code: item.expectedCode }]])
      assert.deepEqual(span.attrs, { 'mikka.ops.database_stage': stage, 'mikka.ops.database_code': item.expectedCode })
      assert.equal(span.getStatus()?.code, SpanStatusCode.ERROR)
      assert.ok(!JSON.stringify({ logged, attrs: span.attrs }).includes(privateMarker))

      if (item.expectRollback) {
        const failedCall = calls[leadingSteps.length]
        assert.equal(failedCall.statements.at(-1), 'ROLLBACK')
        assert.equal(failedCall.released, 1)
      }
    })
  }
}

test('readMonitorState failures record closed stage and code via cause chain without leaking secrets', async t => {
  const marker = 'secret-read-state-payload'
  await runFailureCases(t, 'read_state', [{}], marker, [
    { name: 'connect ECONNREFUSED', step: { connectError: Object.assign(new Error(marker), { code: 'ECONNREFUSED' }) }, expectedCode: 'ECONNREFUSED', expectRollback: false },
    { name: 'advisory lock timeout 55P03', step: throwOnMatch('pg_advisory_xact_lock', marker, '55P03'), expectedCode: '55P03', expectRollback: true },
    { name: 'permission denied 42501', step: throwOnMatch('FROM ops_monitor_observations', marker, '42501'), expectedCode: '42501', expectRollback: true },
    { name: 'unrecognized error maps to unknown', step: throwOnMatch('FROM ops_monitor_observations', marker, 'P0001'), expectedCode: 'unknown', expectRollback: true },
  ])
})

test('persistObservation failures record closed stage and code including state conflicts without leaking secrets', async t => {
  const marker = 'secret-persist-payload'
  await runFailureCases(t, 'persist', [{}, {}], marker, [
    {
      name: 'optimistic concurrency conflict records opsMonitorStateConflict',
      step: { onQuery: sql => (sql.includes('FROM ops_monitor_observations') ? { rows: [{ id: 'other-row-id', collector: null }] } : undefined) },
      expectedCode: 'opsMonitorStateConflict',
      expectRollback: true,
    },
    { name: 'connect ECONNREFUSED', step: { connectError: Object.assign(new Error(marker), { code: 'ECONNREFUSED' }) }, expectedCode: 'ECONNREFUSED', expectRollback: false },
    { name: 'undefined table 42P01', step: throwOnMatch('INSERT INTO ops_monitor_observations', marker, '42P01'), expectedCode: '42P01', expectRollback: true },
    { name: 'trigger exception P0001 maps to unknown', step: throwOnMatch('INSERT INTO ops_monitor_observations', marker, 'P0001'), expectedCode: 'unknown', expectRollback: true },
  ])
})

test('broken telemetry during read_state or persist failure preserves persisted=false and client cleanup', async t => {
  t.mock.method(trace, 'getActiveSpan', () => { throw new Error('telemetry-broken') })
  t.mock.method(console, 'error', () => { throw new Error('console-broken') })

  for (const [leading, step] of [
    [[{}], throwOnMatch('FROM ops_monitor_observations', 'denied', '42501')],
    [[{}, {}], throwOnMatch('INSERT INTO ops_monitor_observations', 'timeout', '57014')],
  ] as Array<[FakeStep[], FakeStep]>) {
    const { pool, calls } = makeFakePool([...leading, step])
    const result = await collectOperationalSignals(pool)
    assert.equal(result.databaseAvailable, true)
    assert.equal(result.persisted, false)
    assert.equal(calls[leading.length].statements.at(-1), 'ROLLBACK')
    assert.equal(calls[leading.length].released, 1)
  }
})
