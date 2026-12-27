# Hosted usage with Metronome

This migration depends on the live LiteLLM catalog. Stripe Checkout, subscriptions and payment webhooks continue to fund Mikka accounts. [Metronome](https://docs.stripe.com/billing/token-billing) owns usage aggregation and token rates. The contract must have **no payment destination** while Mikka collects through Stripe. Activating both collection paths would charge customers twice.

## Provision a payer

1. Use a dedicated sandbox and its [Stripe secret key](https://docs.stripe.com/billing/secret-keys) on the server. Use the official `@metronome/sdk`. Never put keys or provider credentials into events.
2. Create one USD (cents) rate card with alias `mikka-hosted-usage`. Configure SUM billable metrics as below. Each usage product's `mikka_quantity` custom field must equal its aggregation key. Use flat, entitled rates. Import supported provider prices from [Stripe's catalog](https://docs.stripe.com/billing/token-billing/ai-prices) only for verified Gateway routes. Manage future prices and effective dates in Metronome.
3. Assign the paying workspace a unique customer ingest alias `mikka:workspace:<workspace UUID>` and a single active usage-only contract without discounts, commitments, credits, additional charges or collection. For shared credits the owner of the funds is the payer.
4. After applying the APP migration, run `node --import ./scripts/server-test.mjs --import tsx scripts/billing/link-metronome.ts <workspace UUID>` with the APP connection and cloud environment. The command checks the workspace and its funded balance, verifies the customer, contract and rate card, and upserts only the two Metronome IDs. Existing Stripe fields are preserved. A missing link, unavailable catalog or incomplete rate schedule blocks a new hosted reservation before provider dispatch.

| Event | Quantities | Pricing group | Unit |
| --- | --- | --- | --- |
| `token-billing` | `input_tokens`, `output_tokens`, `cached_input_tokens`, `cache_write_tokens` | model, provider, context_tier, service_tier, region | Millions of each token type |
| `mikka-compute` | E2B `active_seconds` or Cloudflare `provisioned_ms` and `active_vcpu_ms` | provider, size | Hours |
| `mikka-native-search` | `receipt_micro_usd` from the inclusive provider receipt | Same as tokens with `native_search` service tier | Provider USD |

The standard rate card cannot cover variable providers or token prices that change with context length. Reject these routes before dispatch. Native search uses the total supplied by its provider, independent of token price bands.

A normal model event separates uncached input, cache reads, cache writes and output. A native search receipt includes its model charge and produces a single bundled event. E2B reports completed awake time and Cloudflare reports measured time. Machine prepayment limits and refunds remain in the existing lease system. New Cloudflare leases require a frozen SKU and a working compute meter. End or migrate older unmetered leases before cutover. BYOK and external subscriptions stay outside the credit meter.

## Delivery and rollout

The APP ledger pins the customer, contract and dimensions at reservation. Complete usage arms the existing billing timer in the same transaction. For model usage the original hold lasts until a [replace-mode preview](https://docs.metronome.com/guides/customers-billing/optimize-customer-experience/preview-event-cost) returns a matching contract and each expected quantity. The preview projects the charge into whole microdollars for Mikka's internal credit balance. Monthly Metronome totals retain finer precision. Do not apply this projection to tiered, discounted or committed spend.

[Ingest](https://docs.metronome.com/api-reference/usage/ingest-events) receives stable transaction IDs and original timestamps. A lost reply reuses the receipt without a second debit. A permanent HTTP rejection is recorded in `metronomeRejectedStatus` on that payer’s receipts for investigation. Correct rejected events before manually scheduling them again. A successful ingest acknowledges acceptance only. Compare usage search, matched metrics and the draft invoice against ledger receipts. Investigate pending deliveries within the 34-day deduplication window.

Before cutover, verify each route and payer against the effective contract. Resolve variable providers, tier or cache differences and private aliases with their own verified rates first. Pro reasoning has no equivalent service-tier rate. Exercise cancellation, redelivery, a price change and a complete billing period in isolation. Compare projected credits to rated invoices, including sub-microdollar differences. Preview is limited to eight requests per second per client. Validate backlog recovery against expected volume before increasing traffic. Keep collection disabled until the billing owner approves reconciliation and the cutover.
