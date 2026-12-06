# Stripe Billing Meters & Credit Grants Migration Boundary

This document defines the migration boundary for moving Mikka's hand-written PostgreSQL usage and credit-grant mechanics onto **Stripe Billing Meters** and **Stripe Billing Credit Grants** (refs `#2506`, `#3484`).

## Canonical Adapter

All Stripe Billing Meter and Credit Grant calls go through [`lib/billing/stripe-meters.ts`](../../lib/billing/stripe-meters.ts), built on top of Mikka's zero-dependency REST client [`lib/billing/stripe.ts`](../../lib/billing/stripe.ts):

| Capability | Stripe REST Endpoint | Adapter Function | Idempotency Contract |
| --- | --- | --- | --- |
| Usage reporting | `POST /v1/billing/meter_events` | `emitStripeMeterEvent` | `meterEventIdempotencyKey(usageId)` sent as both `identifier` and `Idempotency-Key` |
| Grant issuance | `POST /v1/billing/credit_grants` | `createStripeCreditGrant` | `creditGrantIdempotencyKey(workspaceId, bucket, externalId)` sent as `Idempotency-Key` |
| Grant void / refund | `POST /v1/billing/credit_grants/:id/void` | `voidStripeCreditGrant` | `voidCreditGrantIdempotencyKey(grantId, reason)` sent as `Idempotency-Key` |
| Balance readback | `GET /v1/billing/credit_balance_summary` | `readStripeCreditBalanceMicroUsd` | Pure read filtered to `applicability_scope.price_type = metered`, converted via `MICRO_USD_PER_POINT` |

## What Stays in PostgreSQL vs. What Moves to Stripe

### Moves to Stripe (Platform-Native)
- **Category-separated metered usage aggregation & invoice line-item rating (`lib/billing/usage-categories.ts`):** Stripe Billing Meters aggregate settled, authorized Mikka-credits usage across 3 distinct meters rather than one black-box bucket (`#4074`):
  - `model` → `mikka_model_usage_micro_usd` (model inference / token calls)
  - `machine` → `mikka_machine_compute_micro_usd` (E2B / Cloudflare cloud machine compute)
  - `review` → `mikka_review_service_micro_usd` (independent code/PR review services)
- **Credit grant lifecycle, priority, and expiry:** Stripe Credit Grants own `paid` (plan allowance and 12-month top-ups) and `promotional` balances, FIFO expiry (`expires_at`), consumption ordering (`priority`), and refund voids (`void`).
- **Customer credit balance summary:** Stripe computes `available_balance` and `ledger_balance` per currency without requiring repeated JSONB ledger scans.

### Stays in PostgreSQL (Local Admission & Audit Boundary)
- **Synchronous pre-call admission holds & concurrency caps** (`lib/abuse/store.ts`): real-time in-flight holds, per-workspace advisory locks (`hosted:<workspaceId>`), monthly overage caps (`workspace_billing`), and resource-level budgets (`billing_resource_budgets`) stay local so provider dispatch never blocks on Stripe network round-trips.
- **Per-thread/run cost attribution** (`hosted_usage` + `lib/thread-cost.ts`): run-chain ownership, token breakdowns, and `cost = authorizedCharged + platformMicroUsd` funding splits remain in `hosted_usage`.

## Rules for Future Billing Work

1. **No new hand-rolled grant/ledger accounting:** New subscription allowances and top-ups must issue Stripe grants through `lib/billing/stripe-meters.ts` and keep PostgreSQL admission balances synchronized until `HostedUsageStore.balance()` reads Stripe directly; metered usage exports and credit-grant voids must also use the adapter. Do not add new custom SQL allocation or expiry engines.
2. **Fail-closed & zero raw env:** Always pass `StripeConfig` from `stripeConfig()` (backed by `lib/env/server.ts`), validate inputs/responses strictly, and preserve `{ cause }` via `StripeBillingError`.
3. **Never mutate live Stripe in tests:** All unit and CI tests inject a synthetic `fetch` into `lib/billing/stripe-meters.ts`; live Stripe credentials are never required or exercised in CI.
