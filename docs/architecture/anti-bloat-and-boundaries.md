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

- **Delete first.** Remove dead callers and obsolete branches before moving code. Keep the 450-line cap without adding pass-through modules.
- **Preserve failure contracts.** Treat `silentCatches` as a review list. Use `URL.parse` for nullable URLs. Leave a necessary boundary catch alone if changing it only adds logging, a wrapper or a `// boundary-fallback:` comment. Verify partial failures and cleanup order before replacing `Promise.allSettled`.
- **Keep cleanup focused.** Separate observability and architecture changes from [small cleanup PRs](https://google.github.io/eng-practices/review/developer/small-cls.html). Confirm `totalProductionLines` falls with `pnpm check:anti-bloat` and review `git diff --numstat origin/main...HEAD` for growth hidden by unrelated deletions.

---

## 6. Four-Layer Governance & Mechanical Enforcement

Anti-bloat and hard-boundary hygiene follow Mikka's [escalation ladder](../engineering/HANDBOOK.md#escalation-ladder-and-living-log-freshness) (`structure > lint > rule > style`) across four reinforcing layers:

1. **Layer 1 — Structure (Parse, Don't Validate):** Narrow discriminated unions at module boundaries so illegal internal states fail at compile time (`pnpm typecheck`).
2. **Layer 2 — Mechanical CI Ratchets (shrink-only):**
   - **`pnpm check:anti-bloat`** uses the TypeScript AST to enforce five shrink-only invariants. For `lib/` and `app/`, `scripts/anti-bloat-policy.mjs` verifies the checked-in baseline and its file and line totals. For `packages/daemon/src/`, `packages/protocol/src/`, and `apps/desktop/src/`, it measures the same metrics from the Git comparison commit. The CLI and JSON output cover all five roots. `--write-baseline` only updates `lib/` and `app/`, so runtime changes cannot add exemptions. PRs and merge groups need a trusted base. Local changes without a remote are compared with `HEAD`. Use `--base <ref>` to check a committed branch against its fork point.
     1. **File length cap:** `<= 450` lines for all new production files (existing monolith hotspots locked shrink-only in `fileLines`).
     2. **Function length & nesting cap:** `<= 120` lines per function/method and max control-flow nesting depth `<= 5` (existing hotspots locked shrink-only in `functionLines` / `functionNesting`).
     3. **Zero new silent catches:** bans empty `catch {}` and `catch { return null | undefined | [] | false }` without an explicit `// boundary-fallback: <real reason>` comment immediately above or inside the `catch` block (existing occurrences locked shrink-only in `silentCatches`).
     4. **Zero new `// boundary-fallback:` comment-padding:** per-file counts of `// boundary-fallback:` annotations across all five roots are locked shrink-only in `boundaryFallbacks`, blocking silent-catch gaming via speculative annotations.
     5. **Zero new discarded `Promise.allSettled(...)`:** bans statement-level or `void`-wrapped `Promise.allSettled(...)` calls whose settled results are never inspected or returned (existing occurrences locked shrink-only in `discardedAllSettled`).
   - **`pnpm test:knip`** (`scripts/check-knip.mjs`): enforces both standard `knip` and `knip --production` shrink-only baselines to reject unused files, dead exports, unused types, and unwired orphan helpers.
   - **Companion frontend gate (`Mikka-frontend/`):** `pnpm anti-bloat` (`Mikka-frontend/scripts/anti-bloat.mjs`) enforces the matching 450-line / 120-line / nesting-5 / silent-catch invariants across `Mikka-frontend/packages/` and `Mikka-frontend/apps/`.
   - **Complementary hard-boundary gates:** `pnpm check:route-guard`, `pnpm check:stripe-api-contract`, `pnpm check:sql-safety`, `pnpm check:architecture-boundaries`, `pnpm test:anti-hardcoding`, `pnpm lint:semantic`, and `scripts/error-cause-policy.mjs`.
3. **Layer 3 — Tier 1 Living Standard:** This document (`docs/architecture/anti-bloat-and-boundaries.md`), indexed from [`docs/engineering/HANDBOOK.md`](../engineering/HANDBOOK.md), [`docs/README.md`](../README.md), and [`AGENTS.md`](../../AGENTS.md).
4. **Layer 4 — Subtraction-First Blind Review Protocol ("删减反证"):** Independent reviewers in [`.claude/skills/deep-review/SKILL.md`](../../.claude/skills/deep-review/SKILL.md) (and [`.claude/skills/code-review/SKILL.md`](../../.claude/skills/code-review/SKILL.md)) audit every new `if`/guard/`catch`/`fallback`/`retry`/`compat` branch across any PR, flagging untestable speculative defense, silent error swallowing, comment-padding, discarded `Promise.allSettled`, LOC-inflating file slicing, dead shims, or monolith bloat as **P1** while preserving genuine hard boundaries.

---

## 7. Architecture Subtraction Playbook

Apply Standing Rules #8–#9 in [`AGENTS.md`](../../AGENTS.md): separate research, implementation, and blind review across subagents, and start every subtraction pass **top-down from product necessity and data ownership**.

### 7.1 Top-Down Target Selection & Pre-Dispatch Gate

1. **Delegate discovery to read-only research subagents:** Audit whole business subsystems (daemon, desktop, protocol, archived mobile, Actions/RPC, Factory, billing, cloud execution) top-down to answer one question first: *is this entire capability or layer still needed by a real caller?*
2. **Prefer whole-block retirement or clean replacement:** Delete unused route families, dead modules, obsolete adapters, and tests for the retired behavior together. Rewrite a hard-to-maintain module around its required behavior, move its real callers to the new implementation, and remove the obsolete path. Preserve supported contracts and hard boundaries; do not preserve the old internal structure just to make the rewrite smaller.
3. **Never substitute syntax tinkering for architecture judgment:** Do not pick targets by sorting active files by line count or `catch` count, or by wrapping active handlers in callbacks/helpers that re-indent hundreds of lines to save a few dozen lines.
4. **Pre-dispatch deletion test:** Identify which obsolete implementations, joins, guards, or compat branches can actually disappear, which callers change, and what proof will show the replacement works. Reject high-churn changes that leave the old complexity in place or transfer it to callers. For #4626, the churn estimate and net line count are reporting tools, not reasons to reject a complete small retirement or approve an incomplete rewrite.

### 7.2 Pre-Flight: Zero-Overlap Scoping

1. Fetch the **full paginated** changed-file set across all open PRs (`gh api --paginate repos/<owner>/<repo>/pulls/<n>/files --jq '.[].filename'`) before selecting a module. Pick untouched verticals with zero overlap on module files.
2. Leave shared shrink-only baseline JSONs (`scripts/anti-bloat-baseline.json`, `scripts/knip-baseline.json`, `scripts/knip-production-baseline.json`, `scripts/semantic-lint/tenant-sql-baseline.json`) untouched unless a gate requires an update, so parallel PRs never collide in the merge queue.
3. Isolate parallel write subagents in separate git worktrees created from latest `origin/main`, keeping each worktree's `node_modules/@mikka/*` symlinks pointed at its own workspace packages (never another worktree) so `pnpm typecheck` checks the right tree.

### 7.3 Caller Proof & False-Positive Guardrails

Use `pnpm test:knip` (`knip --production`) and cross-repo `rg` across `Mikka` and `Mikka-frontend` to **verify** a top-down retirement candidate before deleting any file:

1. **Mandatory false-positive checks:**
   - **Frontend & bundled desktop callers:** Check `Mikka-frontend/` and `apps/desktop/src/main/bundled-web.ts`.
   - **Released-daemon wire compatibility:** Check `packages/daemon/test/fixtures/released-*` before retiring any `/v1/` route or payload field.
   - **Operator CLI, workers & acceptance scripts:** Check `scripts/cli/`, `scripts/acceptance/`, `apps/api/`, and `cloudflare/`.
   - **Namespace & dynamic imports:** Verify `knip` unused-export hits are not consumed via `import * as ...` or dynamic `import(...)`.
   - **L5 canonical primitives:** Keep symbols listed in `CANONICAL_PRIMITIVE_SYMBOLS` (`scripts/oxlint-plugin-mikka.mjs`) exported with a `@public` JSDoc tag rather than unexporting them.
2. **Retire companion registries in the same slice:**
   - Prune deleted source paths from `config/self-hosted-requirements.json` while preserving UTF-8 punctuation (for example, `ensure_ascii=False` in Python), and verify with `node --test scripts/self-hosted-source.test.mjs`.
   - Regenerate `apps/api/generated/routes.json` and `apps/api/generated/routes.ts` via `node apps/api/scripts/generate-routes.mjs` and confirm `--check` passes.
   - When deleting an entry from `apps/desktop/test/db-query-unattributed-sources.cjs`, update the asserted source counts in `apps/desktop/test/db-metrics.test.mjs` and run `node --test apps/desktop/test/db-metrics.test.mjs`.
   - Delete dead tests that only assert the retired helper, and convert integration tests to assert `404` on retired routes while preserving real lifecycle assertions.
3. **Preserve hard boundaries:** Keep every auth, session, tenant/workspace isolation, billing/quota, SQL/JSONB, external-IO/webhook, and released-client boundary intact ([Subsystem Boundary Map](#4-subsystem-boundary-map), [Trigger-Evidence Rule](#3-trigger-evidence-rule)).

### 7.4 Verification, Blind Review & Merge Gate

1. **Prove real subtraction:** Run `pnpm check:anti-bloat` and inspect `git diff --numstat origin/main...HEAD` separately for production source and total changes. For #4626, verify which obsolete production paths were removed and that their complexity disappeared or was reduced behind the replacement interface; report both net changes without requiring either to be negative as a Ready gate. Necessary regression tests may grow the total diff. A favorable line count cannot compensate for failing a real quality gate, moving complexity to callers, or leaving the obsolete implementation active.
2. **Run local verification gates:** Run `pnpm typecheck`, `pnpm check:anti-bloat`, `pnpm test:knip`, `pnpm lint:code`, `pnpm lint:semantic`, `pnpm check:route-guard`, `pnpm check:architecture-boundaries`, `node apps/api/scripts/generate-routes.mjs --check`, `node --test scripts/self-hosted-source.test.mjs`, and targeted unit tests for the touched module.
3. **Independent diff-only blind review:** Before pushing or opening a PR, hand only `git diff origin/main...HEAD` plus touched boundary files to a read-only reviewer subagent and resolve all blocking findings.
4. **Land via Mergify:** Open one focused PR per module, verify CI is green on the latest head, and enqueue strictly via `@Mergifyio queue`.
