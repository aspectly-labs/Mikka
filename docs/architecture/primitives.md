# Mikka 7-layer primitive architecture

**Audience:** Engineers and coding agents building features, routes, queries, UI, or release automation across `aspectly-labs/Mikka`, `aspectly-labs/Mikka-frontend`, and `mikka-cloud`.
**Scope:** The seven executable Pit-of-Success primitive layers that turn product, security, reliability, and UI rules into compile-time types and automated CI gates.
**Out of scope:** Historical decision logs (`docs/design/decisions.md` is a frozen snapshot from 2026-10-31 and is not operating policy), per-feature specifications (`docs/design/`), and hosted secret runbooks (`docs/operations/README.md`).

Start at the [documentation index](../README.md) for general orientation. When prose and code disagree, the executable primitive and its CI gate win; update the documentation in the same pull request.

## Architecture map

Each layer lists its owner and CI checks. `scripts/rule-as-code-audit.mjs` checks local paths on disk and validates the syntax of references to companion repositories prefixed with `Mikka-frontend` or `mikka-cloud`.

| Layer | Domain | Pit-of-Success rule | Owning module / spec | Automated CI gate |
| --- | --- | --- | --- | --- |
| **1** | Web and Electron UI | Mikka-frontend shares UI SDK primitives, registry provenance and semantic tokens across clients. Its checks enforce color usage and CSS/JS budgets. | `Mikka-frontend/DESIGN.md`, `Mikka-frontend/packages/ui/src/theme.css`, `Mikka-frontend/packages/ui/src/workspace.css`, `Mikka-frontend/packages/ui/registry.json` | `Mikka-frontend/scripts/rules.mjs`, `Mikka-frontend/scripts/policy.mjs`, `Mikka-frontend/scripts/budget.mjs`, `Mikka-frontend/.github/workflows/ci.yml`, `scripts/lint-ui.mjs`, `scripts/interaction-policy.mjs`, `scripts/copy-policy.mjs`, `scripts/check-i18n.mjs`, `scripts/check-copy.mjs`, `scripts/no-public-ui.test.mjs`, `.github/workflows/ui-policy.yml` |
| **2** | Error & quota recovery | Every user-reachable refusal, quota/rate limit, model-unavailable, auth/Turnstile/email, or execution failure normalizes to `MikkaErrorContract` with canonical machine `code`, `category`, `httpStatus`, `retryable`, optional `resetAt`, and strictly at most one typed `primaryAction` recovery CTA (zero stack or secret leaks). | `lib/primitives/error-contract.ts` | `pnpm test:hosted-usage`, `lib/primitives/error-contract.test.ts`, `scripts/error-cause-policy.mjs`, `.github/workflows/ui-policy.yml` |
| **3** | API route guards & Stripe HTTP contract | Every HTTP route handler declares `auth`, `origin`, and `workspace` through `defineRoute(spec, handler)`, attaches `X-Request-Id`, `X-Mikka-Api-Version`, and `X-Mikka-Api-Floor` on every response, supports declarative `bodySchema` + `maxBodyBytes`, first-class `Idempotency-Key` validation/echo, and canonical `routeError` single-CTA envelopes, maps `WorkspaceError` to canonical `403`/`409` JSON (or fail-closed `403`/`404`/`409` anti-enumeration responses via `onWorkspaceError`, never unhandled `500`), enforces PAT workspace fencing, and locks unguarded legacy routes at `0` (`scripts/route-guard-baseline.json`). | `lib/primitives/define-route.ts` | `pnpm check:route-guard`, `pnpm check:stripe-api-contract`, `lib/primitives/define-route.test.ts`, `scripts/route-guard-policy.mjs`, `scripts/route-guard-baseline.json`, `scripts/route-guard-policy.test.mjs`, `scripts/stripe-api-contract-policy.mjs`, `scripts/stripe-api-contract-policy.test.mjs`, `apps/api/scripts/generate-routes.mjs`, `.github/workflows/ui-policy.yml` |
| **4** | Conversation, thread & subagent protocol | Use the directory contract for targets and cursors. Render conversation history from its stored events and runs. Keep subagent cards read-only. | `lib/conversation-directory-input.ts`, `lib/coordinator/chat-projection.ts`, `lib/issue-run-conversation.ts`, `lib/subagent-run-read.ts` | `tests/conversation-target.db.test.ts`, `lib/coordinator/chat-projection.db.test.ts`, `lib/issue-run-conversation.test.ts`, `tests/subagent-runs-read.db.test.ts` |
| **5** | Safe SQL & JSONB projections | Queries never perform unguarded `->>'...'::boolean` (or unguarded `::int`, `::integer`, `::bigint`, `::uuid`, `::numeric`, `::double precision`) casts on JSONB fields; all JSONB boolean, text, and scalar predicates use typed Drizzle helpers (`jsonbFlagIsTrue`, `jsonbFlagIsNotTrue`, `jsonbUnsetOrFalse`, `jsonbText`, `jsonbSafeInt`, `jsonbSafeUuid`). | `lib/primitives/jsonb-predicates.ts` | `pnpm check:sql-safety`, `lib/primitives/jsonb-predicates.test.ts`, `scripts/sql-safety-policy.mjs`, `scripts/sql-safety-policy.test.mjs`, `.github/workflows/ui-policy.yml` |
| **6** | Ops release, probe, registry & deep health | Rollout convergence probing (`rollout-probe.mjs`), fail-closed multi-World `EVE_RELEASES` reading and zero-instance pruning (`world-release-registry.mjs`), and composite `/health` + `/jwks.json` + release-version checks (`deep-health.mjs`) run through shared ops primitives while public core remains free of private cloud credentials and issuers. | `mikka-cloud/operations/primitives/rollout-probe.mjs`, `mikka-cloud/operations/primitives/world-release-registry.mjs`, `mikka-cloud/operations/primitives/deep-health.mjs`, `scripts/cloud-boundary-policy.mjs` | `pnpm check:cloud-boundary`, `scripts/cloud-boundary-policy.mjs`, `scripts/cloud-boundary-policy.test.mjs`, `.github/workflows/ui-policy.yml`, `.github/workflows/cloudflare-app-deploy.yml`, `mikka-cloud/.github/workflows/eve-lifecycle-tests.yml`, `mikka-cloud/.github/workflows/zero-residency-guard.yml` |
| **7** | Rule-as-code verification & module boundaries | Every local path, markdown link, and `pnpm` script cited in this map and in `docs/engineering/HANDBOOK.md` exists on disk; every ADR in `docs/design/decisions/20*.md` carries a canonical `Status:` header; cross-repo markers use explicit `Mikka-frontend` or `mikka-cloud` prefixes; frozen `docs/design/decisions.md` retains its non-authoritative banner with no post-freeze rows; `docs/README.md` stays free of broken links and undated or unlinked rule contradictions; and Five-Tier Truth boundaries (T1–T5) enforce zero raw `process.env`, zero hardcoded hosts, model IDs, plan-name branches, or i18n business literals, synchronized runtime-config/capability contracts, full-repository semantic AST linting at zero ratchet baselines, and shrink-only anti-bloat AST caps (`<= 450` lines/file, `<= 120` lines/fn, nesting `<= 5`, zero undocumented silent catches). | `scripts/rule-as-code-audit.mjs`, `docs/architecture/primitives.md`, `docs/architecture/module-boundaries.md`, `docs/architecture/five-tier-truth.md`, `docs/engineering/HANDBOOK.md`, `docs/operations/config-contracts.md`, `lib/env/index.ts`, `lib/runtime-config/index.ts`, `lib/governance/capabilities.ts`, `lib/billing/catalog.ts` | `pnpm check:rule-as-code`, `pnpm check:handbook`, `pnpm check:architecture-boundaries`, `pnpm check:anti-bloat`, `scripts/anti-bloat-policy.mjs`, `scripts/anti-bloat-baseline.json`, `scripts/anti-bloat-policy.test.mjs`, `scripts/architecture-boundaries.mjs`, `scripts/architecture-boundaries.test.mjs`, `scripts/architecture-boundary-baseline.json`, `scripts/architecture-graph.mjs`, `scripts/architecture-graph.test.mjs`, `pnpm architecture:graph`, `pnpm test:anti-hardcoding`, `pnpm check:config-contracts`, `pnpm lint:semantic`, `scripts/rule-as-code-audit.mjs`, `scripts/rule-as-code-audit.test.mjs`, `scripts/engineering-handbook.test.mjs`, `scripts/oxlint-plugin-mikka.mjs`, `scripts/config-contract-sync.mjs`, `scripts/semantic-lint/index.mjs`, `scripts/feature-flags-policy.mjs` (release-flag dates and declared flag keys: `pnpm docs:check`), `.github/workflows/ui-policy.yml` |

