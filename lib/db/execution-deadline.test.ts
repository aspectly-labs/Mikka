import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import type { Pool, PoolClient } from 'pg'
import {
  applyExecutionDeadline,
  buildExecutionDeadlineQuery,
  DB_EXECUTION_DEADLINES,
  DEFAULT_POOL_LIMITS,
  resolveExecutionDeadline,
  withExecutionDeadlineTransaction,
  type ExecutionDeadlineProfile,
} from './execution-deadline'

type RecordedQuery = { text: string; values?: unknown[] }

function createMockTransactionPool(options: {
  onQuery?: (text: string, values: unknown[] | undefined, client: EventEmitter) => void | Promise<void>
} = {}) {
  const queries: RecordedQuery[] = []
  const releases: Array<unknown> = []
  let connects = 0
  const emitter = new EventEmitter()
  const client = Object.assign(emitter, {
    async query(text: string, values?: unknown[]) {
      queries.push({ text, values })
      await options.onQuery?.(text, values, emitter)
      return { rows: [], rowCount: 0 }
    },
    release(err?: unknown) {
      releases.push(err)
    },
  })
  const pool = {
    async connect() {
      connects++
      return client as unknown as PoolClient
    },
  }
  return {
    pool: pool as unknown as Pick<Pool, 'connect'>,
    client,
    queries,
    releases,
    get connects() {
      return connects
    },
  }
}

test('DEFAULT_POOL_LIMITS defines connection lifecycle only without PgBouncer-unsafe startup timeouts', () => {
  assert.equal(Object.isFrozen(DEFAULT_POOL_LIMITS), true)
  assert.deepEqual(DEFAULT_POOL_LIMITS, {
    max: 5,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 20_000,
  })
  assert.equal('statement_timeout' in DEFAULT_POOL_LIMITS, false)
  assert.equal('lock_timeout' in DEFAULT_POOL_LIMITS, false)
  assert.equal('idle_in_transaction_session_timeout' in DEFAULT_POOL_LIMITS, false)
})

test('DB_EXECUTION_DEADLINES profiles are frozen, positive integers, and ordered lock <= statement <= idle', () => {
  assert.equal(Object.isFrozen(DB_EXECUTION_DEADLINES), true)
  for (const [name, deadline] of Object.entries(DB_EXECUTION_DEADLINES)) {
    assert.equal(Object.isFrozen(deadline), true, `${name} must be frozen`)
    assert.ok(Number.isInteger(deadline.lockTimeoutMs) && deadline.lockTimeoutMs > 0, `${name} lockTimeoutMs`)
    assert.ok(Number.isInteger(deadline.statementTimeoutMs) && deadline.statementTimeoutMs > 0, `${name} statementTimeoutMs`)
    assert.ok(Number.isInteger(deadline.idleInTransactionTimeoutMs) && deadline.idleInTransactionTimeoutMs > 0, `${name} idleInTransactionTimeoutMs`)
    assert.ok(deadline.lockTimeoutMs <= deadline.statementTimeoutMs, `${name}: lock <= statement`)
    assert.ok(deadline.statementTimeoutMs <= deadline.idleInTransactionTimeoutMs, `${name}: statement <= idle`)
  }
})

test('resolveExecutionDeadline honors profile defaults and clamps against RequestBudget', () => {
  const base = resolveExecutionDeadline('read')
  assert.deepEqual(base, {
    lockTimeoutMs: 5_000,
    statementTimeoutMs: 10_000,
    idleInTransactionTimeoutMs: 30_000,
  })

  const tight = resolveExecutionDeadline('read', { deadline: Date.now() + 2_400 })
  assert.ok(tight.lockTimeoutMs > 0 && tight.lockTimeoutMs <= 2_400)
  assert.ok(tight.statementTimeoutMs > 0 && tight.statementTimeoutMs <= 2_400)
  assert.ok(tight.idleInTransactionTimeoutMs > 0 && tight.idleInTransactionTimeoutMs <= 2_400)

  const generous = resolveExecutionDeadline('governanceQuota', { deadline: Date.now() + 120_000 })
  assert.deepEqual(generous, DB_EXECUTION_DEADLINES.governanceQuota)
})

test('resolveExecutionDeadline fails closed when RequestBudget is expired or aborted', () => {
  assert.throws(
    () => resolveExecutionDeadline('read', { deadline: Date.now() - 10 }),
    (error: unknown) => error instanceof DOMException && error.name === 'TimeoutError',
  )

  const controller = new AbortController()
  const reason = new Error('client disconnected')
  controller.abort(reason)
  assert.throws(
    () => resolveExecutionDeadline('read', { deadline: Date.now() + 10_000, signal: controller.signal }),
    (error: unknown) => error === reason,
  )
})

