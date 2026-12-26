# Anti-Bloat & Hard-Boundary Engineering Standard

**Audience:** Engineers and coding agents authoring, refactoring, or reviewing production code across the entire `aspectly-labs/Mikka` backend (`lib/`, `app/`, `packages/`) and sole active public frontend `aspectly-labs/Mikka-frontend` (`packages/`, `apps/`).
**Scope:** Repo-wide rules separating mandatory **Hard Boundaries** from banned **Speculative Defense**, the **Parse, Don't Validate** type-narrowing discipline, the **Trigger-Evidence Rule**, shrink-only mechanical enforcement, and the **Subtraction-First Blind Review Protocol ("删减反证")**. Applies uniformly across every subsystem — not just cloud compute (`lib/cloud-computer/`, `lib/computer/`), but also `lib/factory/`, `app/actions/`, `lib/billing/`, `lib/github/`, `lib/slack/`, `lib/mcp/`, and `Mikka-frontend/`.
**Out of scope:** Private deployment inventories and credentials (see private `mikka-cloud/AGENTS.md`), Five-Tier Truth configuration placement ([`five-tier-truth.md`](five-tier-truth.md)), and frozen historical snapshots (`docs/design/decisions.md` is pre-2026-11-01 history and is not operating policy).

Start at the [documentation index](../README.md), [Engineering Handbook](../engineering/HANDBOOK.md), and [7-layer primitive architecture](primitives.md). When prose and an executable CI gate disagree, the executable gate wins; update this standard in the same pull request.

---

## 1. Parse, Don't Validate

Validate untrusted data **exactly once** at the system boundary and immediately project it into **narrow TypeScript Discriminated Unions**. Internal functions trust narrowed types directly instead of re-checking shapes down the call chain.

- **Validate once at the trust boundary:**
  - HTTP routes: declarative `bodySchema` + `maxBodyBytes`, `auth`, `origin`, and `workspace` in `defineRoute` (`lib/primitives/define-route.ts`; [`2026-12-25-0600`](../design/decisions/2026-12-25-0600-unify-warp-factory-and-stripe-standards.md)).
  - Server actions & RPC entry points: Zod v4 schema parsing at `app/actions/` and `lib/desktop-rpc/` entry boundaries.
  - Database JSONB & queries: typed Drizzle schemas + `lib/primitives/jsonb-predicates.ts` (`jsonbFlagIsTrue`, `jsonbText`, `jsonbSafeInt`, `jsonbSafeUuid`) backed by PostgreSQL `FOREIGN KEY`, `CHECK`, and `UNIQUE` constraints.
  - External SDKs, webhooks & IPC: validate E2B (`lib/computer/`, `lib/cloud-computer/`), Stripe (`lib/billing/`), GitHub (`lib/github/`), Slack (`lib/slack/`), MCP (`lib/mcp/`), LiteLLM, and environment (`lib/env/`) payloads at the adapter edge.
  - Frontend protocol boundary (`Mikka-frontend/packages/client/`): parse server/RPC responses once with `zod/mini` into discriminated unions consumed directly by `Mikka-frontend/packages/patterns/` and `Mikka-frontend/packages/ui/`.
- **Make invalid internal states unrepresentable:** Replace bags of nullable fields (`{ sandboxId?: string | null; status?: string | null }`) with tagged discriminated unions (for example, `{ state: 'bound'; sandboxId: string; ... } | { state: 'unbound' }`) so impossible combinations fail `pnpm typecheck` instead of spawning defensive `if (!x)` pyramids across every helper.
- **Trust narrowed types internally:** Once a value has crossed a typed boundary, do not repeat `typeof`, `isRecord`, redundant optional-chaining chains, or defensive string/null coercion inside private helpers.

---

## 2. Hard Boundaries (MUST KEEP) vs. Speculative Defense (BANNED)

