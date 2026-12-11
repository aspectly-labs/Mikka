/**
 * Pure workspace + 3-category (`model` / `machine` / `review`) budget guard contract (#4074)
 * and canonical funding-conservation split (#3639 / #4048).
 *
 * Invariants:
 * 1. Every settled Mikka-credits receipt satisfies:
 *    `costMicroUsd = authorizedChargedMicroUsd (plan + purchased) + platformMicroUsd (free + unauthorizedOverage)`.
 * 2. Policy-blocked overage (`overageEnabled = false` or beyond `monthlyCapMicroUsd`) never drains
 *    protected purchased credits and is classified as platform-absorbed (`platformMicroUsd`).
 * 3. Category budgets (`model`, `machine`, `review`) and workspace budgets evaluate fail-closed
 *    against settled authorized charges plus in-flight holds.
 */

export const BUDGET_USAGE_CATEGORIES = ['model', 'machine', 'review'] as const
export type BudgetUsageCategory = (typeof BUDGET_USAGE_CATEGORIES)[number]

export type BudgetGuardScope = 'workspace' | BudgetUsageCategory | 'overage' | 'balance'

export interface OverageBudgetPolicy {
  enabled: boolean
  monthlyCapMicroUsd: number | null
  committedOverageMicroUsd: number
}

export interface BudgetGuardInput {
  workspaceId: string
  category: BudgetUsageCategory
  /** Estimated hold for the incoming operation in micro-USD (must be a non-negative safe integer). */
  estimateMicroUsd: number
  /** Optional overall workspace cap in micro-USD; null/undefined means uncapped. */
  workspaceLimitMicroUsd?: number | null
  /** Optional per-category caps in micro-USD; null/undefined means uncapped. */
  categoryLimitsMicroUsd?: Partial<Record<BudgetUsageCategory, number | null>>
  /** Committed authorized charges + in-flight holds per category in micro-USD. */
  committedByCategoryMicroUsd: Record<BudgetUsageCategory, number>
  /** Remaining active plan credits in micro-USD. */
  planRemainingMicroUsd: number
  /** Remaining purchased top-up credits in micro-USD. */
  purchasedRemainingMicroUsd: number
  /** Optional legacy free allowance in micro-USD. */
  freeRemainingMicroUsd?: number
  /** Optional active paid-plan overage policy. */
  overagePolicy?: OverageBudgetPolicy | null
  /** Warning threshold percentage (1..100, default 80). */
  warningPercent?: number
}

export type BudgetGuardDecision =
  | {
    allowed: true
    remainingWorkspaceMicroUsd: number | null
    remainingCategoryMicroUsd: number | null
    remainingOverageMicroUsd: number | null
    warningTriggered: boolean
    warningScopes: Array<'workspace' | BudgetUsageCategory | 'overage'>
  }
  | {
    allowed: false
    code: 'invalid_estimate' | 'usage_budget_exhausted' | 'points_exhausted'
    reason:
      | 'invalid_estimate'
      | 'workspace_budget_exhausted'
      | 'category_budget_exhausted'
      | 'overage_disabled'
      | 'overage_cap_exhausted'
      | 'balance_exhausted'
    scope: BudgetGuardScope
    shortfallMicroUsd: number
  }

export interface SettlementFundingInput {
  costMicroUsd: number
  freeAvailableMicroUsd: number
  planAvailableMicroUsd: number
  purchasedAvailableMicroUsd: number
  overagePolicy?: OverageBudgetPolicy | null
  useFree?: boolean
}

export interface SettlementFundingSplit {
  costMicroUsd: number
  freeMicroUsd: number
  planMicroUsd: number
  purchasedMicroUsd: number
  authorizedChargedMicroUsd: number
  authorizedOverrunDebtMicroUsd: number
  unauthorizedOverageMicroUsd: number
  platformMicroUsd: number
  unpaidExposureMicroUsd: number
}

function safeNonNegative(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.trunc(value)
}

function isValidCap(cap: number | null | undefined): cap is number {
  return typeof cap === 'number' && Number.isFinite(cap) && cap >= 0
}

function warningThreshold(limit: number, warningPercent: number): number {
  const pct = Math.min(100, Math.max(1, Math.trunc(warningPercent)))
  return Math.floor((limit * pct) / 100)
}

function checkCap(
  limit: number | null | undefined,
  committed: number,
  needed: number,
): { ok: true; remaining: number | null } | { ok: false; shortfall: number } {
  if (!isValidCap(limit)) return { ok: true, remaining: null }
  const headroom = limit - committed
  if (headroom <= 0 || headroom < needed) {
    return { ok: false, shortfall: Math.max(needed - Math.max(0, headroom), 1) }
  }
  return { ok: true, remaining: headroom - needed }
}

/**
 * Evaluates whether an incoming `model`, `machine`, or `review` operation fits within:
 * 1. Valid non-negative safe-integer estimate;
 * 2. Workspace total budget cap (across all 3 categories);
 * 3. Target category budget cap (`model` / `machine` / `review`);
 * 4. Spendable credit balance (`free + plan + purchased > 0`);
 * 5. Active paid-plan overage policy (`enabled` + `monthlyCapMicroUsd`) when spilling past plan.
 */
