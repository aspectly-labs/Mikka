import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import type { Pool, PoolClient } from 'pg'
import { hostedBillingScope } from './context'
import { HostedUsageStore } from './store'

type RecordedQuery = { sql: string; params: unknown[] }

function createMockPool(responder: (sql: string, params: unknown[]) => { rows: unknown[]; rowCount?: number }) {
  const queries: RecordedQuery[] = []
  const client = {
    on() {},
    off() {},
    release() {},
    async query(sql: string, params: unknown[] = []) {
      queries.push({ sql, params })
      const result = responder(sql, params)
      return { rows: result.rows, rowCount: result.rowCount ?? result.rows.length }
    },
  }
  const pool = {
    async connect() {
      return client as unknown as PoolClient
    },
    query: client.query,
  }
  return { pool: pool as unknown as Pool, queries }
}

function lockSequence(queries: RecordedQuery[]) {
  return queries
    .filter(q => q.sql.includes('pg_advisory_xact_lock'))
    .map(q => (q.sql.includes('hosted-free-budget') ? 'hosted-free-budget' : String(q.params[0])))
}

function hasDailyUnpaidScan(queries: RecordedQuery[]) {
  return queries.some(q => q.sql.includes('unpaidMicroUsd') && q.sql.includes("interval '24 hours'"))
}

function createReservePool(balance: { verified: boolean; free: number; plan: number; purchased: number }, dailyUnpaid = '0') {
  return createMockPool((sql) => {
    if (sql.includes('WITH usage AS MATERIALIZED')) return { rows: [balance] }
    if (sql.includes('AS held, count(*)')) return { rows: [{ held: 0, calls: 0 }] }
    if (sql.includes("to_regclass('workspace_billing')")) return { rows: [{ available: false }] }
    if (sql.includes('unpaidMicroUsd')) return { rows: [{ n: dailyUnpaid }] }
    return { rows: [] }
  })
}

function createSettlePool(options: {
  id: string
  workspaceId: string
  state?: string
  generationId?: string | null
  balance: { verified: boolean; free: number; plan: number; purchased: number }
  billing?: { overageEnabled: boolean; overageMonthlyCapPoints: number | null }
}) {
  const createdAt = new Date('2026-12-06T00:00:00Z')
  const state = options.state ?? 'pending'
  return createMockPool((sql) => {
    if (sql.includes('SELECT "workspaceId", state FROM hosted_usage')) {
      return { rows: [{ workspaceId: options.workspaceId, state }] }
    }
    if (sql.includes('UPDATE hosted_usage SET "machineCompute"')) {
      return { rows: [{ id: options.id }], rowCount: 1 }
    }
    if (sql.includes('SELECT * FROM hosted_usage WHERE id=$1 FOR UPDATE')) {
      return {
        rows: [{
          id: options.id,
          workspaceId: options.workspaceId,
          state,
          createdAt,
          generationId: options.generationId ?? null,
          reservedFree: 0,
          reservedPurchased: 0,
          reservedUnpaid: 0,
        }],
      }
    }
    if (sql.includes('WITH usage AS MATERIALIZED')) return { rows: [options.balance] }
    if (sql.includes("g.bucket='plan'")) return { rows: [{ id: 'grant-plan-1', remaining: options.balance.plan }] }
    if (sql.includes("g.bucket='purchased'")) return { rows: [{ id: 'grant-purch-1', remaining: options.balance.purchased }] }
    if (sql.includes('unpaidMicroUsd')) return { rows: [{ n: '0' }] }
    if (sql.includes("to_regclass('workspace_billing')")) return { rows: [{ available: Boolean(options.billing) }] }
    if (sql.includes('FROM workspace_billing') && options.billing) {
      return {
        rows: [{
          billingModel: 'resource_v1',
          billingExpiresAt: new Date(Date.now() + 86_400_000),
          ...options.billing,
        }],
      }
    }
    return { rows: [] }
  })
}

