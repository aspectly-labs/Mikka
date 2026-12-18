import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BUDGET_USAGE_CATEGORIES,
  evaluateWorkspaceBudgetGuard,
  splitSettlementFunding,
  type BudgetGuardInput,
} from './budget-guard-contract.ts'

const baseInput = (overrides: Partial<BudgetGuardInput> = {}): BudgetGuardInput => ({
  workspaceId: '11111111-1111-4111-8111-111111111111',
  category: 'model',
  estimateMicroUsd: 50_000,
  workspaceLimitMicroUsd: 1_000_000,
  categoryLimitsMicroUsd: { model: 500_000, machine: 300_000, review: 200_000 },
  committedByCategoryMicroUsd: { model: 100_000, machine: 50_000, review: 25_000 },
  planRemainingMicroUsd: 500_000,
  purchasedRemainingMicroUsd: 1_000_000,
  ...overrides,
})

test('evaluateWorkspaceBudgetGuard enforces workspace and per-category caps independently across model, machine, and review', () => {
  assert.deepEqual([...BUDGET_USAGE_CATEGORIES], ['model', 'machine', 'review'])

  const allowed = evaluateWorkspaceBudgetGuard(baseInput())
  assert.deepEqual(allowed, {
    allowed: true,
    remainingWorkspaceMicroUsd: 775_000,
    remainingCategoryMicroUsd: 350_000,
    remainingOverageMicroUsd: null,
    warningTriggered: false,
    warningScopes: [],
  })

  // Machine category exhausted while model & workspace still have headroom.
  const machineBlocked = evaluateWorkspaceBudgetGuard(baseInput({
    category: 'machine',
    estimateMicroUsd: 60_000,
    committedByCategoryMicroUsd: { model: 100_000, machine: 250_000, review: 25_000 },
  }))
  assert.deepEqual(machineBlocked, {
    allowed: false,
    code: 'usage_budget_exhausted',
    reason: 'category_budget_exhausted',
    scope: 'machine',
    shortfallMicroUsd: 10_000,
  })

  // Review category warning triggers at >= 80% threshold while still allowed.
  const reviewWarn = evaluateWorkspaceBudgetGuard(baseInput({
    category: 'review',
    estimateMicroUsd: 40_000,
    committedByCategoryMicroUsd: { model: 100_000, machine: 50_000, review: 130_000 },
  }))
  assert.equal(reviewWarn.allowed, true)
  if (reviewWarn.allowed) {
    assert.equal(reviewWarn.warningTriggered, true)
    assert.deepEqual(reviewWarn.warningScopes, ['review'])
  }

  // Workspace total exhausted across combined categories.
  const workspaceBlocked = evaluateWorkspaceBudgetGuard(baseInput({
    category: 'review',
    estimateMicroUsd: 100_000,
    committedByCategoryMicroUsd: { model: 450_000, machine: 300_000, review: 180_000 },
  }))
  assert.deepEqual(workspaceBlocked, {
    allowed: false,
    code: 'usage_budget_exhausted',
    reason: 'workspace_budget_exhausted',
    scope: 'workspace',
    shortfallMicroUsd: 30_000,
  })
})

test('evaluateWorkspaceBudgetGuard enforces overage policy, balance, and fail-closed estimate validation', () => {
  const invalid = evaluateWorkspaceBudgetGuard(baseInput({ estimateMicroUsd: -1 }))
  assert.equal(invalid.allowed, false)
  if (!invalid.allowed) assert.equal(invalid.code, 'invalid_estimate')

  const unfunded = evaluateWorkspaceBudgetGuard(baseInput({ planRemainingMicroUsd: 0, purchasedRemainingMicroUsd: 0 }))
  assert.equal(unfunded.allowed, false)
  if (!unfunded.allowed) assert.equal(unfunded.code, 'points_exhausted')

  // Overage disabled with protected purchased credits returns usage_budget_exhausted.
  const overageOff = evaluateWorkspaceBudgetGuard(baseInput({
    planRemainingMicroUsd: 0,
    purchasedRemainingMicroUsd: 5_000_000,
    overagePolicy: { enabled: false, monthlyCapMicroUsd: null, committedOverageMicroUsd: 0 },
  }))
  assert.deepEqual(overageOff, {
    allowed: false,
    code: 'usage_budget_exhausted',
    reason: 'overage_disabled',
    scope: 'overage',
    shortfallMicroUsd: 50_000,
  })

  // Overage cap exceeded.
  const overageCapped = evaluateWorkspaceBudgetGuard(baseInput({
    planRemainingMicroUsd: 10_000,
    estimateMicroUsd: 60_000,
    overagePolicy: { enabled: true, monthlyCapMicroUsd: 500_000, committedOverageMicroUsd: 470_000 },
  }))
  assert.deepEqual(overageCapped, {
    allowed: false,
    code: 'usage_budget_exhausted',
    reason: 'overage_cap_exhausted',
    scope: 'overage',
    shortfallMicroUsd: 20_000,
  })
})

test('splitSettlementFunding preserves exact #3639/#4048 cost conservation across all overage and debt modes', () => {
  // 1. Overage OFF: protected purchased credits untouched; unauthorized excess is platformMicroUsd.
  const off = splitSettlementFunding({
    costMicroUsd: 120_000,
    freeAvailableMicroUsd: 0,
    planAvailableMicroUsd: 50_000,
    purchasedAvailableMicroUsd: 50_000_000,
    overagePolicy: { enabled: false, monthlyCapMicroUsd: null, committedOverageMicroUsd: 0 },
  })
  assert.equal(off.authorizedChargedMicroUsd, 50_000)
  assert.equal(off.purchasedMicroUsd, 0)
  assert.equal(off.unauthorizedOverageMicroUsd, 70_000)
  assert.equal(off.platformMicroUsd, 70_000)
  assert.equal(off.authorizedChargedMicroUsd + off.platformMicroUsd, off.costMicroUsd)

  // 2. Overage cap exceeded: clamps purchased to remaining cap; excess is platformMicroUsd.
  const capped = splitSettlementFunding({
    costMicroUsd: 900_000,
    freeAvailableMicroUsd: 0,
    planAvailableMicroUsd: 0,
    purchasedAvailableMicroUsd: 50_000_000,
    overagePolicy: { enabled: true, monthlyCapMicroUsd: 5_000_000, committedOverageMicroUsd: 4_600_000 },
  })
  assert.equal(capped.purchasedMicroUsd, 400_000)
  assert.equal(capped.unauthorizedOverageMicroUsd, 500_000)
  assert.equal(capped.platformMicroUsd, 500_000)
  assert.equal(capped.authorizedChargedMicroUsd + capped.platformMicroUsd, capped.costMicroUsd)

  // 3. Authorized overrun debt: stays in purchasedMicroUsd (charged), platformMicroUsd = 0.
  const debt = splitSettlementFunding({
    costMicroUsd: 200_000,
    freeAvailableMicroUsd: 0,
    planAvailableMicroUsd: 50_000,
    purchasedAvailableMicroUsd: 50_000,
  })
  assert.equal(debt.authorizedChargedMicroUsd, 200_000)
  assert.equal(debt.authorizedOverrunDebtMicroUsd, 100_000)
  assert.equal(debt.platformMicroUsd, 0)
  assert.equal(debt.authorizedChargedMicroUsd + debt.platformMicroUsd, debt.costMicroUsd)

  assert.throws(() => splitSettlementFunding({
    costMicroUsd: -5,
    freeAvailableMicroUsd: 0,
    planAvailableMicroUsd: 0,
    purchasedAvailableMicroUsd: 0,
  }), /invalid_usage_cost/)
})
