# Unify Warp Factory Execution, Stripe Backend Standards, and Clean-Slate Frontend Direction

- **Status:** Accepted
- **Date:** 2026-12-25
- **Issue:** #4066
- **Related:** [2026-11-04-2200-factory-flow-like-warp.md](2026-11-04-2200-factory-flow-like-warp.md), [2026-12-06-1325-product-architecture-subtraction.md](2026-12-06-1325-product-architecture-subtraction.md), [2026-12-17-1800-one-bot-model.md](2026-12-17-1800-one-bot-model.md), [2026-11-20-0530-litellm-only-model-egress.md](2026-11-20-0530-litellm-only-model-egress.md)

## Decision

Mikka locks three architectural standards and retires five remaining legacy seams across the platform:

### 1. Canonical Frontend Repository (`aspectly-labs/Mikka-frontend`)
- **Single frontend authority:** The next-generation clean-slate frontend repository `aspectly-labs/Mikka-frontend` (Capy + Figma visual blueprint, built on UI SDK + shadcn + Modern Web Guidance) is the sole active frontend direction.
- **Legacy freeze:** Both `MikkaUI` and `mikka-hosted-ui` are legacy surfaces frozen to maintenance/migration only; zero new product features are introduced there.

### 2. Unified Warp Factory Execution Fabric (`lib/factory/*`)
- **Supersedes `#4074`'s Factory downgrade proposal and reaffirms [2026-11-04-2200-factory-flow-like-warp.md](2026-11-04-2200-factory-flow-like-warp.md):** Coding tasks, Q&A / analysis tasks, and artifact/deliverable tasks all converge on one unified Warp Factory lifecycle (`lib/factory/contract.ts`, `lib/factory/flow.ts`, `lib/factory/public-flow.ts`) with dynamic stage skipping, parameterized by a closed outcome contract:
  - `FACTORY_OUTCOMES = ['answer', 'pull_request', 'deliverable', 'detect'] as const`
  - `nextStageForOutcome(stage, { flowVersion, outcome, reviewed })`: when `outcome === 'answer'`, `clarify` / `spec` route straight to `execute` and `execute` short-circuits directly to `undefined` (terminal completion without forcing `spec`, `review`, or `approval`, and never requiring a synthetic Task or PR). Engineering outcomes (`pull_request`, `deliverable`, `detect`) keep the existing single-review and handoff contract.
  - `factoryOutcomeAllowsGitHubWrite(outcome)`: fail-closed allowlist permitting GitHub repository writes/merges only for `pull_request` and `detect` (`false` for `answer`, `deliverable`, and any unrecognized runtime value), enforced in `lib/factory/merge.ts`.
  - `publicFactoryState()` supports `completion: 'merged' | 'accepted' | 'answered'` so a passed `outcome === 'answer'` task reaches `stage: 'completed', completion: 'answered'` with zero `needsYou`, and projects the canonical 6-state `UserWorkStatus` (`lib/user-work-status.ts`) via `factoryWorkStatus()` on every `FactoryFlowView`.

### 3. Stripe Backend Engineering Standards (`lib/primitives/define-route.ts`)
Every HTTP route wrapped in `defineRoute` inherits Stripe-grade API invariants enforced in CI by `scripts/stripe-api-contract-policy.mjs` (`pnpm check:stripe-api-contract`) and `pnpm test:knip`:
1. **End-to-end request correlation (`X-Request-Id`):** Generates `req_<uuid>` (or accepts a sanitized client correlation ID) and attaches `X-Request-Id` on every response (success, auth/origin refusal, validation error, redirect, and workspace error) while exposing `ctx.requestId`.
2. **Explicit API version headers:** Automatically attaches `X-Mikka-Api-Version` (`HOSTED_API_VERSION`) and `X-Mikka-Api-Floor` (`HOSTED_API_FLOOR`) from `@mikka/protocol/version` on every response when absent.
3. **Declarative input validation and byte-bounded reads (`bodySchema`, `maxBodyBytes`):** Enforces a streaming byte limit (default `DEFAULT_MAX_BODY_BYTES = 262_144` / 256 KiB, rejecting oversized payloads fail-closed with `413 MESSAGE_TOO_LONG` before invoking handlers) and Zod schema validation (`400 VALIDATION_ERROR` with offending `param`) exposing typed `ctx.body`.
4. **First-class `Idempotency-Key` contract (`idempotency?: 'required' | 'optional'`):** Validates `Idempotency-Key` headers (1..255 printable non-control ASCII), rejects missing (`required`) or malformed keys with `400 VALIDATION_ERROR`, exposes `ctx.idempotencyKey`, and echoes valid keys on the response.
5. **Canonical single-CTA error envelope (`routeError`):** Emits `{ error: { ...contract, requestId, param? } }` backed by `MikkaErrorContract` with `NO_STORE_PRIVATE_HEADERS` and zero stack-trace leakage.
6. **Zero-caller orphan ban (`pnpm test:knip`):** Every new contract/helper module must be wired to a real production caller (e.g., `lib/user-work-status.ts` wired into `lib/factory/public-flow.ts`); standalone test-only orphans are blocked by `knip --production`.

Flagship adoption begins on `POST /api/v1/threads` (`app/api/v1/threads/route.ts`).

### 4. Eliminated Legacy, Broken, and Retired Seams
1. **Off-Vercel skills catalog auth (`app/api/skills/search/route.ts`):** Resolves credentials via explicit `SKILLS_CATALOG_API_TOKEN` / `SKILLS_SH_TOKEN` (`lib/env/server.ts`) off Vercel (failing closed with `503 skills_search_identity_unavailable` and never forwarding Cloudflare/AWS STS workload identity JWTs to third-party `skills.sh`), with optional Vercel OIDC fallback on Vercel.
2. **Tightened LiteLLM egress policy (`scripts/litellm-policy.mjs`):** Removes the stale `lib/audit/events.ts` exemption and bans direct egress/SDK imports for `@ai-sdk/google`, `@google/genai`, `generativelanguage.googleapis.com`, `openrouter.ai`, `api.x.ai`, `api.groq.com`, and `api.mistral.ai`.
3. **Complete Legacy Project import lockdown (`scripts/oxlint-plugin-mikka.mjs` + `scripts/retired-module-import-baseline.json`):** Expands `RETIRED_MODULE_TARGETS` to lock down `lib/db/project-schema`, `lib/db/projects`, `lib/db/project-map-schema`, `lib/project-access`, `lib/project-lifecycle`, `lib/project-input`, `lib/project-map/`, and `lib/resource-access/projects` at exact shrink-only counts so zero new Legacy Project callers can be introduced.
4. **Single-Agent dispatch clarity (`lib/model-order-plan.ts`):** Replaces misleading `dispatchOrder()` with display-only `displayModelOrder()` and verifies zero cross-Agent fallback across both local and cloud dispatch.
5. **Oracle VM retirement (`2026-11-26`):** `cloudflare/zero-residency/manifest.json`, `cloudflare/zero-residency/test/zero-residency-contract.test.mjs`, and `docs/engineering/HANDBOOK.md` record the Oracle VM as retired on `2026-11-26` with production Eve hosted exclusively on Cloudflare Containers.

## Verification
- `pnpm check:route-guard`
- `pnpm check:stripe-api-contract`
- `pnpm test:anti-hardcoding`
- `pnpm test:zero-residency`
- `pnpm docs:check`, `pnpm check:handbook`, `pnpm check:rule-as-code`
- `node scripts/litellm-policy.mjs && node --test scripts/litellm-policy.test.mjs`
