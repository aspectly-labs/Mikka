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

test('paid reserve acquires only canonical per-workspace locks and skips hosted-free-budget and 24h unpaid scan', async () => {
  const billingWs = 'bbbbbbbb-0000-4000-8000-000000000002'
  const sourceWs = 'aaaaaaaa-0000-4000-8000-000000000001'
  const { pool, queries } = createMockPool((sql) => {
    if (sql.includes('WITH usage AS MATERIALIZED')) {
      return { rows: [{ verified: true, free: 0, plan: 500_000, purchased: 0 }] }
    }
    if (sql.includes('AS held, count(*)')) {
      return { rows: [{ held: 0, calls: 0 }] }
    }
    if (sql.includes("to_regclass('workspace_billing')")) {
      return { rows: [{ available: false }] }
    }
    return { rows: [] }
  })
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
  const { pool, queries } = createMockPool((sql) => {
    if (sql.includes('WITH usage AS MATERIALIZED')) {
      return { rows: [{ verified: true, free: 500_000, plan: 0, purchased: 0 }] }
    }
    if (sql.includes('AS held, count(*)')) {
      return { rows: [{ held: 0, calls: 0 }] }
    }
    if (sql.includes("to_regclass('workspace_billing')")) {
      return { rows: [{ available: false }] }
    }
    if (sql.includes('unpaidMicroUsd')) {
      return { rows: [{ n: '999999999' }] }
    }
    return { rows: [] }
  })
  const store = new HostedUsageStore(pool)
  await assert.rejects(
    store.reserve(ws, 'fixture/model', 'call-free-1', { MIKKA_FREE_MODEL_DAILY_CENTS: '10' }),
    { code: 'platform_paused' },
  )
  assert.deepEqual(lockSequence(queries), [`hosted:${ws}`, 'hosted-free-budget'])
})

test('paid settle acquires workspace lock before FOR UPDATE and skips hosted-free-budget and 24h unpaid scan', async () => {
  const ws = 'dddddddd-0000-4000-8000-000000000004'
  const createdAt = new Date('2026-12-06T00:00:00Z')
  const { pool, queries } = createMockPool((sql) => {
    if (sql.includes('SELECT "workspaceId", state FROM hosted_usage')) {
      return { rows: [{ workspaceId: ws, state: 'pending' }] }
    }
    if (sql.includes('SELECT * FROM hosted_usage WHERE id=$1 FOR UPDATE')) {
      return {
        rows: [{
          id: 'call-settle-paid',
          workspaceId: ws,
          state: 'pending',
          createdAt,
          generationId: null,
          reservedFree: 0,
          reservedPurchased: 0,
          reservedUnpaid: 0,
        }],
      }
    }
    if (sql.includes('WITH usage AS MATERIALIZED')) {
      return { rows: [{ verified: true, free: 0, plan: 100_000, purchased: 200_000 }] }
    }
    if (sql.includes("g.bucket='plan'")) {
      return { rows: [{ id: 'grant-plan-1', remaining: 100_000 }] }
    }
    if (sql.includes("g.bucket='purchased'")) {
      return { rows: [{ id: 'grant-purch-1', remaining: 200_000 }] }
    }
    if (sql.includes("to_regclass('workspace_billing')")) {
      return { rows: [{ available: false }] }
    }
    return { rows: [] }
  })
  const store = new HostedUsageStore(pool)
  await store.settle('call-settle-paid', 150_000, 10, 5)
  assert.deepEqual(lockSequence(queries), [`hosted:${ws}`])
  const lockIndex = queries.findIndex(q => q.sql.includes('pg_advisory_xact_lock'))
  const forUpdateIndex = queries.findIndex(q => q.sql.includes('FOR UPDATE'))
  assert.ok(lockIndex >= 0 && forUpdateIndex > lockIndex, 'workspace lock must precede FOR UPDATE')
  assert.equal(hasDailyUnpaidScan(queries), false)
  assert.equal(queries.some(q => q.sql.includes('UPDATE hosted_allowances')), false)
})

test('overrun settle acquires workspace lock, then FOR UPDATE, then hosted-free-budget', async () => {
  const ws = 'eeeeeeee-0000-4000-8000-000000000005'
  const createdAt = new Date('2026-12-06T00:00:00Z')
  const { pool, queries } = createMockPool((sql) => {
    if (sql.includes('SELECT "workspaceId", state FROM hosted_usage')) {
      return { rows: [{ workspaceId: ws, state: 'pending' }] }
    }
    if (sql.includes('SELECT * FROM hosted_usage WHERE id=$1 FOR UPDATE')) {
      return {
        rows: [{
          id: 'call-settle-overrun',
          workspaceId: ws,
          state: 'pending',
          createdAt,
          generationId: null,
          reservedFree: 0,
          reservedPurchased: 0,
          reservedUnpaid: 0,
        }],
      }
    }
    if (sql.includes('WITH usage AS MATERIALIZED')) {
      return { rows: [{ verified: true, free: 0, plan: 0, purchased: 10_000 }] }
    }
    if (sql.includes('unpaidMicroUsd')) {
      return { rows: [{ n: '0' }] }
    }
    if (sql.includes("g.bucket='purchased'")) {
      return { rows: [{ id: 'grant-purch-1', remaining: 10_000 }] }
    }
    if (sql.includes("to_regclass('workspace_billing')")) {
      return { rows: [{ available: false }] }
    }
    return { rows: [] }
  })
  const store = new HostedUsageStore(pool)
  await store.settle('call-settle-overrun', 25_000, 10, 5)
  assert.deepEqual(lockSequence(queries), [`hosted:${ws}`, 'hosted-free-budget'])
  const wsLockIndex = queries.findIndex(q => q.params[0] === `hosted:${ws}`)
  const forUpdateIndex = queries.findIndex(q => q.sql.includes('FOR UPDATE'))
  const freeLockIndex = queries.findIndex(q => q.sql.includes('hosted-free-budget'))
  assert.ok(wsLockIndex >= 0 && wsLockIndex < forUpdateIndex && forUpdateIndex < freeLockIndex)
})

