import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateOverageSettlement,
  validateOveragePolicyConfig,
  type OverageSettlementInput,
} from './overage-policy-contract.ts';

function buildInput(overrides?: Partial<OverageSettlementInput>): OverageSettlementInput {
  return {
    workspaceId: 'ws_overage_01',
    category: 'model',
    policy: {
      enabled: true,
      monthlyCapMicroUsd: 10_000_000, // $10.00 monthly cap
    },
    availablePrepaidMicroUsd: 2_000_000,
    overageUsedSoFarMicroUsd: 4_000_000,
    incomingCostMicroUsd: 6_500_000, // $2 prepaid + $4.5 overage => $8.5 / $10 (85%)
    alreadyNotifiedThresholdsPct: [50],
    ...overrides,
  };
}

test('evaluateOverageSettlement charges prepaid then authorized overage, fires deduplicated thresholds, and stays active below cap', () => {
  const result = evaluateOverageSettlement(buildInput());

  assert.equal(result.ok, true);
  if (!result.ok) return;

  const { decision } = result;
  assert.equal(decision.fundingConserved, true);
  assert.equal(decision.prepaidChargedMicroUsd, 2_000_000);
  assert.equal(decision.authorizedOverageMicroUsd, 4_500_000);
  assert.equal(decision.unauthorizedOverageMicroUsd, 0);
  assert.equal(decision.authorizedChargedMicroUsd, 6_500_000);
  assert.equal(decision.platformMicroUsd, 0);
  assert.equal(decision.nextAvailablePrepaidMicroUsd, 0);
  assert.equal(decision.nextOverageUsedMicroUsd, 8_500_000);
  assert.equal(decision.remainingMonthlyCapMicroUsd, 1_500_000);
  assert.equal(decision.accessState, 'active');
  assert.equal(decision.autoPauseTriggered, false);
  assert.equal(decision.pauseReason, 'none');
  assert.deepEqual(decision.newlyTriggeredThresholdsPct, [80]);
});

test('evaluateOverageSettlement routes over-cap and disabled-overage overrun to platformMicroUsd (#3639) and auto-pauses', () => {
  // Case 1: Overage enabled, incoming spend exceeds remaining monthly cap
  const overCap = evaluateOverageSettlement(
    buildInput({
      availablePrepaidMicroUsd: 0,
      overageUsedSoFarMicroUsd: 9_000_000,
      incomingCostMicroUsd: 2_500_000,
      alreadyNotifiedThresholdsPct: [50, 80, 90],
    }),
  );

  assert.equal(overCap.ok, true);
  if (!overCap.ok) return;
  assert.equal(overCap.decision.fundingConserved, true);
  assert.equal(overCap.decision.authorizedOverageMicroUsd, 1_000_000);
  assert.equal(overCap.decision.unauthorizedOverageMicroUsd, 1_500_000);
  assert.equal(overCap.decision.platformMicroUsd, 1_500_000);
  assert.equal(overCap.decision.accessState, 'auto_paused');
  assert.equal(overCap.decision.pauseReason, 'unauthorized_overage_incurred');
  assert.deepEqual(overCap.decision.newlyTriggeredThresholdsPct, [100]);

  // Case 2: Overage disabled (default), prepaid exhausted => entire shortfall is platform-covered & auto-paused
  const disabledOverrun = evaluateOverageSettlement(
    buildInput({
      policy: { enabled: false, monthlyCapMicroUsd: null },
      availablePrepaidMicroUsd: 500_000,
      overageUsedSoFarMicroUsd: 0,
      incomingCostMicroUsd: 800_000,
    }),
  );

  assert.equal(disabledOverrun.ok, true);
  if (!disabledOverrun.ok) return;
  assert.equal(disabledOverrun.decision.fundingConserved, true);
  assert.equal(disabledOverrun.decision.prepaidChargedMicroUsd, 500_000);
  assert.equal(disabledOverrun.decision.authorizedOverageMicroUsd, 0);
  assert.equal(disabledOverrun.decision.platformMicroUsd, 300_000);
  assert.equal(disabledOverrun.decision.accessState, 'auto_paused');
  assert.equal(disabledOverrun.decision.pauseReason, 'overage_disabled_balance_exhausted');
  assert.deepEqual(disabledOverrun.decision.newlyTriggeredThresholdsPct, []);
});

test('evaluateOverageSettlement exempts connected subscription model spend while still billing machine spend (ADR 2026-11-26-0300)', () => {
  const modelBypass = evaluateOverageSettlement(
    buildInput({
      category: 'model',
      policy: { enabled: false, monthlyCapMicroUsd: null },
      availablePrepaidMicroUsd: 0,
      overageUsedSoFarMicroUsd: 0,
      incomingCostMicroUsd: 1_200_000,
      connectedSubscriptionModelBypass: true,
    }),
  );

  assert.equal(modelBypass.ok, true);
  if (!modelBypass.ok) return;
  assert.equal(modelBypass.decision.billableCostMicroUsd, 0);
  assert.equal(modelBypass.decision.authorizedChargedMicroUsd, 0);
  assert.equal(modelBypass.decision.platformMicroUsd, 0);
  assert.equal(modelBypass.decision.accessState, 'active');

  const machineBilled = evaluateOverageSettlement(
    buildInput({
      category: 'machine',
      policy: { enabled: false, monthlyCapMicroUsd: null },
      availablePrepaidMicroUsd: 0,
      overageUsedSoFarMicroUsd: 0,
      incomingCostMicroUsd: 400_000,
      connectedSubscriptionModelBypass: true,
    }),
  );

  assert.equal(machineBilled.ok, true);
  if (!machineBilled.ok) return;
  assert.equal(machineBilled.decision.billableCostMicroUsd, 400_000);
  assert.equal(machineBilled.decision.platformMicroUsd, 400_000);
  assert.equal(machineBilled.decision.accessState, 'auto_paused');
});

test('validateOveragePolicyConfig and evaluateOverageSettlement fail closed on missing cap, bad thresholds, or negative/non-integer amounts', () => {
  const badPolicy = validateOveragePolicyConfig({
    enabled: true,
    monthlyCapMicroUsd: null,
    notificationThresholdsPct: [0, 105],
  });
  assert.equal(badPolicy.ok, false);
  if (!badPolicy.ok) {
    assert.deepEqual(
      badPolicy.violations.map((v) => v.code),
      [
        'missing_or_invalid_monthly_cap',
        'invalid_notification_threshold',
        'invalid_notification_threshold',
      ],
    );
  }

  const badSettlement = evaluateOverageSettlement(
    buildInput({
      policy: { enabled: false, monthlyCapMicroUsd: 500_000 },
      availablePrepaidMicroUsd: -10,
      incomingCostMicroUsd: 1.5,
    }),
  );
  assert.equal(badSettlement.ok, false);
  if (!badSettlement.ok) {
    assert.deepEqual(
      badSettlement.violations.map((v) => v.code),
      ['missing_or_invalid_monthly_cap', 'invalid_amount', 'invalid_amount'],
    );
  }
});