Never strip real security or reliability boundaries in the name of brevity, and never disguise speculative defensive boilerplate as "safety."

| Concern | Hard Boundary (MUST KEEP) | Speculative Defense (BANNED) |
| --- | --- | --- |
| **Auth, session & tenant/owner isolation** | `defineRoute` auth/origin/workspace guards, PAT `tokenWorkspace` fencing, owner/workspace query scoping, anti-enumeration `403`/`404`, personal MCP non-shareability ([`2026-11-27-1700`](../design/decisions/2026-11-27-1700-personal-mcp-not-shareable.md)), and personal vs. workspace model-key isolation ([`2026-11-27-1740`](../design/decisions/2026-11-27-1740-model-keys-personal-or-workspace.md)). | Re-checking `typeof`, nullability, or already-enforced ownership flags inside private helpers whose callers already passed narrowed, authorized domain records. |
| **Billing, quota, budget & Stripe idempotency** | Pre-execution credit/budget/overage admission, Stripe webhook signature verification, `Idempotency-Key` enforcement, append-only credit/billing ledger integrity, and meter/grant accounting in `lib/billing/`. | Multi-layer defensive fallback math or "just in case" recovery loops attempting to heal impossible internal billing states instead of failing closed and surfacing the error. |
| **External I/O, webhooks & SDK calls** | Explicit handling of real provider failures — E2B timeouts/404s, GitHub/Slack/Stripe/LiteLLM `429`/`5xx`, webhook signature/redelivery contracts, SSRF safe-URL validation, `{ cause: error }` preservation, and single-CTA `MikkaErrorContract` mapping (`lib/primitives/error-contract.ts`). | Silent error swallowing: empty `catch {}` or `catch(() => null | undefined | [] | false)` that hides internal bugs, HTTP `5xx`, or auth `401`/`403` errors as empty states without a documented external-boundary contract. |
| **SQL & JSONB safety** | Parameterized Drizzle queries, `lib/primitives/jsonb-predicates.ts` helpers, transactions for multi-step writes, and PostgreSQL constraints (`FOREIGN KEY`, `CHECK`, `UNIQUE`). | Scattered ad-hoc runtime coercions (`String(x ?? '')`, `Boolean(val)`) or duplicate normalizers guarding fields whose DB schema or Zod boundary already guarantees the type. |
| **Wire contracts & compatibility** | Released-client compatibility gated by `HOSTED_API_VERSION`/`HOSTED_API_FLOOR` with immutable old-caller fixtures, and temporary R4 shims registered in `scripts/compat-lifecycle-ledger.json` with owner, retirement condition, and deletion date ([Handbook R1–R8](../engineering/HANDBOOK.md#architecture-evolution-policy-r1r8)). | Dead compatibility shims, stale aliases, fallback defaults, or dual-read branches with zero released callers or missing R4 lifecycle registration (violating R4/R6/R7). |
| **Module & function structure** | Small, single-responsibility modules (`<= 450` lines), focused functions (`<= 120` lines), shallow control flow (nesting `<= 5`), and clean boundary/domain separation ([`module-boundaries.md`](module-boundaries.md)). | Growing monolith orchestrators by stacking defensive `if`/`try`/`fallback` layers or boolean flags onto oversized files instead of narrowing types and decomposing responsibilities. |

---

## 3. Trigger-Evidence Rule

Every new `fallback`, `retry`, `recovery`, or `compat` branch introduced anywhere in the codebase MUST satisfy **all three** requirements:

1. **Real external contract or failure mode:** Cite the concrete external protocol contract, provider failure mode, or production incident that triggers the branch (for example: E2B sandbox expiry `404`, Stripe idempotency replay, GitHub/Slack webhook redelivery, PostgreSQL unique-violation `23505`, or an R4-registered released client version).
2. **Real trigger test:** Include an automated test exercising that exact trigger path (not a tautological mock stub fabricating an unreachable internal state).
3. **Explicit `boundary-fallback` justification on degraded catches:** Any `catch` block that intentionally converts a genuine external-boundary absence or failure into `null`, `undefined`, `[]`, or `false` MUST place a `// boundary-fallback: <real reason>` comment immediately above or inside the `catch` block, and MUST preserve `{ cause: error }` on any rethrown or logged error (`scripts/error-cause-policy.mjs`).

**Untestable defensive branches are dead code.** If no realistic external input or production fault can trigger a branch given upstream types and boundaries, delete it instead of keeping it "to be safe."

---

## 4. Subsystem Boundary Map

Apply the same boundary-vs-internal split uniformly across all major subsystems:

| Subsystem | Untrusted boundary (validate once & keep hard guards) | Trusted internal core (narrow unions, zero speculative bloat) |
| --- | --- | --- |
| `lib/cloud-computer/`, `lib/computer/` | Auth/owner/workspace checks, E2B SDK/network/timeout/404 errors, compute billing & budget admission, task secret delivery. | Machine lifecycle transitions, bound-machine records, provider result unions, and status projection helpers. |
| `lib/factory/` | HTTP/cron/webhook entry schemas, workspace admission, `outcome: 'answer'` GitHub write refusal, DB transaction boundaries. | Canonical Warp Factory state transitions, stage projection (`UserWorkStatus`), and internal profile/routing helpers. |
| `app/actions/` | Session/workspace authorization, Zod input parsing, anti-enumeration error mapping (`MikkaErrorContract`). | Pure domain calls into `lib/` after inputs and actor permissions are narrowed once at action entry. |
| `lib/billing/` | Stripe SDK/webhook signatures, `Idempotency-Key`, live catalog/meter/grant responses, admission/overage guards. | Pure credit/quota calculations, narrowed billing contracts, and deterministic ledger projections. |
| `lib/github/`, `lib/slack/`, `lib/mcp/` | Webhook HMAC/OAuth verification, installation/channel/personal-MCP scope checks, external REST/RPC errors & rate limits. | Parsed event payloads, narrowed routing decisions, and typed tool/reply dispatch helpers. |
| `Mikka-frontend/` | `packages/client/` `zod/mini` response decoders, HTTP `426`/`401`/`403`/`5xx` handling, explicit `404` mapping, user form inputs. | `packages/patterns/` and `packages/ui/` rendering narrowed discriminated unions directly without empty-state error swallowing. |

---

## 5. No Metric-Gaming / Net-Negative Subtraction Law

Mechanical gates exist to shrink real complexity, never to reward metric theater. Every refactor, cleanup, or feature PR MUST obey three anti-gaming rules:

- **No LOC-inflating file slicing:** Never split a monolith into thin trampoline re-export files or pass-through wrappers that satisfy the 450-line per-file cap while increasing `totalProductionLines`. Before slicing any module, delete dead exports, dead branches, and speculative defensive boilerplate first.
- **No `// boundary-fallback:` comment-padding or discarded `Promise.allSettled(...)` evasion:** Never satisfy `silentCatches` by slapping `// boundary-fallback:` onto speculative `catch` blocks or by hiding rejections inside discarded `await Promise.allSettled([...])` / `void Promise.allSettled([...])` statements. Both `boundaryFallbacks` and `discardedAllSettled` are shrink-only ratchet maps across `lib/` and `app/`; any new occurrence fails CI. Handle/propagate errors, inspect rejected settlements, log structured coded failures, or delete the unnecessary catch instead.
- **Net-negative subtraction on cleanup PRs:** Anti-bloat, dead-code, and defensive-cleanup PRs MUST reduce `totalProductionLines` (reported on every `pnpm check:anti-bloat` CLI and `--json` run against the baseline `summary.totalProductionLines`, which cannot be deleted or forged once adopted) and delete unreachable code rather than hiding it behind shims or extra layers.

---

## 6. Four-Layer Governance & Mechanical Enforcement

Anti-bloat and hard-boundary hygiene follow Mikka's [escalation ladder](../engineering/HANDBOOK.md#escalation-ladder-and-living-log-freshness) (`structure > lint > rule > style`) across four reinforcing layers:

1. **Layer 1 — Structure (Parse, Don't Validate):** Narrow discriminated unions at module boundaries so illegal internal states fail at compile time (`pnpm typecheck`).
2. **Layer 2 — Mechanical CI Ratchets (shrink-only):**
   - **`pnpm check:anti-bloat`** *(TypeScript AST ratchet scanning production files under `lib/` and `app/` via `scripts/anti-bloat-policy.mjs`; `packages/` follows the exact same discipline under `pnpm test:knip` and Layer 4 review)*: enforces five shrink-only invariants against a checked-in baseline and tracks `summary.totalProductionLines` / `summary.filesScanned` (protected against removal and forgery on baseline edits, emitting live production LOC deltas in CLI and `--json` output on every run):
     1. **File length cap:** `<= 450` lines for all new production files (existing monolith hotspots locked shrink-only in `fileLines`).
     2. **Function length & nesting cap:** `<= 120` lines per function/method and max control-flow nesting depth `<= 5` (existing hotspots locked shrink-only in `functionLines` / `functionNesting`).
     3. **Zero new silent catches:** bans empty `catch {}` and `catch { return null | undefined | [] | false }` without an explicit `// boundary-fallback: <real reason>` comment immediately above or inside the `catch` block (existing occurrences locked shrink-only in `silentCatches`).
     4. **Zero new `// boundary-fallback:` comment-padding:** per-file counts of `// boundary-fallback:` annotations across `lib/` and `app/` are locked shrink-only in `boundaryFallbacks`, blocking silent-catch gaming via speculative annotations.
     5. **Zero new discarded `Promise.allSettled(...)`:** bans statement-level or `void`-wrapped `Promise.allSettled(...)` calls whose settled results are never inspected or returned (existing occurrences locked shrink-only in `discardedAllSettled`).
   - **`pnpm test:knip`** (`scripts/check-knip.mjs`): enforces both standard `knip` and `knip --production` shrink-only baselines to reject unused files, dead exports, unused types, and unwired orphan helpers.
   - **Companion frontend gate (`Mikka-frontend/`):** `pnpm anti-bloat` (`Mikka-frontend/scripts/anti-bloat.mjs`) enforces the matching 450-line / 120-line / nesting-5 / silent-catch invariants across `Mikka-frontend/packages/` and `Mikka-frontend/apps/`.
   - **Complementary hard-boundary gates:** `pnpm check:route-guard`, `pnpm check:stripe-api-contract`, `pnpm check:sql-safety`, `pnpm check:architecture-boundaries`, `pnpm test:anti-hardcoding`, `pnpm lint:semantic`, and `scripts/error-cause-policy.mjs`.
3. **Layer 3 — Tier 1 Living Standard:** This document (`docs/architecture/anti-bloat-and-boundaries.md`), indexed from [`docs/engineering/HANDBOOK.md`](../engineering/HANDBOOK.md), [`docs/README.md`](../README.md), and [`AGENTS.md`](../../AGENTS.md).
4. **Layer 4 — Subtraction-First Blind Review Protocol ("删减反证"):** Independent reviewers in [`.claude/skills/deep-review/SKILL.md`](../../.claude/skills/deep-review/SKILL.md) (and [`.claude/skills/code-review/SKILL.md`](../../.claude/skills/code-review/SKILL.md)) audit every new `if`/guard/`catch`/`fallback`/`retry`/`compat` branch across any PR, flagging untestable speculative defense, silent error swallowing, comment-padding, discarded `Promise.allSettled`, LOC-inflating file slicing, dead shims, or monolith bloat as **P1** while preserving genuine hard boundaries.