function assertLockOrder(queries: RecordedQuery[], workspaceId: string, expectFreeBudget: boolean) {
  const wsLockIndex = queries.findIndex(q => q.params[0] === `hosted:${workspaceId}`)
  const forUpdateIndex = queries.findIndex(q => q.sql.includes('FOR UPDATE'))
  assert.ok(wsLockIndex >= 0 && wsLockIndex < forUpdateIndex, 'workspace lock must precede FOR UPDATE')
  if (expectFreeBudget) {
    const freeLockIndex = queries.findIndex(q => q.sql.includes('hosted-free-budget'))
    assert.ok(forUpdateIndex < freeLockIndex, 'FOR UPDATE must precede hosted-free-budget')
  }
}

test('paid reserve acquires only canonical per-workspace locks and skips hosted-free-budget and 24h unpaid scan', async () => {
  const billingWs = 'bbbbbbbb-0000-4000-8000-000000000002'
  const sourceWs = 'aaaaaaaa-0000-4000-8000-000000000001'
  const { pool, queries } = createReservePool({ verified: true, free: 0, plan: 500_000, purchased: 0 })
  const store = new HostedUsageStore(pool)
  await hostedBillingScope.run(
    { workspaceId: sourceWs, billingAccountWorkspaceId: billingWs, attributionComplete: true },
    () => store.reserve(billingWs, 'fixture/model', 'call-paid-1'),
  )
  assert.deepEqual(lockSequence(queries), [`hosted:${sourceWs}`, `hosted:${billingWs}`])
  assert.equal(hasDailyUnpaidScan(queries), false)
})

test('free-only reserve acquires workspace lock before hosted-free-budget and enforces daily cap', async () => {
  const ws = 'cccccccc-0000-4000-8000-000000000003'
  const { pool, queries } = createReservePool({ verified: true, free: 500_000, plan: 0, purchased: 0 }, '999999999')
  const store = new HostedUsageStore(pool)
  await assert.rejects(
    store.reserve(ws, 'fixture/model', 'call-free-1', { MIKKA_FREE_MODEL_DAILY_CENTS: '10' }),
    { code: 'platform_paused' },
  )
  assert.deepEqual(lockSequence(queries), [`hosted:${ws}`, 'hosted-free-budget'])
})

test('paid settle acquires workspace lock before FOR UPDATE and skips hosted-free-budget and 24h unpaid scan', async () => {
  const ws = 'dddddddd-0000-4000-8000-000000000004'
  const { pool, queries } = createSettlePool({
    id: 'call-settle-paid',
    workspaceId: ws,
    balance: { verified: true, free: 0, plan: 100_000, purchased: 200_000 },
  })
  const store = new HostedUsageStore(pool)
  await store.settle('call-settle-paid', 150_000, 10, 5)
  assert.deepEqual(lockSequence(queries), [`hosted:${ws}`])
  assertLockOrder(queries, ws, false)
  assert.equal(hasDailyUnpaidScan(queries), false)
  assert.equal(queries.some(q => q.sql.includes('UPDATE hosted_allowances')), false)
})

test('overrun settle acquires workspace lock, then FOR UPDATE, then hosted-free-budget', async () => {
  const ws = 'eeeeeeee-0000-4000-8000-000000000005'
  const { pool, queries } = createSettlePool({
    id: 'call-settle-overrun',
    workspaceId: ws,
    balance: { verified: true, free: 0, plan: 0, purchased: 10_000 },
  })
  const store = new HostedUsageStore(pool)
  await store.settle('call-settle-overrun', 25_000, 10, 5)
  assert.deepEqual(lockSequence(queries), [`hosted:${ws}`, 'hosted-free-budget'])
  assertLockOrder(queries, ws, true)
  const settleUpdate = queries.find(q => q.sql.includes("UPDATE hosted_usage SET state='settled'"))
  assert.equal(settleUpdate?.params[3], 25_000, 'authorized overrun stays in purchasedMicroUsd')
  assert.equal(settleUpdate?.params[7], 15_000, 'authorized overrun contributes to unpaidMicroUsd')
  assert.equal(settleUpdate?.params[13], 0, 'authorized overrun is workspace charge, not platformMicroUsd')
})

