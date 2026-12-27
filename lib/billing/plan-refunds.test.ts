import assert from 'node:assert/strict'
import test from 'node:test'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { drainPlanRefundReceipts } from './plan-refunds'

interface ReceiptRow {
  id: string
  paymentIntentId: string
  sourceEventId: string
  createdAt: number
  reconciledAt: Date | null
}

const pgDialect = new PgDialect()

function createDrainHarness(initialRows: ReceiptRow[], failingPaymentIntents: Set<string>) {
  const rows = initialRows.map(row => ({ ...row }))
  const executed: Array<{ sql: string; params: unknown[] }> = []
  const attemptedReceiptIds: string[] = []
  let activeReceiptPaymentIntent: string | null = null

  const db = {
    async execute<T>(query: SQL): Promise<{ rows: T[] }> {
      const compiled = pgDialect.sqlToQuery(query)
      executed.push({ sql: compiled.sql, params: compiled.params })

      if (compiled.sql.includes('from billing_refund_receipts r') && compiled.sql.includes('limit 100')) {
        const prioritizedEventId = compiled.sql.includes('case when r."sourceEventId"=$1 then 0 else 1 end')
          ? String(compiled.params[0])
          : undefined
        const pending = rows
          .filter(row => row.reconciledAt === null)
          .sort((a, b) => {
            if (prioritizedEventId !== undefined) {
              const aPriority = a.sourceEventId === prioritizedEventId ? 0 : 1
              const bPriority = b.sourceEventId === prioritizedEventId ? 0 : 1
              if (aPriority !== bPriority) return aPriority - bPriority
            }
            if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
            return a.id.localeCompare(b.id)
          })
          .slice(0, 100)
          .map(row => ({
            id: row.id,
            paymentIntentId: row.paymentIntentId,
            sourceEventId: row.sourceEventId,
          }))
        return { rows: pending as unknown as T[] }
      }

      if (compiled.sql.includes('select exists(') && compiled.sql.includes('r."sourceEventId"=$1')) {
        const eventId = String(compiled.params[0])
        const pending = rows.some(row => row.sourceEventId === eventId && row.reconciledAt === null)
        return { rows: [{ pending }] as unknown as T[] }
      }

      throw new Error(`Unexpected execute SQL in test harness: ${compiled.sql}`)
    },

    async transaction<T>(callback: (tx: unknown) => Promise<T>): Promise<T> {
      const tx = {
        select() {
          return {
            from() {
              return {
                async where(condition: SQL) {
                  const compiled = pgDialect.sqlToQuery(condition)
                  const paymentIntentId = compiled.params.find(
                    param => typeof param === 'string' && param.startsWith('pi_'),
                  )
                  activeReceiptPaymentIntent = typeof paymentIntentId === 'string' ? paymentIntentId : null
                  if (activeReceiptPaymentIntent && failingPaymentIntents.has(activeReceiptPaymentIntent)) {
                    throw new Error(`synthetic_refund_outage:${activeReceiptPaymentIntent}`)
                  }
                  return []
                },
              }
            },
          }
        },
        async execute(query: SQL) {
          const compiled = pgDialect.sqlToQuery(query)
          if (compiled.sql.includes('update billing_refund_receipts set "reconciledAt"=now() where id=$1')) {
            const receiptId = String(compiled.params[0])
            attemptedReceiptIds.push(receiptId)
            const target = rows.find(row => row.id === receiptId)
            if (target) target.reconciledAt = new Date()
            return { rows: [] }
          }
          throw new Error(`Unexpected tx.execute SQL in test harness: ${compiled.sql}`)
        },
      }
      return callback(tx)
    },
  }

  return {
    db: db as unknown as NonNullable<Parameters<typeof drainPlanRefundReceipts>[1]>['db'],
    rows,
    executed,
    attemptedReceiptIds,
  }
}

function seedForeignBacklog(count: number): { rows: ReceiptRow[]; failing: Set<string> } {
  const rows: ReceiptRow[] = []
  const failing = new Set<string>()
  for (let i = 1; i <= count; i++) {
    const suffix = String(i).padStart(3, '0')
    const paymentIntentId = `pi_foreign_${suffix}`
    failing.add(paymentIntentId)
    rows.push({
      id: `re_foreign_${suffix}`,
      paymentIntentId,
      sourceEventId: `evt_foreign_${suffix}`,
      createdAt: i,
      reconciledAt: null,
    })
  }
  return { rows, failing }
}