## Layer contracts

The following sections summarize the failure mode each layer eliminates and the rule contributors follow when adding or modifying code.

### Layer 1: Active frontend (`Mikka-frontend`) & UI primitives

Use Capy and approved Figma frames for the shared Web and Electron interface. Follow the [frontend design](https://github.com/aspectly-labs/Mikka-frontend/blob/main/DESIGN.md) and [quality gates](https://github.com/aspectly-labs/Mikka-frontend/blob/main/docs/engineering/quality-gates.md). Mikka owns orchestration. Mikka-frontend renders visited stages for each Thread according to the [Warp Factory and Stripe contracts](https://github.com/aspectly-labs/Mikka-frontend/blob/main/docs/adr/0002-capy-figma-warp-factory-and-stripe-standards.md).

### Layer 2: Error & quota recovery

Map backend refusals, billing/quota limits, model unavailability, Turnstile/auth-email errors, and run failures through `lib/primitives/error-contract.ts` (`MikkaErrorContract`). Each error emits at most one typed `primaryAction` so Web, Desktop, and iOS render a single-action strip rather than multi-button walls or raw internal errors.

### Layer 3: API route guards

Wrap HTTP handlers under `app/api/` with `defineRoute` from `lib/primitives/define-route.ts` so authentication mode, origin policy (including native mobile `mikka://`), workspace membership or PAT scope, write guards, and Stripe API invariants (`X-Request-Id`, `X-Mikka-Api-Version`/`X-Mikka-Api-Floor`, `bodySchema` + `maxBodyBytes`, `Idempotency-Key`, and `routeError`) are explicit at declaration time. Never add an unguarded route above the ratcheted ceiling or modify a legacy unguarded route without migrating it under `scripts/route-guard-policy.mjs` and `scripts/stripe-api-contract-policy.mjs`.

### Layer 4: Conversation, thread & subagent protocol

Use `conversationTargetInput` and `directoryInput` for directory actions and paging. A work thread has a persisted `threadId`. Its root run identifies the directory row. A chat uses its conversation ID. Bot messages come from the chat projection, scoped thread chunks from `chainChunks`, and read-only subagent cards from `readSubagentRuns`. Exercise those entry points when changing the contract.

### Layer 5: Safe SQL & JSONB projections

Use `lib/primitives/jsonb-predicates.ts` whenever filtering or projecting JSONB columns in SQL. Direct casts such as `(message->>'mikkaSuperseded')::boolean` throw PostgreSQL runtime `500` errors when a field stores a string or UUID; `scripts/sql-safety-policy.mjs` fails CI if an unguarded cast appears in source.

### Layer 6: Ops release, probe, registry & deep health

Hosted deployment convergence, container-capacity hygiene (`EVE_RELEASES` pruning under the Cloudflare container ceiling), and deep readiness checks live in `mikka-cloud/operations/primitives/` (`rollout-probe.mjs`, `world-release-registry.mjs`, `deep-health.mjs`). Public `aspectly-labs/Mikka` stays strictly free of private cloud issuers, credentials, and metering schemas through `scripts/cloud-boundary-policy.mjs`.

### Layer 7: Rule-as-code verification

Run the local audit and its unit suite whenever you add, rename, or retire a primitive, CI gate, or authoritative document:

```bash
pnpm check:rule-as-code
```

The gate runs `node scripts/rule-as-code-audit.mjs` and `node --test scripts/rule-as-code-audit.test.mjs`, verifying every local path and script citation on this page, preserving the frozen-history guard in `docs/design/decisions.md`, and preventing stale or unlinked rule contradictions in `docs/README.md`.

Layer 7 also enforces [backend module and package boundaries](module-boundaries.md): workspace packages are consumed only through declared dependencies and `exports`, new cross-package relative/alias escapes and package cycles are zero, shared packages cannot reverse-depend on application implementation, and the pre-existing violation ledger may only shrink.

Layer 7 also enforces the [Five-Tier Truth Model & anti-hardcoding gates](five-tier-truth.md) at zero ratchet baselines: typed env/host boundaries (`lib/env/index.ts`), declarative workspace capabilities (`lib/governance/capabilities.ts`), server-authoritative billing catalogs (`lib/billing/catalog.ts`), and Zod-validated remote runtime configuration (`lib/runtime-config/index.ts`) are guarded by G1–G6 (`scripts/oxlint-plugin-mikka.mjs`, `scripts/check-i18n.mjs`, `scripts/config-contract-sync.mjs`, `pnpm test:anti-hardcoding`, `pnpm check:config-contracts`) and the full-repository semantic AST linter (`scripts/semantic-lint/index.mjs`, `pnpm lint:semantic`).
