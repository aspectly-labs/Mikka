/**
 * Pure billing period reconciliation & conservation contract (#4074, #4060, #3639, #3484).
 *
 * Verifies zero micro-USD drift across:
 * 1. Per-receipt funding conservation (#3639 / #4048):
 *    `costMicroUsd === authorizedChargedMicroUsd (plan + purchased) + platformMicroUsd (free + unauthorizedOverage)`.
 *    Historical receipts with `platformMicroUsd === null` (`fundingUnknown`) are tracked
 *    separately and never counted as authorized Stripe billable usage.
 * 2. Per-category meter parity (`model` / `machine` / `review`):
 *    `ledgerAuthorizedMicroUsd === stripeMeterMicroUsd`.
 * 3. Stripe Invoice + Credit Grants settlement parity:
 *    `totalLedgerAuthorizedMicroUsd === stripeCreditGrantsAppliedMicroUsd + stripeCashBilledMicroUsd`.
 *
 * Pure module: zero external imports, zero `process.env`, fail-closed on non-integer or negative amounts.
 */

export const RECONCILIATION_CATEGORIES = ['model', 'machine', 'review'] as const;

export type ReconciliationCategory = (typeof RECONCILIATION_CATEGORIES)[number];

export interface MeteredUsageReceipt {
  readonly receiptId: string;
  readonly category: ReconciliationCategory;
  readonly costMicroUsd: number;
  readonly authorizedChargedMicroUsd: number;
  /** `null` marks legacy rows whose funding split is unknown (`#3639`). */
  readonly platformMicroUsd: number | null;
}

export interface StripeInvoiceSnapshot {
  readonly meterMicroUsdByCategory: Readonly<Record<ReconciliationCategory, number>>;
  readonly creditGrantsAppliedMicroUsd: number;
  readonly cashBilledMicroUsd: number;
}

export interface InvoiceReconciliationInput {
  readonly workspaceId: string;
  readonly periodStartIso: string;
  readonly periodEndIso: string;
  readonly receipts: readonly MeteredUsageReceipt[];
  readonly stripe: StripeInvoiceSnapshot;
}

export type ReconciliationDiscrepancyCode =
  | 'invalid_amount'
  | 'duplicate_receipt_id'
  | 'receipt_funding_mismatch'
  | 'category_meter_drift'
  | 'invoice_total_drift';

export interface ReconciliationDiscrepancy {
  readonly code: ReconciliationDiscrepancyCode;
  readonly message: string;
  readonly receiptId?: string;
  readonly category?: ReconciliationCategory;
  readonly expectedMicroUsd?: number;
  readonly actualMicroUsd?: number;
  readonly driftMicroUsd?: number;
}

export interface CategoryReconciliationSummary {
  readonly category: ReconciliationCategory;
  readonly receiptCount: number;
  readonly fundingUnknownReceiptCount: number;
  readonly ledgerCostMicroUsd: number;
  readonly ledgerAuthorizedMicroUsd: number;
  readonly ledgerPlatformMicroUsd: number;
  readonly ledgerFundingUnknownCostMicroUsd: number;
  readonly stripeMeterMicroUsd: number;
  readonly driftMicroUsd: number;
  readonly reconciled: boolean;
}

export interface InvoiceReconciliationTotals {
  readonly receiptCount: number;
  readonly fundingUnknownReceiptCount: number;
  readonly ledgerCostMicroUsd: number;
  readonly ledgerAuthorizedMicroUsd: number;
  readonly ledgerPlatformMicroUsd: number;
  readonly ledgerFundingUnknownCostMicroUsd: number;
  readonly stripeMeterTotalMicroUsd: number;
  readonly stripeCreditGrantsAppliedMicroUsd: number;
  readonly stripeCashBilledMicroUsd: number;
  readonly stripeSettledTotalMicroUsd: number;
  readonly meterDriftMicroUsd: number;
  readonly invoiceDriftMicroUsd: number;
}

export interface InvoiceReconciliationReport {
  readonly workspaceId: string;
  readonly periodStartIso: string;
  readonly periodEndIso: string;
  readonly reconciled: boolean;
  readonly byCategory: Readonly<Record<ReconciliationCategory, CategoryReconciliationSummary>>;
  readonly totals: InvoiceReconciliationTotals;
  readonly discrepancies: readonly ReconciliationDiscrepancy[];
}

interface MutableCategoryBucket {
  receiptCount: number;
  fundingUnknownReceiptCount: number;
  ledgerCostMicroUsd: number;
  ledgerAuthorizedMicroUsd: number;
  ledgerPlatformMicroUsd: number;
  ledgerFundingUnknownCostMicroUsd: number;
}

function isNonNegativeSafeInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function createEmptyBucket(): MutableCategoryBucket {
  return {
    receiptCount: 0,
    fundingUnknownReceiptCount: 0,
    ledgerCostMicroUsd: 0,
    ledgerAuthorizedMicroUsd: 0,
    ledgerPlatformMicroUsd: 0,
    ledgerFundingUnknownCostMicroUsd: 0,
  };
}

function validateNonNegativeAmount(
  value: number,
  label: string,
  discrepancies: ReconciliationDiscrepancy[],
  context?: { receiptId?: string; category?: ReconciliationCategory },
): boolean {
  if (isNonNegativeSafeInt(value)) {
    return true;
  }
  discrepancies.push({
    code: 'invalid_amount',
    message: `${label} must be a non-negative safe integer micro-USD amount`,
    ...context,
    actualMicroUsd: value,
  });
  return false;
}

export function reconcileBillingPeriod(
  input: InvoiceReconciliationInput,
): InvoiceReconciliationReport {
  const discrepancies: ReconciliationDiscrepancy[] = [];
  const seenReceiptIds = new Set<string>();
  const buckets: Record<ReconciliationCategory, MutableCategoryBucket> = {
    model: createEmptyBucket(),
    machine: createEmptyBucket(),
    review: createEmptyBucket(),
  };

  for (const receipt of input.receipts) {
    if (seenReceiptIds.has(receipt.receiptId)) {
      discrepancies.push({
        code: 'duplicate_receipt_id',
        message: `Duplicate receiptId "${receipt.receiptId}" in billing period`,
        receiptId: receipt.receiptId,
        category: receipt.category,
      });
      continue;
    }
    seenReceiptIds.add(receipt.receiptId);

    const costValid = validateNonNegativeAmount(
      receipt.costMicroUsd,
      'receipt.costMicroUsd',
      discrepancies,
      { receiptId: receipt.receiptId, category: receipt.category },
    );
    const authorizedValid = validateNonNegativeAmount(
      receipt.authorizedChargedMicroUsd,
      'receipt.authorizedChargedMicroUsd',
      discrepancies,
      { receiptId: receipt.receiptId, category: receipt.category },
    );
    const platformValid =
      receipt.platformMicroUsd === null ||
      validateNonNegativeAmount(
        receipt.platformMicroUsd,
        'receipt.platformMicroUsd',
        discrepancies,
        { receiptId: receipt.receiptId, category: receipt.category },
      );

    if (!costValid || !authorizedValid || !platformValid) {
      continue;
    }

    const bucket = buckets[receipt.category];
    bucket.receiptCount += 1;
    bucket.ledgerCostMicroUsd += receipt.costMicroUsd;

    if (receipt.platformMicroUsd === null) {
      bucket.fundingUnknownReceiptCount += 1;
      bucket.ledgerFundingUnknownCostMicroUsd += receipt.costMicroUsd;
      if (receipt.authorizedChargedMicroUsd !== 0) {
        discrepancies.push({
          code: 'receipt_funding_mismatch',
          message: `Funding-unknown receipt "${receipt.receiptId}" must not report authorizedChargedMicroUsd > 0`,
          receiptId: receipt.receiptId,
          category: receipt.category,
          expectedMicroUsd: 0,
          actualMicroUsd: receipt.authorizedChargedMicroUsd,
          driftMicroUsd: receipt.authorizedChargedMicroUsd,
        });
      }
      continue;
    }

    const fundedSum = receipt.authorizedChargedMicroUsd + receipt.platformMicroUsd;
    if (fundedSum !== receipt.costMicroUsd) {
      discrepancies.push({
        code: 'receipt_funding_mismatch',
        message: `Receipt "${receipt.receiptId}" violates funding conservation (authorized + platform !== cost)`,
        receiptId: receipt.receiptId,
        category: receipt.category,
        expectedMicroUsd: receipt.costMicroUsd,
        actualMicroUsd: fundedSum,
        driftMicroUsd: fundedSum - receipt.costMicroUsd,
      });
    }

    bucket.ledgerAuthorizedMicroUsd += receipt.authorizedChargedMicroUsd;
    bucket.ledgerPlatformMicroUsd += receipt.platformMicroUsd;
  }

  const creditGrantsValid = validateNonNegativeAmount(
    input.stripe.creditGrantsAppliedMicroUsd,
    'stripe.creditGrantsAppliedMicroUsd',
    discrepancies,
  );
  const cashBilledValid = validateNonNegativeAmount(
    input.stripe.cashBilledMicroUsd,
    'stripe.cashBilledMicroUsd',
    discrepancies,
  );

  const byCategory = {} as Record<ReconciliationCategory, CategoryReconciliationSummary>;
  let totalReceiptCount = 0;
  let totalFundingUnknownReceiptCount = 0;
  let totalLedgerCostMicroUsd = 0;
  let totalLedgerAuthorizedMicroUsd = 0;
  let totalLedgerPlatformMicroUsd = 0;
  let totalLedgerFundingUnknownCostMicroUsd = 0;
  let totalStripeMeterMicroUsd = 0;

  for (const category of RECONCILIATION_CATEGORIES) {
    const bucket = buckets[category];
    const rawStripeMeter = input.stripe.meterMicroUsdByCategory[category];
    const meterValid = validateNonNegativeAmount(
      rawStripeMeter,
      `stripe.meterMicroUsdByCategory.${category}`,
      discrepancies,
      { category },
    );
    const stripeMeterMicroUsd = meterValid ? rawStripeMeter : 0;
    const driftMicroUsd = stripeMeterMicroUsd - bucket.ledgerAuthorizedMicroUsd;

    if (meterValid && driftMicroUsd !== 0) {
      discrepancies.push({
        code: 'category_meter_drift',
        message: `Stripe meter drift detected for "${category}" category`,
        category,
        expectedMicroUsd: bucket.ledgerAuthorizedMicroUsd,
        actualMicroUsd: stripeMeterMicroUsd,
        driftMicroUsd,
      });
    }

    byCategory[category] = {
      category,
      receiptCount: bucket.receiptCount,
      fundingUnknownReceiptCount: bucket.fundingUnknownReceiptCount,
      ledgerCostMicroUsd: bucket.ledgerCostMicroUsd,
      ledgerAuthorizedMicroUsd: bucket.ledgerAuthorizedMicroUsd,
      ledgerPlatformMicroUsd: bucket.ledgerPlatformMicroUsd,
      ledgerFundingUnknownCostMicroUsd: bucket.ledgerFundingUnknownCostMicroUsd,
      stripeMeterMicroUsd,
      driftMicroUsd,
      reconciled: meterValid && driftMicroUsd === 0,
    };

    totalReceiptCount += bucket.receiptCount;
    totalFundingUnknownReceiptCount += bucket.fundingUnknownReceiptCount;
    totalLedgerCostMicroUsd += bucket.ledgerCostMicroUsd;
    totalLedgerAuthorizedMicroUsd += bucket.ledgerAuthorizedMicroUsd;
    totalLedgerPlatformMicroUsd += bucket.ledgerPlatformMicroUsd;
    totalLedgerFundingUnknownCostMicroUsd += bucket.ledgerFundingUnknownCostMicroUsd;
    totalStripeMeterMicroUsd += stripeMeterMicroUsd;
  }

  const stripeCreditGrantsAppliedMicroUsd = creditGrantsValid
    ? input.stripe.creditGrantsAppliedMicroUsd
    : 0;
  const stripeCashBilledMicroUsd = cashBilledValid ? input.stripe.cashBilledMicroUsd : 0;
  const stripeSettledTotalMicroUsd = stripeCreditGrantsAppliedMicroUsd + stripeCashBilledMicroUsd;
  const meterDriftMicroUsd = totalStripeMeterMicroUsd - totalLedgerAuthorizedMicroUsd;
  const invoiceDriftMicroUsd = stripeSettledTotalMicroUsd - totalLedgerAuthorizedMicroUsd;

  if (creditGrantsValid && cashBilledValid && invoiceDriftMicroUsd !== 0) {
    discrepancies.push({
      code: 'invoice_total_drift',
      message: 'Stripe Credit Grants + Cash Billed does not match ledger authorized micro-USD total',
      expectedMicroUsd: totalLedgerAuthorizedMicroUsd,
      actualMicroUsd: stripeSettledTotalMicroUsd,
      driftMicroUsd: invoiceDriftMicroUsd,
    });
  }

  return {
    workspaceId: input.workspaceId,
    periodStartIso: input.periodStartIso,
    periodEndIso: input.periodEndIso,
    reconciled: discrepancies.length === 0,
    byCategory,
    totals: {
      receiptCount: totalReceiptCount,
      fundingUnknownReceiptCount: totalFundingUnknownReceiptCount,
      ledgerCostMicroUsd: totalLedgerCostMicroUsd,
      ledgerAuthorizedMicroUsd: totalLedgerAuthorizedMicroUsd,
      ledgerPlatformMicroUsd: totalLedgerPlatformMicroUsd,
      ledgerFundingUnknownCostMicroUsd: totalLedgerFundingUnknownCostMicroUsd,
      stripeMeterTotalMicroUsd: totalStripeMeterMicroUsd,
      stripeCreditGrantsAppliedMicroUsd,
      stripeCashBilledMicroUsd,
      stripeSettledTotalMicroUsd,
      meterDriftMicroUsd,
      invoiceDriftMicroUsd,
    },
    discrepancies,
  };
}
