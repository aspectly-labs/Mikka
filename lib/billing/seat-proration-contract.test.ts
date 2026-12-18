import assert from 'node:assert/strict';
import test from 'node:test';
import {
  calculateSeatProration,
  type SeatProrationInput,
} from './seat-proration-contract.ts';

const DAY_MS = 86_400_000;
const PERIOD_START_MS = Date.UTC(2026, 11, 1, 0, 0, 0);
const PERIOD_END_MS = PERIOD_START_MS + 30 * DAY_MS;
const SEAT_PRICE_MICRO_USD = 30_000_000; // $30.00 / seat / 30-day period => $1.00 / day

function buildInput(overrides?: Partial<SeatProrationInput>): SeatProrationInput {
  return {
    workspaceId: 'ws_seats_01',
    periodStartMs: PERIOD_START_MS,
    periodEndMs: PERIOD_END_MS,
    granularity: 'day',
    seatUnitPriceMicroUsd: SEAT_PRICE_MICRO_USD,
    openingCreditBalanceMicroUsd: 5_000_000,
    initialSeats: 3,
    events: [
      {
        // Day 10 (20 days remaining): +2 seats => 2 * $20 = $40 charge ($5 credit + $35 cash)
        eventId: 'evt_add_2',
        effectiveAtMs: PERIOD_START_MS + 10 * DAY_MS,
        previousSeats: 3,
        newSeats: 5,
      },
      {
        // Day 20 (10 days remaining): -1 seat => 1 * $10 = $10 credit
        eventId: 'evt_remove_1',
        effectiveAtMs: PERIOD_START_MS + 20 * DAY_MS,
        previousSeats: 5,
        newSeats: 4,
      },
      {
        // Day 25 (5 days remaining): +1 seat => 1 * $5 = $5 charge (covered by credit => $5 remaining)
        eventId: 'evt_add_1',
        effectiveAtMs: PERIOD_START_MS + 25 * DAY_MS,
        previousSeats: 4,
        newSeats: 5,
      },
    ],
    ...overrides,
  };
}

test('calculateSeatProration computes exact day-level proration, conserves non-negative balance, and decouples from model usage', () => {
  const result = calculateSeatProration(buildInput());

  assert.equal(result.ok, true);
  if (!result.ok) return;

  const { summary } = result;
  assert.equal(summary.usageScope, 'workspace_seats_only');
  assert.equal(summary.coupledWithModelUsage, false);
  assert.equal(summary.balanceConserved, true);
  assert.equal(summary.initialSeats, 3);
  assert.equal(summary.finalSeats, 5);
  assert.equal(summary.totalProratedChargeMicroUsd, 45_000_000);
  assert.equal(summary.totalProratedCreditMicroUsd, 10_000_000);
  assert.equal(summary.totalCreditAppliedMicroUsd, 10_000_000);
  assert.equal(summary.totalCashDueMicroUsd, 35_000_000);
  assert.equal(summary.closingCreditBalanceMicroUsd, 5_000_000);

  assert.equal(summary.lines.length, 3);
  assert.equal(summary.lines[0]?.cashDueMicroUsd, 35_000_000);
  assert.equal(summary.lines[1]?.closingCreditBalanceMicroUsd, 10_000_000);
  assert.equal(summary.lines[2]?.cashDueMicroUsd, 0);
  assert.equal(summary.lines[2]?.closingCreditBalanceMicroUsd, 5_000_000);
});

test('calculateSeatProration supports exact second-level period proration without floating-point drift', () => {
  const startMs = Date.UTC(2026, 11, 1, 0, 0, 0);
  const endMs = startMs + 3 * 3_600 * 1_000; // 3 hours = 10,800 seconds
  const result = calculateSeatProration(
    buildInput({
      periodStartMs: startMs,
      periodEndMs: endMs,
      granularity: 'second',
      seatUnitPriceMicroUsd: 10_000_000, // $10.00
      openingCreditBalanceMicroUsd: 0,
      initialSeats: 2,
      events: [
        {
          // 1 hour elapsed => 2/3 remaining => floor(10_000_000 * 2 / 3) = 6_666_666
          eventId: 'evt_sec_1',
          effectiveAtMs: startMs + 3_600 * 1_000,
          previousSeats: 2,
          newSeats: 3,
        },
      ],
    }),
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.summary.balanceConserved, true);
  assert.equal(result.summary.totalProratedChargeMicroUsd, 6_666_666);
  assert.equal(result.summary.totalCashDueMicroUsd, 6_666_666);
  assert.equal(result.summary.closingCreditBalanceMicroUsd, 0);
});

test('calculateSeatProration fails closed on invalid period, negative balance, duplicate IDs, out-of-order timestamps, and seat discontinuities', () => {
  const badHeader = calculateSeatProration(
    buildInput({
      periodEndMs: PERIOD_START_MS,
      openingCreditBalanceMicroUsd: -1,
      seatUnitPriceMicroUsd: 10.5,
    }),
  );
  assert.equal(badHeader.ok, false);
  if (!badHeader.ok) {
    assert.deepEqual(
      badHeader.violations.map((v) => v.code),
      ['invalid_period', 'invalid_amount', 'invalid_amount'],
    );
  }

  const badEvents = calculateSeatProration(
    buildInput({
      minSeats: 2,
      initialSeats: 3,
      events: [
        {
          eventId: 'evt_1',
          effectiveAtMs: PERIOD_START_MS + 10 * DAY_MS,
          previousSeats: 3,
          newSeats: 4,
        },
        {
          eventId: 'evt_1',
          effectiveAtMs: PERIOD_START_MS + 12 * DAY_MS,
          previousSeats: 4,
          newSeats: 5,
        },
        {
          eventId: 'evt_oob',
          effectiveAtMs: PERIOD_END_MS + 1_000,
          previousSeats: 4,
          newSeats: 5,
        },
        {
          eventId: 'evt_backwards',
          effectiveAtMs: PERIOD_START_MS + 5 * DAY_MS,
          previousSeats: 4,
          newSeats: 5,
        },
        {
          eventId: 'evt_discontinuous',
          effectiveAtMs: PERIOD_START_MS + 15 * DAY_MS,
          previousSeats: 9,
          newSeats: 10,
        },
        {
          eventId: 'evt_below_min',
          effectiveAtMs: PERIOD_START_MS + 20 * DAY_MS,
          previousSeats: 4,
          newSeats: 1,
        },
      ],
    }),
  );

  assert.equal(badEvents.ok, false);
  if (!badEvents.ok) {
    assert.deepEqual(
      badEvents.violations.map((v) => v.code),
      [
        'duplicate_event_id',
        'event_outside_period',
        'out_of_order_event',
        'seat_continuity_mismatch',
        'minimum_seats_violated',
      ],
    );
  }
});
