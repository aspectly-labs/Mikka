/**
 * Pure workspace seat proration & non-negative balance conservation contract (#4074, #3484).
 *
 * Computes deterministic, integer micro-USD proration for workspace seat additions
 * and removals by day or exact billing-period second, strictly decoupled from
 * metered model/machine/review usage and connected subscriptions.
 *
 * Invariants:
 * 1. Integer micro-USD math via BigInt (zero floating-point drift).
 * 2. Non-negative balance conservation:
 *    `openingCreditBalanceMicroUsd + totalProratedCreditMicroUsd + totalCashDueMicroUsd
 *     === closingCreditBalanceMicroUsd + totalProratedChargeMicroUsd`
 *    with `closingCreditBalanceMicroUsd >= 0` and `totalCashDueMicroUsd >= 0`.
 * 3. Fail-closed on invalid timestamps, negative/non-integer prices or balances,
 *    duplicate event IDs, out-of-order events, seat-count discontinuities, or
 *    dropping below `minSeats`.
 * 4. Pure module: zero external imports, zero `process.env`, zero hardcoded plan names/prices.
 */

export const SEAT_PRORATION_GRANULARITIES = ['day', 'second'] as const;

export type SeatProrationGranularity = (typeof SEAT_PRORATION_GRANULARITIES)[number];

export interface SeatChangeEvent {
  readonly eventId: string;
  readonly effectiveAtMs: number;
  readonly previousSeats: number;
  readonly newSeats: number;
}

export interface SeatProrationInput {
  readonly workspaceId: string;
  readonly periodStartMs: number;
  readonly periodEndMs: number;
  readonly granularity: SeatProrationGranularity;
  /** Workspace seat unit price for the full billing period, in micro-USD. */
  readonly seatUnitPriceMicroUsd: number;
  /** Minimum allowed seats (defaults to 1). */
  readonly minSeats?: number;
  /** Opening non-negative seat credit balance carried into this period, in micro-USD. */
  readonly openingCreditBalanceMicroUsd: number;
  /** Initial active seat count at `periodStartMs`. */
  readonly initialSeats: number;
  /** Chronological seat change events within `[periodStartMs, periodEndMs]`. */
  readonly events: readonly SeatChangeEvent[];
}

export type SeatProrationErrorCode =
  | 'invalid_period'
  | 'invalid_amount'
  | 'invalid_seat_count'
  | 'duplicate_event_id'
  | 'event_outside_period'
  | 'out_of_order_event'
  | 'seat_continuity_mismatch'
  | 'minimum_seats_violated';

export interface SeatProrationViolation {
  readonly code: SeatProrationErrorCode;
  readonly message: string;
  readonly eventId?: string;
}

export interface ProratedSeatEventLine {
  readonly eventId: string;
  readonly effectiveAtMs: number;
  readonly previousSeats: number;
  readonly newSeats: number;
  readonly seatDelta: number;
  readonly remainingUnits: number;
  readonly totalUnits: number;
  readonly proratedChargeMicroUsd: number;
  readonly proratedCreditMicroUsd: number;
  readonly creditAppliedMicroUsd: number;
  readonly cashDueMicroUsd: number;
  readonly closingCreditBalanceMicroUsd: number;
}

export interface SeatProrationSummary {
  readonly workspaceId: string;
  readonly usageScope: 'workspace_seats_only';
  readonly coupledWithModelUsage: false;
  readonly granularity: SeatProrationGranularity;
  readonly periodStartMs: number;
  readonly periodEndMs: number;
  readonly initialSeats: number;
  readonly finalSeats: number;
  readonly openingCreditBalanceMicroUsd: number;
  readonly closingCreditBalanceMicroUsd: number;
  readonly totalProratedChargeMicroUsd: number;
  readonly totalProratedCreditMicroUsd: number;
  readonly totalCreditAppliedMicroUsd: number;
  readonly totalCashDueMicroUsd: number;
  readonly balanceConserved: boolean;
  readonly lines: readonly ProratedSeatEventLine[];
}

export type SeatProrationResult =
  | { readonly ok: true; readonly summary: SeatProrationSummary }
  | { readonly ok: false; readonly violations: readonly SeatProrationViolation[] };

const MS_PER_SECOND = 1_000;
const MS_PER_DAY = 86_400_000;

function isNonNegativeSafeInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInt(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function computeProratedMicroUsd(
  absSeatDelta: number,
  seatUnitPriceMicroUsd: number,
  remainingUnits: number,
  totalUnits: number,
): number {
  if (absSeatDelta === 0 || seatUnitPriceMicroUsd === 0 || remainingUnits === 0) {
    return 0;
  }
  const numerator =
    BigInt(absSeatDelta) * BigInt(seatUnitPriceMicroUsd) * BigInt(remainingUnits);
  const quotient = numerator / BigInt(totalUnits);
  return Number(quotient);
}

function computeUnits(
  periodStartMs: number,
  periodEndMs: number,
  effectiveAtMs: number,
  granularity: SeatProrationGranularity,
): { remainingUnits: number; totalUnits: number } {
  const unitMs = granularity === 'day' ? MS_PER_DAY : MS_PER_SECOND;
  const totalUnits = Math.floor((periodEndMs - periodStartMs) / unitMs);
  const remainingUnits = Math.floor((periodEndMs - effectiveAtMs) / unitMs);
  return { remainingUnits, totalUnits };
}

export function calculateSeatProration(input: SeatProrationInput): SeatProrationResult {
  const violations: SeatProrationViolation[] = [];
  const minSeats = input.minSeats ?? 1;

  if (!isPositiveSafeInt(minSeats)) {
    violations.push({
      code: 'invalid_seat_count',
      message: 'minSeats must be a positive safe integer',
    });
  }

  if (
    !Number.isSafeInteger(input.periodStartMs) ||
    !Number.isSafeInteger(input.periodEndMs) ||
    input.periodEndMs <= input.periodStartMs
  ) {
    violations.push({
      code: 'invalid_period',
      message: 'periodEndMs must be strictly greater than periodStartMs (safe integers)',
    });
  } else {
    const unitMs = input.granularity === 'day' ? MS_PER_DAY : MS_PER_SECOND;
    if (Math.floor((input.periodEndMs - input.periodStartMs) / unitMs) <= 0) {
      violations.push({
        code: 'invalid_period',
        message: `Billing period must span at least 1 ${input.granularity}`,
      });
    }
  }

  if (!isNonNegativeSafeInt(input.seatUnitPriceMicroUsd)) {
    violations.push({
      code: 'invalid_amount',
      message: 'seatUnitPriceMicroUsd must be a non-negative safe integer',
    });
  }

  if (!isNonNegativeSafeInt(input.openingCreditBalanceMicroUsd)) {
    violations.push({
      code: 'invalid_amount',
      message: 'openingCreditBalanceMicroUsd must be a non-negative safe integer',
    });
  }

  if (!isPositiveSafeInt(input.initialSeats) || input.initialSeats < minSeats) {
    violations.push({
      code: 'invalid_seat_count',
      message: 'initialSeats must be a safe integer >= minSeats',
    });
  }

  if (violations.length > 0) {
    return { ok: false, violations };
  }

  const seenEventIds = new Set<string>();
  const lines: ProratedSeatEventLine[] = [];
  let currentSeats = input.initialSeats;
  let lastEventAtMs = input.periodStartMs;
  let creditBalanceMicroUsd = input.openingCreditBalanceMicroUsd;
  let totalProratedChargeMicroUsd = 0;
  let totalProratedCreditMicroUsd = 0;
  let totalCreditAppliedMicroUsd = 0;
  let totalCashDueMicroUsd = 0;

  for (const event of input.events) {
    if (seenEventIds.has(event.eventId)) {
      violations.push({
        code: 'duplicate_event_id',
        message: `Duplicate seat change eventId "${event.eventId}"`,
        eventId: event.eventId,
      });
      continue;
    }
    seenEventIds.add(event.eventId);

    if (
      !Number.isSafeInteger(event.effectiveAtMs) ||
      event.effectiveAtMs < input.periodStartMs ||
      event.effectiveAtMs > input.periodEndMs
    ) {
      violations.push({
        code: 'event_outside_period',
        message: `Event "${event.eventId}" effectiveAtMs is outside [periodStartMs, periodEndMs]`,
        eventId: event.eventId,
      });
      continue;
    }

    if (event.effectiveAtMs < lastEventAtMs) {
      violations.push({
        code: 'out_of_order_event',
        message: `Event "${event.eventId}" precedes previous event timestamp`,
        eventId: event.eventId,
      });
      continue;
    }

    if (!isPositiveSafeInt(event.previousSeats) || !isPositiveSafeInt(event.newSeats)) {
      violations.push({
        code: 'invalid_seat_count',
        message: `Event "${event.eventId}" seat counts must be positive safe integers`,
        eventId: event.eventId,
      });
      continue;
    }

    if (event.previousSeats !== currentSeats) {
      violations.push({
        code: 'seat_continuity_mismatch',
        message: `Event "${event.eventId}" expected previousSeats=${currentSeats}, got ${event.previousSeats}`,
        eventId: event.eventId,
      });
      continue;
    }

    if (event.newSeats < minSeats) {
      violations.push({
        code: 'minimum_seats_violated',
        message: `Event "${event.eventId}" drops seats below minSeats (${minSeats})`,
        eventId: event.eventId,
      });
      continue;
    }

    const { remainingUnits, totalUnits } = computeUnits(
      input.periodStartMs,
      input.periodEndMs,
      event.effectiveAtMs,
      input.granularity,
    );

    const seatDelta = event.newSeats - event.previousSeats;
    const absDelta = Math.abs(seatDelta);
    const proratedAmount = computeProratedMicroUsd(
      absDelta,
      input.seatUnitPriceMicroUsd,
      remainingUnits,
      totalUnits,
    );

    const proratedChargeMicroUsd = seatDelta > 0 ? proratedAmount : 0;
    const proratedCreditMicroUsd = seatDelta < 0 ? proratedAmount : 0;

    let creditAppliedMicroUsd = 0;
    let cashDueMicroUsd = 0;

    if (proratedCreditMicroUsd > 0) {
      creditBalanceMicroUsd += proratedCreditMicroUsd;
    } else if (proratedChargeMicroUsd > 0) {
      creditAppliedMicroUsd = Math.min(creditBalanceMicroUsd, proratedChargeMicroUsd);
      creditBalanceMicroUsd -= creditAppliedMicroUsd;
      cashDueMicroUsd = proratedChargeMicroUsd - creditAppliedMicroUsd;
    }

    totalProratedChargeMicroUsd += proratedChargeMicroUsd;
    totalProratedCreditMicroUsd += proratedCreditMicroUsd;
    totalCreditAppliedMicroUsd += creditAppliedMicroUsd;
    totalCashDueMicroUsd += cashDueMicroUsd;

    lines.push({
      eventId: event.eventId,
      effectiveAtMs: event.effectiveAtMs,
      previousSeats: event.previousSeats,
      newSeats: event.newSeats,
      seatDelta,
      remainingUnits,
      totalUnits,
      proratedChargeMicroUsd,
      proratedCreditMicroUsd,
      creditAppliedMicroUsd,
      cashDueMicroUsd,
      closingCreditBalanceMicroUsd: creditBalanceMicroUsd,
    });

    currentSeats = event.newSeats;
    lastEventAtMs = event.effectiveAtMs;
  }

  if (violations.length > 0) {
    return { ok: false, violations };
  }

  const lhs =
    input.openingCreditBalanceMicroUsd + totalProratedCreditMicroUsd + totalCashDueMicroUsd;
  const rhs = creditBalanceMicroUsd + totalProratedChargeMicroUsd;
  const balanceConserved = lhs === rhs && creditBalanceMicroUsd >= 0 && totalCashDueMicroUsd >= 0;

  return {
    ok: true,
    summary: {
      workspaceId: input.workspaceId,
      usageScope: 'workspace_seats_only',
      coupledWithModelUsage: false,
      granularity: input.granularity,
      periodStartMs: input.periodStartMs,
      periodEndMs: input.periodEndMs,
      initialSeats: input.initialSeats,
      finalSeats: currentSeats,
      openingCreditBalanceMicroUsd: input.openingCreditBalanceMicroUsd,
      closingCreditBalanceMicroUsd: creditBalanceMicroUsd,
      totalProratedChargeMicroUsd,
      totalProratedCreditMicroUsd,
      totalCreditAppliedMicroUsd,
      totalCashDueMicroUsd,
      balanceConserved,
      lines,
    },
  };
}
