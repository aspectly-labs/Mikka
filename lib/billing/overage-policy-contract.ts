/**
 * Pure workspace overage policy, auto-pause, and notification threshold contract (#4074, #3639, #3484).
 *
 * Enforces:
 * 1. ADR 2026-11-26-0300 (Pricing & billing):
 *    - Overage is OFF by default and requires an explicit positive monthly cap when enabled.
 *    - Connected subscriptions incur zero model charge on Mikka balance while machine/review remain billable.
 * 2. #3639 / #4048 Funding conservation:
 *    `billableCostMicroUsd === authorizedChargedMicroUsd (prepaid + authorizedOverage) + platformMicroUsd (unauthorizedOverage)`.
 *    Any spend when overage is disabled or above the monthly cap is recorded as platform-covered
 *    `unauthorizedOverageMicroUsd` (never silently billed to the customer) and triggers auto-pause.
 * 3. Deterministic threshold notifications using BigInt integer comparisons (zero float drift)
 *    with per-period deduplication against `alreadyNotifiedThresholdsPct`.
 * 4. Pure module: zero external imports, zero `process.env`, zero hardcoded plan names/prices.
 */

export const OVERAGE_BILLING_CATEGORIES = ['model', 'machine', 'review'] as const;

export type OverageBillingCategory = (typeof OVERAGE_BILLING_CATEGORIES)[number];

export const DEFAULT_OVERAGE_NOTIFICATION_THRESHOLDS_PCT = [50, 80, 90, 100] as const;

export interface WorkspaceOveragePolicyConfig {
  readonly enabled: boolean;
  /** Required positive safe integer micro-USD cap when `enabled` is true; must be 0 or null when disabled. */
  readonly monthlyCapMicroUsd: number | null;
  /** Optional percentage thresholds in [1..100]; defaults to [50, 80, 90, 100]. */
  readonly notificationThresholdsPct?: readonly number[];
}

export interface NormalizedOveragePolicyConfig {
  readonly enabled: boolean;
  readonly monthlyCapMicroUsd: number;
  readonly notificationThresholdsPct: readonly number[];
}

export type OveragePolicyErrorCode =
  | 'invalid_amount'
  | 'missing_or_invalid_monthly_cap'
  | 'invalid_notification_threshold';

export interface OveragePolicyViolation {
  readonly code: OveragePolicyErrorCode;
  readonly message: string;
}

export type OveragePauseReason =
  | 'none'
  | 'overage_disabled_balance_exhausted'
  | 'monthly_cap_reached'
  | 'unauthorized_overage_incurred';

export type WorkspaceExecutionAccessState = 'active' | 'auto_paused';

export interface OverageSettlementInput {
  readonly workspaceId: string;
  readonly category: OverageBillingCategory;
  readonly policy: WorkspaceOveragePolicyConfig;
  /** Remaining plan + purchased credit balance in micro-USD. */
  readonly availablePrepaidMicroUsd: number;
  /** Authorized overage already consumed in the current billing period, in micro-USD. */
  readonly overageUsedSoFarMicroUsd: number;
  /** Incoming settled usage cost in micro-USD. */
  readonly incomingCostMicroUsd: number;
  /** True when the turn ran on a user's connected model subscription (model charge = 0; machine still billed). */
  readonly connectedSubscriptionModelBypass?: boolean;
  /** Threshold percentages already notified in this billing period. */
  readonly alreadyNotifiedThresholdsPct?: readonly number[];
}

export interface OverageSettlementDecision {
  readonly workspaceId: string;
  readonly category: OverageBillingCategory;
  readonly billableCostMicroUsd: number;
  readonly prepaidChargedMicroUsd: number;
  readonly authorizedOverageMicroUsd: number;
  readonly unauthorizedOverageMicroUsd: number;
  readonly authorizedChargedMicroUsd: number;
  readonly platformMicroUsd: number;
  readonly fundingConserved: boolean;
  readonly nextAvailablePrepaidMicroUsd: number;
  readonly nextOverageUsedMicroUsd: number;
  readonly remainingMonthlyCapMicroUsd: number;
  readonly accessState: WorkspaceExecutionAccessState;
  readonly autoPauseTriggered: boolean;
  readonly pauseReason: OveragePauseReason;
  readonly newlyTriggeredThresholdsPct: readonly number[];
}