export function evaluateWorkspaceBudgetGuard(input: BudgetGuardInput): BudgetGuardDecision {
  if (!Number.isSafeInteger(input.estimateMicroUsd) || input.estimateMicroUsd < 0) {
    return { allowed: false, code: 'invalid_estimate', reason: 'invalid_estimate', scope: 'balance', shortfallMicroUsd: 0 }
  }
  const estimate = input.estimateMicroUsd
  const warningPercent = input.warningPercent ?? 80
  const warningScopes: Array<'workspace' | BudgetUsageCategory | 'overage'> = []

  const committedWorkspace = BUDGET_USAGE_CATEGORIES.reduce(
    (sum, category) => sum + safeNonNegative(input.committedByCategoryMicroUsd[category]),
    0,
  )
  const workspaceCheck = checkCap(input.workspaceLimitMicroUsd, committedWorkspace, estimate)
  if (!workspaceCheck.ok) {
    return {
      allowed: false,
      code: 'usage_budget_exhausted',
      reason: 'workspace_budget_exhausted',
      scope: 'workspace',
      shortfallMicroUsd: workspaceCheck.shortfall,
    }
  }
  if (isValidCap(input.workspaceLimitMicroUsd) && committedWorkspace + estimate >= warningThreshold(input.workspaceLimitMicroUsd, warningPercent)) {
    warningScopes.push('workspace')
  }

  const committedCategory = safeNonNegative(input.committedByCategoryMicroUsd[input.category])
  const categoryLimit = input.categoryLimitsMicroUsd?.[input.category]
  const categoryCheck = checkCap(categoryLimit, committedCategory, estimate)
  if (!categoryCheck.ok) {
    return {
      allowed: false,
      code: 'usage_budget_exhausted',
      reason: 'category_budget_exhausted',
      scope: input.category,
      shortfallMicroUsd: categoryCheck.shortfall,
    }
  }
  if (isValidCap(categoryLimit) && committedCategory + estimate >= warningThreshold(categoryLimit, warningPercent)) {
    warningScopes.push(input.category)
  }

  const free = safeNonNegative(input.freeRemainingMicroUsd)
  const plan = safeNonNegative(input.planRemainingMicroUsd)
  const purchased = safeNonNegative(input.purchasedRemainingMicroUsd)
  const totalBalance = free + plan + purchased
  if (totalBalance <= 0) {
    return {
      allowed: false,
      code: 'points_exhausted',
      reason: 'balance_exhausted',
      scope: 'balance',
      shortfallMicroUsd: Math.max(estimate, 1),
    }
  }

  let remainingOverageMicroUsd: number | null = null
  const overage = input.overagePolicy
  if (overage) {
    const planBudget = free + plan
    const spillsPastPlan = planBudget <= 0 || (estimate > 0 && planBudget < estimate)
    if (spillsPastPlan) {
      if (!overage.enabled) {
        return {
          allowed: false,
          code: purchased > 0 ? 'usage_budget_exhausted' : 'points_exhausted',
          reason: 'overage_disabled',
          scope: 'overage',
          shortfallMicroUsd: Math.max(estimate - planBudget, 1),
        }
      }
      const neededOverage = Math.max(0, estimate - planBudget)
      const committedOverage = safeNonNegative(overage.committedOverageMicroUsd)
      const overageCheck = checkCap(overage.monthlyCapMicroUsd, committedOverage, neededOverage)
      if (!overageCheck.ok) {
        return {
          allowed: false,
          code: 'usage_budget_exhausted',
          reason: 'overage_cap_exhausted',
          scope: 'overage',
          shortfallMicroUsd: overageCheck.shortfall,
        }
      }
      remainingOverageMicroUsd = overageCheck.remaining
      if (isValidCap(overage.monthlyCapMicroUsd) && committedOverage + neededOverage >= warningThreshold(overage.monthlyCapMicroUsd, warningPercent)) {
        warningScopes.push('overage')
      }
    }
  }

  return {
    allowed: true,
    remainingWorkspaceMicroUsd: workspaceCheck.remaining,
    remainingCategoryMicroUsd: categoryCheck.remaining,
    remainingOverageMicroUsd,
    warningTriggered: warningScopes.length > 0,
    warningScopes,
  }
}

/**
 * Pure reference split enforcing the `#3639` / `#4048` funding conservation invariant:
 * `costMicroUsd === authorizedChargedMicroUsd + platformMicroUsd`.
 */
export function splitSettlementFunding(input: SettlementFundingInput): SettlementFundingSplit {
  if (!Number.isSafeInteger(input.costMicroUsd) || input.costMicroUsd < 0) {
    throw new Error('invalid_usage_cost')
  }
  const cost = input.costMicroUsd
  const useFree = input.useFree ?? true
  const free = useFree ? Math.min(cost, safeNonNegative(input.freeAvailableMicroUsd)) : 0
  const plan = Math.min(cost - free, safeNonNegative(input.planAvailableMicroUsd))
  const excess = cost - free - plan

  let maxOverage = excess
  if (input.overagePolicy) {
    if (!input.overagePolicy.enabled) {
      maxOverage = 0
    } else if (isValidCap(input.overagePolicy.monthlyCapMicroUsd)) {
      maxOverage = Math.max(0, input.overagePolicy.monthlyCapMicroUsd - safeNonNegative(input.overagePolicy.committedOverageMicroUsd))
    }
  }

  const purchased = Math.min(excess, maxOverage)
  const unauthorizedOverage = excess - purchased
  const purchasedAvailable = safeNonNegative(input.purchasedAvailableMicroUsd)
  const authorizedOverrunDebt = Math.max(0, purchased - purchasedAvailable)
  const authorizedCharged = plan + purchased
  const platform = free + unauthorizedOverage
  const unpaidExposure = (useFree ? free + authorizedOverrunDebt : 0) + unauthorizedOverage

  return {
    costMicroUsd: cost,
    freeMicroUsd: free,
    planMicroUsd: plan,
    purchasedMicroUsd: purchased,
    authorizedChargedMicroUsd: authorizedCharged,
    authorizedOverrunDebtMicroUsd: authorizedOverrunDebt,
    unauthorizedOverageMicroUsd: unauthorizedOverage,
    platformMicroUsd: platform,
    unpaidExposureMicroUsd: unpaidExposure,
  }
}