test('unknown receipt settle and settleMeasuredMachine skip hosted-free-budget', async () => {
  const ws = 'ffffffff-0000-4000-8000-000000000006'
  const createdAt = new Date('2026-12-06T00:00:00Z')
  const { pool, queries } = createMockPool((sql) => {
    if (sql.includes('SELECT "workspaceId", state FROM hosted_usage')) {
      return { rows: [{ workspaceId: ws, state: 'unknown' }] }
    }
    if (sql.includes('UPDATE hosted_usage SET "machineCompute"')) {
      return { rows: [{ id: 'machine-1' }], rowCount: 1 }
    }
    if (sql.includes('SELECT * FROM hosted_usage WHERE id=$1 FOR UPDATE')) {
      return {
        rows: [{
          id: 'machine-1',
          workspaceId: ws,
          state: 'unknown',
          createdAt,
          generationId: 'cf-cgroup:machine-1',
          reservedFree: 0,
          reservedPurchased: 0,
          reservedUnpaid: 0,
        }],
      }
    }
    if (sql.includes('WITH usage AS MATERIALIZED')) {
      return { rows: [{ verified: true, free: 0, plan: 0, purchased: 100_000 }] }
    }
    if (sql.includes("g.bucket='purchased'")) {
      return { rows: [{ id: 'grant-purch-1', remaining: 100_000 }] }
    }
    if (sql.includes("to_regclass('workspace_billing')")) {
      return { rows: [{ available: false }] }
    }
    return { rows: [] }
  })
  const store = new HostedUsageStore(pool)
  await store.settle('machine-1', null, 5, 2)
  await store.settleMeasuredMachine('machine-1', 15_000, { activeVcpuMs: 10 })
  assert.equal(lockSequence(queries).includes('hosted-free-budget'), false)
  assert.equal(hasDailyUnpaidScan(queries), false)
})

test('policy-denied overage debt acquires hosted-free-budget after workspace lock and FOR UPDATE', async () => {
  const ws = 'abababab-0000-4000-8000-000000000007'
  const createdAt = new Date('2026-12-06T00:00:00Z')
  const { pool, queries } = createMockPool((sql) => {
    if (sql.includes('SELECT "workspaceId", state FROM hosted_usage')) {
      return { rows: [{ workspaceId: ws, state: 'pending' }] }
    }
    if (sql.includes('SELECT * FROM hosted_usage WHERE id=$1 FOR UPDATE')) {
      return {
        rows: [{
          id: 'call-overage-denied',
          workspaceId: ws,
          state: 'pending',
          createdAt,
          generationId: null,
          reservedFree: 0,
          reservedPurchased: 0,
          reservedUnpaid: 0,
        }],
      }
    }
    if (sql.includes('WITH usage AS MATERIALIZED')) {
      return { rows: [{ verified: true, free: 0, plan: 100_000, purchased: 100_000 }] }
    }
    if (sql.includes("g.bucket='plan'")) {
      return { rows: [{ id: 'grant-plan-1', remaining: 100_000 }] }
    }
    if (sql.includes("to_regclass('workspace_billing')")) {
      return { rows: [{ available: true }] }
    }
    if (sql.includes('FROM workspace_billing')) {
      return {
        rows: [{
          billingModel: 'resource_v1',
          billingExpiresAt: new Date(Date.now() + 86_400_000),
          overageEnabled: false,
          overageMonthlyCapPoints: null,
        }],
      }
    }
    return { rows: [] }
  })
  const store = new HostedUsageStore(pool)
  await store.settle('call-overage-denied', 150_000, 10, 5)
  assert.deepEqual(lockSequence(queries), [`hosted:${ws}`, 'hosted-free-budget'])
  const wsLockIndex = queries.findIndex(q => q.params[0] === `hosted:${ws}`)
  const forUpdateIndex = queries.findIndex(q => q.sql.includes('FOR UPDATE'))
  const freeLockIndex = queries.findIndex(q => q.sql.includes('hosted-free-budget'))
  assert.ok(wsLockIndex >= 0 && wsLockIndex < forUpdateIndex && forUpdateIndex < freeLockIndex)
})

test('budget-service locks per-workspace hosted key instead of global hosted-free-budget', () => {
  const source = readFileSync('lib/billing/budget-service.ts', 'utf8')
  assert.equal(source.includes('hosted-free-budget'), false)
  assert.match(source, /pg_advisory_xact_lock\(hashtextextended\(\$\{`hosted:\$\{workspaceId\}`\},0\)\)/)
})