export type OveragePolicyValidationResult =
  | { readonly ok: true; readonly config: NormalizedOveragePolicyConfig }
  | { readonly ok: false; readonly violations: readonly OveragePolicyViolation[] };

export type OverageSettlementResult =
  | { readonly ok: true; readonly decision: OverageSettlementDecision }
  | { readonly ok: false; readonly violations: readonly OveragePolicyViolation[] };

function isNonNegativeSafeInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInt(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function hasReachedThresholdPct(
  usedMicroUsd: number,
  capMicroUsd: number,
  thresholdPct: number,
): boolean {
  if (capMicroUsd <= 0 || usedMicroUsd <= 0) {
    return false;
  }
  return BigInt(usedMicroUsd) * 100n >= BigInt(thresholdPct) * BigInt(capMicroUsd);
}

export function validateOveragePolicyConfig(
  config: WorkspaceOveragePolicyConfig,
): OveragePolicyValidationResult {
  const violations: OveragePolicyViolation[] = [];

  if (config.enabled) {
    if (config.monthlyCapMicroUsd === null || !isPositiveSafeInt(config.monthlyCapMicroUsd)) {
      violations.push({
        code: 'missing_or_invalid_monthly_cap',
        message: 'Enabled overage policy requires a positive safe integer monthlyCapMicroUsd',
      });
    }
  } else if (
    config.monthlyCapMicroUsd !== null &&
    (!isNonNegativeSafeInt(config.monthlyCapMicroUsd) || config.monthlyCapMicroUsd !== 0)
  ) {
    violations.push({
      code: 'missing_or_invalid_monthly_cap',
      message: 'Disabled overage policy must have monthlyCapMicroUsd set to null or 0',
    });
  }

  const rawThresholds =
    config.notificationThresholdsPct ?? DEFAULT_OVERAGE_NOTIFICATION_THRESHOLDS_PCT;
  const thresholdSet = new Set<number>();
  for (const pct of rawThresholds) {
    if (!Number.isSafeInteger(pct) || pct < 1 || pct > 100) {
      violations.push({
        code: 'invalid_notification_threshold',
        message: `Notification threshold "${String(pct)}" must be an integer between 1 and 100`,
      });
      continue;
    }
    thresholdSet.add(pct);
  }

  if (violations.length > 0) {
    return { ok: false, violations };
  }

  const sortedThresholds = Array.from(thresholdSet).sort((a, b) => a - b);

  return {
    ok: true,
    config: {
      enabled: config.enabled,
      monthlyCapMicroUsd: config.enabled ? (config.monthlyCapMicroUsd as number) : 0,
      notificationThresholdsPct: sortedThresholds,
    },
  };
}

export function evaluateOverageSettlement(
  input: OverageSettlementInput,
): OverageSettlementResult {
  const violations: OveragePolicyViolation[] = [];
  const validated = validateOveragePolicyConfig(input.policy);
  if (!validated.ok) {
    violations.push(...validated.violations);
  }

  if (!isNonNegativeSafeInt(input.availablePrepaidMicroUsd)) {
    violations.push({
      code: 'invalid_amount',
      message: 'availablePrepaidMicroUsd must be a non-negative safe integer',
    });
  }

  if (!isNonNegativeSafeInt(input.overageUsedSoFarMicroUsd)) {
    violations.push({
      code: 'invalid_amount',
      message: 'overageUsedSoFarMicroUsd must be a non-negative safe integer',
    });
  }

  if (!isNonNegativeSafeInt(input.incomingCostMicroUsd)) {
    violations.push({
      code: 'invalid_amount',
      message: 'incomingCostMicroUsd must be a non-negative safe integer',
    });
  }

  if (violations.length > 0 || !validated.ok) {
    return { ok: false, violations };
  }

  const policy = validated.config;
  const isModelSubscriptionFree =
    input.connectedSubscriptionModelBypass === true && input.category === 'model';
  const billableCostMicroUsd = isModelSubscriptionFree ? 0 : input.incomingCostMicroUsd;

  const prepaidChargedMicroUsd = Math.min(billableCostMicroUsd, input.availablePrepaidMicroUsd);
  const remainingAfterPrepaid = billableCostMicroUsd - prepaidChargedMicroUsd;

  let authorizedOverageMicroUsd = 0;
  let unauthorizedOverageMicroUsd = 0;

  if (remainingAfterPrepaid > 0) {
    if (policy.enabled) {
      const remainingCapBefore = Math.max(
        0,
        policy.monthlyCapMicroUsd - input.overageUsedSoFarMicroUsd,
      );
      authorizedOverageMicroUsd = Math.min(remainingAfterPrepaid, remainingCapBefore);
      unauthorizedOverageMicroUsd = remainingAfterPrepaid - authorizedOverageMicroUsd;
    } else {
      unauthorizedOverageMicroUsd = remainingAfterPrepaid;
    }
  }

  const authorizedChargedMicroUsd = prepaidChargedMicroUsd + authorizedOverageMicroUsd;
  const platformMicroUsd = unauthorizedOverageMicroUsd;
  const fundingConserved = authorizedChargedMicroUsd + platformMicroUsd === billableCostMicroUsd;

  const nextAvailablePrepaidMicroUsd = input.availablePrepaidMicroUsd - prepaidChargedMicroUsd;
  const nextOverageUsedMicroUsd = input.overageUsedSoFarMicroUsd + authorizedOverageMicroUsd;
  const remainingMonthlyCapMicroUsd = policy.enabled
    ? Math.max(0, policy.monthlyCapMicroUsd - nextOverageUsedMicroUsd)
    : 0;

  let pauseReason: OveragePauseReason = 'none';
  if (unauthorizedOverageMicroUsd > 0) {
    pauseReason = policy.enabled
      ? 'unauthorized_overage_incurred'
      : 'overage_disabled_balance_exhausted';
  } else if (policy.enabled && nextOverageUsedMicroUsd >= policy.monthlyCapMicroUsd) {
    pauseReason = 'monthly_cap_reached';
  }

  const autoPauseTriggered = pauseReason !== 'none';
  const accessState: WorkspaceExecutionAccessState = autoPauseTriggered ? 'auto_paused' : 'active';

  const alreadyNotified = new Set<number>(input.alreadyNotifiedThresholdsPct ?? []);
  const newlyTriggeredThresholdsPct: number[] = [];

  if (policy.enabled) {
    for (const thresholdPct of policy.notificationThresholdsPct) {
      if (
        !alreadyNotified.has(thresholdPct) &&
        hasReachedThresholdPct(nextOverageUsedMicroUsd, policy.monthlyCapMicroUsd, thresholdPct)
      ) {
        newlyTriggeredThresholdsPct.push(thresholdPct);
      }
    }
  }

  return {
    ok: true,
    decision: {
      workspaceId: input.workspaceId,
      category: input.category,
      billableCostMicroUsd,
      prepaidChargedMicroUsd,
      authorizedOverageMicroUsd,
      unauthorizedOverageMicroUsd,
      authorizedChargedMicroUsd,
      platformMicroUsd,
      fundingConserved,
      nextAvailablePrepaidMicroUsd,
      nextOverageUsedMicroUsd,
      remainingMonthlyCapMicroUsd,
      accessState,
      autoPauseTriggered,
      pauseReason,
      newlyTriggeredThresholdsPct,
    },
  };
}
