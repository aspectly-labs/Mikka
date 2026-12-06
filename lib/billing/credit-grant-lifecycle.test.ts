import assert from 'node:assert/strict'
import test from 'node:test'
import {
  allocateCreditGrants,
  evaluateCreditGrantStatus,
  refundCreditGrantAllocations,
  summarizeCreditGrantBalances,
  type CreditGrantRecord,
} from './credit-grant-lifecycle.ts'

const now = new Date('2026-12-06T12:00:00Z')
const dayMs = 86_400_000
const daysFromNow = (days: number) => new Date(now.getTime() + days * dayMs)

test('allocateCreditGrants follows priority and FIFO expiry and never consumes expired, voided, or scheduled grants', () => {
  const grants: CreditGrantRecord[] = [
    { id: 'expired-plan', bucket: 'plan', amountMicroUsd: 500_000, spentMicroUsd: 0, expiresAt: daysFromNow(-1) },
    { id: 'voided-plan', bucket: 'plan', amountMicroUsd: 500_000, spentMicroUsd: 0, voidedAt: daysFromNow(-1) },
    { id: 'future-plan', bucket: 'plan', amountMicroUsd: 500_000, spentMicroUsd: 0, effectiveAt: daysFromNow(1), expiresAt: daysFromNow(31) },
    { id: 'promo-1', bucket: 'promotional', amountMicroUsd: 100_000, spentMicroUsd: 40_000 },
    { id: 'plan-active', bucket: 'plan', amountMicroUsd: 200_000, spentMicroUsd: 50_000, effectiveAt: daysFromNow(-5), expiresAt: daysFromNow(25) },
    { id: 'purch-later', bucket: 'purchased', amountMicroUsd: 300_000, spentMicroUsd: 0, expiresAt: daysFromNow(300) },
    { id: 'purch-sooner', bucket: 'purchased', amountMicroUsd: 200_000, spentMicroUsd: 0, expiresAt: daysFromNow(10) },
    { id: 'purch-never', bucket: 'purchased', amountMicroUsd: 400_000, spentMicroUsd: 0, expiresAt: null },
  ]

  assert.equal(evaluateCreditGrantStatus(grants[0], now).status, 'expired')
  assert.equal(evaluateCreditGrantStatus(grants[1], now).status, 'voided')
  assert.equal(evaluateCreditGrantStatus(grants[2], now).status, 'scheduled')

  // Allocate 500k: 60k promo -> 150k plan -> 200k purch-sooner -> 90k purch-later (exact conservation).
  const result = allocateCreditGrants(grants, 500_000, now)
  assert.equal(result.allocatedMicroUsd, 500_000)
  assert.equal(result.unallocatedMicroUsd, 0)
  assert.deepEqual(result.allocations, [
    { grantId: 'promo-1', bucket: 'promotional', amountMicroUsd: 60_000 },
    { grantId: 'plan-active', bucket: 'plan', amountMicroUsd: 150_000 },
    { grantId: 'purch-sooner', bucket: 'purchased', amountMicroUsd: 200_000 },
    { grantId: 'purch-later', bucket: 'purchased', amountMicroUsd: 90_000 },
  ])

  // Bucket restriction: plan-only (e.g. overage OFF) stops at 150k without touching purchased or promo.
  const planOnly = allocateCreditGrants(grants, 500_000, now, { allowedBuckets: ['plan'] })
  assert.equal(planOnly.allocatedMicroUsd, 150_000)
  assert.equal(planOnly.unallocatedMicroUsd, 350_000)
  assert.deepEqual(planOnly.allocations, [{ grantId: 'plan-active', bucket: 'plan', amountMicroUsd: 150_000 }])
})

test('refundCreditGrantAllocations reverses LIFO so non-expiring and later-expiring grants recover first', () => {
  const grants: CreditGrantRecord[] = [
    { id: 'ffffffff-sooner', bucket: 'purchased', amountMicroUsd: 100_000, spentMicroUsd: 100_000, expiresAt: daysFromNow(10) },
    { id: '00000000-never', bucket: 'purchased', amountMicroUsd: 200_000, spentMicroUsd: 92_000, expiresAt: null },
  ]
  const allocations = [
    { grantId: 'ffffffff-sooner', bucket: 'purchased' as const, amountMicroUsd: 100_000 },
    { grantId: '00000000-never', bucket: 'purchased' as const, amountMicroUsd: 92_000 },
  ]

  // Refund 153,600: recovers full 92,000 from non-expiring first, then 61,600 from expiring grant.
  const reversed = refundCreditGrantAllocations(grants, allocations, 153_600)
  assert.equal(reversed.refundedMicroUsd, 153_600)
  assert.deepEqual(reversed.remainingAllocations, [
    { grantId: 'ffffffff-sooner', bucket: 'purchased', amountMicroUsd: 38_400 },
  ])
  assert.equal(reversed.refundedMicroUsd + 38_400, 192_000)
})

test('summarizeCreditGrantBalances separates lifecycle states and claws back linked refund deficits', () => {
  const grants: CreditGrantRecord[] = [
    { id: 'g1', bucket: 'purchased', amountMicroUsd: 1_000_000, spentMicroUsd: 1_000_000, refundAdjustmentMicroUsd: -1_000_000, expiresAt: daysFromNow(100) },
    { id: 'g2', bucket: 'purchased', amountMicroUsd: 1_500_000, spentMicroUsd: 0, expiresAt: daysFromNow(200) },
    { id: 'g3', bucket: 'plan', amountMicroUsd: 400_000, spentMicroUsd: 100_000, expiresAt: daysFromNow(20) },
    { id: 'g4', bucket: 'purchased', amountMicroUsd: 250_000, spentMicroUsd: 0, expiresAt: daysFromNow(-2) },
    { id: 'g5', bucket: 'plan', amountMicroUsd: 300_000, spentMicroUsd: 0, voidedAt: daysFromNow(-1) },
    { id: 'g6', bucket: 'plan', amountMicroUsd: 600_000, spentMicroUsd: 0, effectiveAt: daysFromNow(5), expiresAt: daysFromNow(35) },
  ]

  const summary = summarizeCreditGrantBalances(grants, now)
  assert.deepEqual(summary, {
    promotionalMicroUsd: 0,
    planMicroUsd: 300_000,
    purchasedMicroUsd: 500_000,
    totalSpendableMicroUsd: 800_000,
    expiredMicroUsd: 250_000,
    voidedMicroUsd: 300_000,
    scheduledMicroUsd: 600_000,
    deficitClawbackMicroUsd: 1_000_000,
  })

  assert.throws(() => allocateCreditGrants(grants, -1, now), /invalid_allocation_amount/)
  assert.throws(() => refundCreditGrantAllocations(grants, [], -5), /invalid_refund_amount/)
})