test('unknown receipt settle and settleMeasuredMachine skip hosted-free-budget', async () => {
  const ws = 'ffffffff-0000-4000-8000-000000000006'
  const { pool, queries } = createSettlePool({
    id: 'machine-1',
    workspaceId: ws,
    state: 'unknown',
    generationId: 'cf-cgroup:machine-1',
    balance: { verified: true, free: 0, plan: 0, purchased: 100_000 },
  })
  const store = new HostedUsageStore(pool)
  await store.settle('machine-1', null, 5, 2)
  await store.settleMeasuredMachine('machine-1', 15_000, { activeVcpuMs: 10 })
  assert.equal(lockSequence(queries).includes('hosted-free-budget'), false)
  assert.equal(hasDailyUnpaidScan(queries), false)
})

test('policy-denied overage debt acquires hosted-free-budget after workspace lock and FOR UPDATE', async () => {
  const ws = 'abababab-0000-4000-8000-000000000007'
  const { pool, queries } = createSettlePool({
    id: 'call-overage-denied',
    workspaceId: ws,
    balance: { verified: true, free: 0, plan: 100_000, purchased: 100_000 },
    billing: { overageEnabled: false, overageMonthlyCapPoints: null },
  })
  const store = new HostedUsageStore(pool)
  await store.settle('call-overage-denied', 150_000, 10, 5)
  assert.deepEqual(lockSequence(queries), [`hosted:${ws}`, 'hosted-free-budget'])
  assertLockOrder(queries, ws, true)
  const settleUpdate = queries.find(q => q.sql.includes("UPDATE hosted_usage SET state='settled'"))
  assert.equal(settleUpdate?.params[8], 100_000, 'plan consumes active plan allowance')
  assert.equal(settleUpdate?.params[3], 0, 'policy-denied overage never touches purchasedMicroUsd')
  assert.equal(settleUpdate?.params[7], 50_000, 'policy-denied overage counts toward unpaidMicroUsd cap')
  assert.equal(settleUpdate?.params[13], 50_000, 'policy-denied overage is recorded in platformMicroUsd')
})

test('budget-service locks per-workspace hosted key instead of global hosted-free-budget', () => {
  const source = readFileSync('lib/billing/budget-service.ts', 'utf8')
  assert.equal(source.includes('hosted-free-budget'), false)
  assert.match(source, /pg_advisory_xact_lock\(hashtextextended\(\$\{`hosted:\$\{workspaceId\}`\},0\)\)/)
})

test('HostedUsageStore applies classified transaction-local execution deadlines to both reserve and settle', async () => {
  const ws = 'cdcdcdcd-0000-4000-8000-000000000008'
  const reserveMock = createReservePool({ verified: true, free: 0, plan: 500_000, purchased: 0 })
  await new HostedUsageStore(reserveMock.pool).reserve(ws, 'fixture/model', 'call-deadline-reserve')
  assert.equal(reserveMock.queries[0]?.sql, 'BEGIN')
  assert.match(reserveMock.queries[1]?.sql ?? '', /pg_catalog\.pg_settings/)
  assert.deepEqual(reserveMock.queries[1]?.params, [5_000, 10_000, 30_000])

  const settleMock = createSettlePool({
    id: 'call-deadline-settle',
    workspaceId: ws,
    balance: { verified: true, free: 0, plan: 500_000, purchased: 0 },
  })
  await new HostedUsageStore(settleMock.pool).settle('call-deadline-settle', 10_000, 10, 5)
  assert.equal(settleMock.queries[0]?.sql, 'BEGIN')
  assert.match(settleMock.queries[1]?.sql ?? '', /pg_catalog\.pg_settings/)
  assert.deepEqual(settleMock.queries[1]?.params, [10_000, 15_000, 30_000])
})
