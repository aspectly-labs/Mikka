import assert from 'node:assert/strict';
import test from 'node:test';
import {
  reconcileBillingPeriod,
  type InvoiceReconciliationInput,
  type MeteredUsageReceipt,
} from './invoice-reconciliation-contract.ts';

function buildBaseInput(
  overrides?: Partial<InvoiceReconciliationInput>,
): InvoiceReconciliationInput {
  const receipts: MeteredUsageReceipt[] = [
    {
      receiptId: 'rcpt_model_1',
      category: 'model',
      costMicroUsd: 500_000,
      authorizedChargedMicroUsd: 400_000,
      platformMicroUsd: 100_000,
    },
    {
      receiptId: 'rcpt_machine_1',
      category: 'machine',
      costMicroUsd: 250_000,
      authorizedChargedMicroUsd: 250_000,
      platformMicroUsd: 0,
    },
    {
      receiptId: 'rcpt_review_1',
      category: 'review',
      costMicroUsd: 150_000,
      authorizedChargedMicroUsd: 150_000,
      platformMicroUsd: 0,
    },
    {
      receiptId: 'rcpt_legacy_unknown',
      category: 'model',
      costMicroUsd: 75_000,
      authorizedChargedMicroUsd: 0,
      platformMicroUsd: null,
    },
  ];

  return {
    workspaceId: 'ws_reconcile_01',
    periodStartIso: '2026-12-01T00:00:00.000Z',
    periodEndIso: '2027-01-01T00:00:00.000Z',
    receipts,
    stripe: {
      meterMicroUsdByCategory: {
        model: 400_000,
        machine: 250_000,
        review: 150_000,
      },
      creditGrantsAppliedMicroUsd: 600_000,
      cashBilledMicroUsd: 200_000,
    },
    ...overrides,
  };
}

test('reconcileBillingPeriod passes with zero drift across 3 categories, Credit Grants, cash overage, platform subsidy, and legacy funding-unknown rows', () => {
  const report = reconcileBillingPeriod(buildBaseInput());

  assert.equal(report.reconciled, true);
  assert.deepEqual(report.discrepancies, []);
  assert.equal(report.totals.receiptCount, 4);
  assert.equal(report.totals.fundingUnknownReceiptCount, 1);
  assert.equal(report.totals.ledgerCostMicroUsd, 975_000);
  assert.equal(report.totals.ledgerAuthorizedMicroUsd, 800_000);
  assert.equal(report.totals.ledgerPlatformMicroUsd, 100_000);
  assert.equal(report.totals.ledgerFundingUnknownCostMicroUsd, 75_000);
  assert.equal(report.totals.stripeMeterTotalMicroUsd, 800_000);
  assert.equal(report.totals.stripeSettledTotalMicroUsd, 800_000);
  assert.equal(report.totals.meterDriftMicroUsd, 0);
  assert.equal(report.totals.invoiceDriftMicroUsd, 0);

  assert.equal(report.byCategory.model.reconciled, true);
  assert.equal(report.byCategory.model.fundingUnknownReceiptCount, 1);
  assert.equal(report.byCategory.machine.reconciled, true);
  assert.equal(report.byCategory.review.reconciled, true);
});

test('reconcileBillingPeriod detects category meter drift and invoice total drift with exact signed deltas', () => {
  const report = reconcileBillingPeriod(
    buildBaseInput({
      stripe: {
        meterMicroUsdByCategory: {
          model: 400_000,
          machine: 255_000,
          review: 150_000,
        },
        creditGrantsAppliedMicroUsd: 600_000,
        cashBilledMicroUsd: 195_000,
      },
    }),
  );

  assert.equal(report.reconciled, false);
  assert.equal(report.byCategory.machine.reconciled, false);
  assert.equal(report.byCategory.machine.driftMicroUsd, 5_000);
  assert.equal(report.totals.meterDriftMicroUsd, 5_000);
  assert.equal(report.totals.invoiceDriftMicroUsd, -5_000);

  const codes = report.discrepancies.map((d) => d.code);
  assert.deepEqual(codes, ['category_meter_drift', 'invoice_total_drift']);
});

test('reconcileBillingPeriod detects receipt funding conservation violations and duplicate receipt IDs', () => {
  const report = reconcileBillingPeriod(
    buildBaseInput({
      receipts: [
        {
          receiptId: 'rcpt_bad_sum',
          category: 'model',
          costMicroUsd: 500_000,
          authorizedChargedMicroUsd: 400_000,
          platformMicroUsd: 50_000,
        },
        {
          receiptId: 'rcpt_bad_sum',
          category: 'model',
          costMicroUsd: 100_000,
          authorizedChargedMicroUsd: 100_000,
          platformMicroUsd: 0,
        },
        {
          receiptId: 'rcpt_unknown_billed',
          category: 'review',
          costMicroUsd: 150_000,
          authorizedChargedMicroUsd: 150_000,
          platformMicroUsd: null,
        },
      ],
      stripe: {
        meterMicroUsdByCategory: {
          model: 400_000,
          machine: 0,
          review: 0,
        },
        creditGrantsAppliedMicroUsd: 400_000,
        cashBilledMicroUsd: 0,
      },
    }),
  );

  assert.equal(report.reconciled, false);
  assert.deepEqual(
    report.discrepancies.map((d) => ({ code: d.code, receiptId: d.receiptId })),
    [
      { code: 'receipt_funding_mismatch', receiptId: 'rcpt_bad_sum' },
      { code: 'duplicate_receipt_id', receiptId: 'rcpt_bad_sum' },
      { code: 'receipt_funding_mismatch', receiptId: 'rcpt_unknown_billed' },
    ],
  );
});

test('reconcileBillingPeriod fails closed on negative or non-integer micro-USD amounts', () => {
  const report = reconcileBillingPeriod(
    buildBaseInput({
      receipts: [
        {
          receiptId: 'rcpt_negative',
          category: 'machine',
          costMicroUsd: -10,
          authorizedChargedMicroUsd: 1.5,
          platformMicroUsd: 0,
        },
      ],
      stripe: {
        meterMicroUsdByCategory: {
          model: 0,
          machine: 0,
          review: Number.NaN,
        },
        creditGrantsAppliedMicroUsd: -1,
        cashBilledMicroUsd: 0,
      },
    }),
  );

  assert.equal(report.reconciled, false);
  assert.equal(report.byCategory.review.reconciled, false);
  const invalidCodes = report.discrepancies.filter((d) => d.code === 'invalid_amount');
  assert.equal(invalidCodes.length, 4);
});