test('buildExecutionDeadlineQuery emits transaction-local pg_settings clamp and validates inputs', () => {
  const query = buildExecutionDeadlineQuery(DB_EXECUTION_DEADLINES.billingAdmission)
  assert.match(query.text, /set_config\(settings\.name,/i)
  assert.match(query.text, /least\(coalesce\(nullif\(settings\.setting::int, 0\), budget\.ms\), budget\.ms\)::text, true\)/i)
  assert.match(query.text, /FROM pg_catalog\.pg_settings settings/i)
  assert.match(query.text, /'lock_timeout', \$1::int/)
  assert.match(query.text, /'statement_timeout', \$2::int/)
  assert.match(query.text, /'idle_in_transaction_session_timeout', \$3::int/)
  assert.deepEqual(query.values, [5_000, 10_000, 30_000])

  assert.throws(
    () => buildExecutionDeadlineQuery({ lockTimeoutMs: 0, statementTimeoutMs: 1000, idleInTransactionTimeoutMs: 1000 }),
    RangeError,
  )
  assert.throws(
    () => buildExecutionDeadlineQuery({ lockTimeoutMs: 1000, statementTimeoutMs: Number.NaN, idleInTransactionTimeoutMs: 1000 }),
    RangeError,
  )
})

test('applyExecutionDeadline executes the clamp query with resolved values', async () => {
  const calls: RecordedQuery[] = []
  const fakeClient = {
    async query(text: string, values?: unknown[]) {
      calls.push({ text, values })
      return { rows: [], rowCount: 0 }
    },
  } as unknown as Pick<PoolClient, 'query'>

  const applied = await applyExecutionDeadline(fakeClient, 'billingWrite')
  assert.deepEqual(applied, DB_EXECUTION_DEADLINES.billingWrite)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].values, [10_000, 15_000, 30_000])
})

test('withExecutionDeadlineTransaction commits, releases cleanly, and detaches error listeners', async () => {
  const mock = createMockTransactionPool()
  const value = await withExecutionDeadlineTransaction(mock.pool, 'governanceWrite', async tx => {
    await tx.query('SELECT 1')
    return 'ok'
  })

  assert.equal(value, 'ok')
  assert.equal(mock.connects, 1)
  assert.equal(mock.queries[0].text, 'BEGIN')
  assert.deepEqual(mock.queries[1].values, [5_000, 10_000, 30_000])
  assert.equal(mock.queries[2].text, 'SELECT 1')
  assert.equal(mock.queries[3].text, 'COMMIT')
  assert.deepEqual(mock.releases, [undefined])
  assert.equal(mock.client.listenerCount('error'), 0)
})

test('withExecutionDeadlineTransaction fails closed before pool.connect when RequestBudget is expired', async () => {
  const mock = createMockTransactionPool()
  await assert.rejects(
    () => withExecutionDeadlineTransaction(
      mock.pool,
      'read',
      async () => 'unreachable',
      { budget: { deadline: Date.now() - 1 } },
    ),
    (error: unknown) => error instanceof DOMException && error.name === 'TimeoutError',
  )
  assert.equal(mock.connects, 0)
})

test('withExecutionDeadlineTransaction rolls back and keeps healthy connection on work error', async () => {
  const mock = createMockTransactionPool()
  const workError = new Error('constraint_violation')
  await assert.rejects(
    () => withExecutionDeadlineTransaction(mock.pool, 'billingWrite', async () => {
      throw workError
    }),
    (error: unknown) => error === workError,
  )

  assert.equal(mock.queries.at(-1)?.text, 'ROLLBACK')
  assert.deepEqual(mock.releases, [undefined])
  assert.equal(mock.client.listenerCount('error'), 0)
})

test('withExecutionDeadlineTransaction preserves primary error and discards connection when ROLLBACK fails', async () => {
  const primary = new Error('statement_timeout_57014')
  const rollbackFailure = new Error('socket_closed_during_rollback')
  const mock = createMockTransactionPool({
    onQuery(text) {
      if (text === 'ROLLBACK') throw rollbackFailure
    },
  })

  await assert.rejects(
    () => withExecutionDeadlineTransaction(mock.pool, 'billingAdmission', async () => {
      throw primary
    }),
    (error: unknown) => error === primary,
  )

  assert.deepEqual(mock.releases, [rollbackFailure])
  assert.equal(mock.client.listenerCount('error'), 0)
})

test('withExecutionDeadlineTransaction skips ROLLBACK and discards connection after socket error event', async () => {
  const socketError = new Error('connection_terminated_unexpectedly')
  const workError = new Error('query_aborted_by_disconnect')
  const mock = createMockTransactionPool()

  await assert.rejects(
    () => withExecutionDeadlineTransaction(mock.pool, 'billingAdmission', async () => {
      mock.client.emit('error', socketError)
      throw workError
    }),
    (error: unknown) => error === workError,
  )

  assert.equal(mock.queries.some(q => q.text === 'ROLLBACK'), false)
  assert.deepEqual(mock.releases, [socketError])
  assert.equal(mock.client.listenerCount('error'), 0)
})

test('every ExecutionDeadlineProfile resolves without error', () => {
  const profiles = Object.keys(DB_EXECUTION_DEADLINES) as ExecutionDeadlineProfile[]
  assert.ok(profiles.length >= 7)
  for (const profile of profiles) {
    const resolved = resolveExecutionDeadline(profile)
    assert.deepEqual(resolved, DB_EXECUTION_DEADLINES[profile])
  }
})