test('drainPlanRefundReceipts prioritizes caller event across 100 failing foreign receipts while keeping batch bounded to 100', async () => {
  const { rows, failing } = seedForeignBacklog(100)
  rows.push({
    id: 're_own_001',
    paymentIntentId: 'pi_own_001',
    sourceEventId: 'evt_own_001',
    createdAt: 101,
    reconciledAt: null,
  })
  const harness = createDrainHarness(rows, failing)
  const errors: unknown[][] = []
  const warnings: unknown[][] = []
  const originalError = console.error
  const originalWarn = console.warn
  console.error = (...args: unknown[]) => { errors.push(args) }
  console.warn = (...args: unknown[]) => { warnings.push(args) }
  try {
    await drainPlanRefundReceipts('evt_own_001', { db: harness.db })
  } finally {
    console.error = originalError
    console.warn = originalWarn
  }

  assert.equal(harness.executed.length, 2)
  assert.match(
    harness.executed[0].sql,
    /order by case when r\."sourceEventId"=\$1 then 0 else 1 end,r\."createdAt",r\.id limit 100$/,
  )
  assert.deepEqual(harness.executed[0].params, ['evt_own_001'])
  assert.deepEqual(harness.attemptedReceiptIds, ['re_own_001'])
  assert.equal(errors.length, 99, 'one own receipt + 99 failing foreign receipts fit in the bounded batch of 100')
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0][0], '[billing] refund delivery backlog')

  const ownRow = harness.rows.find(row => row.id === 're_own_001')
  assert.ok(ownRow?.reconciledAt, 'caller refund receipt is reconciled')
  const foreignPending = harness.rows.filter(row => row.id.startsWith('re_foreign_') && row.reconciledAt === null)
  assert.equal(foreignPending.length, 100, 'failing foreign receipts remain queued for their own retry')
})

test('drainPlanRefundReceipts propagates caller failure amidst foreign backlog and recovers on retry', async () => {
  const { rows, failing } = seedForeignBacklog(100)
  failing.add('pi_own_fail')
  rows.push({
    id: 're_own_fail',
    paymentIntentId: 'pi_own_fail',
    sourceEventId: 'evt_own_fail',
    createdAt: 101,
    reconciledAt: null,
  })
  const harness = createDrainHarness(rows, failing)
  const originalError = console.error
  const originalWarn = console.warn
  console.error = () => {}
  console.warn = () => {}
  try {
    await assert.rejects(
      drainPlanRefundReceipts('evt_own_fail', { db: harness.db }),
      /synthetic_refund_outage:pi_own_fail/,
    )
    assert.equal(harness.rows.find(row => row.id === 're_own_fail')?.reconciledAt, null)

    failing.delete('pi_own_fail')
    await drainPlanRefundReceipts('evt_own_fail', { db: harness.db })
    assert.ok(harness.rows.find(row => row.id === 're_own_fail')?.reconciledAt)
    assert.equal(harness.rows.filter(row => row.id.startsWith('re_foreign_') && row.reconciledAt === null).length, 100)
  } finally {
    console.error = originalError
    console.warn = originalWarn
  }
})

test('drainPlanRefundReceipts still throws billing_refund_delivery_backlog when caller itself has > 100 pending receipts', async () => {
  const rows: ReceiptRow[] = Array.from({ length: 101 }, (_, index) => ({
    id: `re_burst_${String(index + 1).padStart(3, '0')}`,
    paymentIntentId: `pi_burst_${String(index + 1).padStart(3, '0')}`,
    sourceEventId: 'evt_burst',
    createdAt: index + 1,
    reconciledAt: null,
  }))
  const harness = createDrainHarness(rows, new Set())
  await assert.rejects(
    drainPlanRefundReceipts('evt_burst', { db: harness.db }),
    /billing_refund_delivery_backlog/,
  )
  assert.equal(harness.rows.filter(row => row.reconciledAt !== null).length, 100)

  await drainPlanRefundReceipts('evt_burst', { db: harness.db })
  assert.equal(harness.rows.filter(row => row.reconciledAt === null).length, 0)
})

test('drainPlanRefundReceipts caller-less sweep preserves chronological order, failure propagation, and backlog recovery', async () => {
  const { rows, failing } = seedForeignBacklog(101)
  const harness = createDrainHarness(rows, failing)

  await assert.rejects(
    drainPlanRefundReceipts(undefined, { db: harness.db }),
    /synthetic_refund_outage:pi_foreign_001/,
  )
  assert.match(harness.executed[0].sql, /order by r\."createdAt",r\.id limit 100$/)
  assert.deepEqual(harness.executed[0].params, [])

  failing.clear()
  await assert.rejects(
    drainPlanRefundReceipts(undefined, { db: harness.db }),
    /billing_refund_delivery_backlog/,
  )
  assert.equal(harness.rows.filter(row => row.reconciledAt !== null).length, 100)

  await drainPlanRefundReceipts(undefined, { db: harness.db })
  assert.equal(harness.rows.filter(row => row.reconciledAt === null).length, 0)
})
