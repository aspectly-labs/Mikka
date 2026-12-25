---
id_prefix: ai
verify: true
skip_when: human-prose docs/lockfile-only diff
---

# AI Coding Bad Habits & Subtraction-First Audit ("删减反证")

Catch locally plausible but mechanically unfinished edits and speculative defensive bloat across the entire codebase: untestable `if`/guard/`catch`/`fallback`/`retry`/`compat` branches, silent error swallowing, monolith growth, narrow special cases in shared layers, incomplete renames, transcript narration comments, or precedent-blind patterns. Report observable code consequences — never speculate about authorship.

Keep ownership clean: if a finding is a proven duplicate or layer breach, emit it in `reuse-architecture`; if a Hard Boundary is *missing*, emit it in `security`; never double-report the same root.

## Quick checklist

- **Subtraction-First & Speculative-Defense Audit ("删减反证") [P1]**: for **every** new or modified `if`, runtime guard, `catch`, `fallback`, `retry`, `recovery`, or `compat` branch in the diff, ask:
  1. *"Can this branch actually trigger given upstream types and validated boundaries?"*
  2. *"What real external protocol contract, production failure mode, or hard boundary breaks if deleted — and does a test exercise that real trigger?"*
  3. *"Does it silently turn an internal bug or real error into `null`, `undefined`, `[]`, or `false`?"*
  Flag untestable defensive branches, impossible-state recovery loops, or silent catches lacking a justified `// boundary-fallback: <real reason>` at a genuine external boundary as **P1** (`docs/architecture/anti-bloat-and-boundaries.md`).
- **Monolith bloat & deep nesting [P1]**: new production files >450 lines, functions >120 lines, control-flow nesting >5, or expanding an already-oversized file by stacking defensive branches instead of narrowing boundary types into discriminated unions and decomposing responsibilities.
- **Defensive type noise on trusted internal values**: scattering `typeof`, `in`, `isRecord`, redundant optional chaining, or ad-hoc coercions around values whose static TypeScript type and validated boundary already guarantee the shape (Parse, Don't Validate). Conversely, untrusted external boundaries (HTTP, webhooks, DB JSONB, daemon/MCP IPC, SDK responses) MUST validate once via Zod/schema at the boundary.
- **Speculative guardrails & fake fallbacks [P1]**: silently adding permission-approval prompts, fallback mock data on real errors, dead `compat` shims without R4 registration (`scripts/compat-lifecycle-ledger.json`), or swallowing errors (`catch {}` / `catch(() => null | [])`) without `{ cause: error }` and a documented real external contract.
- **Narrow special case inside generic code**: embedding a single provider/model/edge condition or one-off helper inside a shared orchestration/stream/route layer instead of keeping variant logic in its adapter or explicit at the decision site.
- **Patch avoiding a necessary local refactor**: appending positional arguments, boolean flags, or wrappers solely to shrink the diff when updating internal callers to a clean typed options shape removes ambiguity and duplicated policy (never break released contracts to do so).
- **Partial refactor / stale aliases**: renaming a concept while leaving stale filenames, exports, test titles, docs, or unused `const newName = oldName` shims when no released caller depends on the old name.
- **Narration comments instead of durable "why"**: comments echoing control flow or edit history ("Step 1: check cache") while omitting the actual invariant, workaround, or non-obvious constraint.
- **Precedent-blind implementation**: inventing local error wrappers, polling loops, env readers, or route plumbing when Mikka has an established primitive (`lib/primitives/`, `lib/env/`, `lib/live/*`) and sibling precedent.

## Rule sources (deep mode)

- `docs/architecture/anti-bloat-and-boundaries.md`
- `AGENTS.md`
- `docs/architecture/primitives.md`
- Nearest same-kind sibling implementation and callers of changed symbols

## How to check

1. **Subtraction-first pass ("删减反证")**: inspect every added/changed `if`, guard, `catch`, `fallback`, `retry`, `recovery`, and `compat` branch. Trace upstream types and callers; require a concrete external protocol contract or production failure mode (plus a real trigger test) to justify the branch.
2. **Error-swallow & bloat check**: check every `catch` block for empty bodies or `null`/`undefined`/`[]`/`false` returns without `// boundary-fallback: <real reason>` at an external boundary; check file length (>450 lines), function length (>120 lines), and nesting depth (>5).
3. **Scope locality**: check whether any new branch/helper has narrower vocabulary than the shared module hosting it.
4. **Refactor closure**: search both old and new names across code, tests, and docs; confirm whether any alias or compat shim still has a real released caller or R4 ledger entry.
5. **Comment & precedent check**: keep durable invariants/constraints, flag transient narration, and compare against the nearest sibling.

## Violations

- **P1**: Untestable speculative defensive branch, impossible-state recovery loop, or `fallback`/`retry`/`compat` branch with no real external contract/failure mode and no trigger test.
- **P1**: Silent error swallowing (`catch {}` or `catch(() => null | undefined | [] | false)`) turning an internal bug, HTTP `5xx`, or auth `401`/`403` into an empty state without a real external boundary contract and `// boundary-fallback: <reason>`.
- **P1**: Monolith bloat (new file >450 lines, function >120 lines, nesting >5, or worsening a baselined monolith with stacked defensive branches instead of narrowing types).
- **P1**: Dead compatibility shim with zero released callers and no R4 ledger registration.
- Variant branch pollutes a generic layer or hides behind single-use indirection.
- Incomplete rename leaves conflicting names or stale aliases.
- Redundant runtime checks obscure already-typed internal logic (or boundary validation is scattered instead of parsed once).
- Narration comments or precedent-blind wrappers degrade correctness or clarity with concrete code-level cost.

## Not violations

- **Hard Boundaries (MUST KEEP)**: auth/session checks, workspace/tenant/owner isolation, anti-enumeration `403`/`404`, personal MCP (`2026-11-27-1700`) and model-key (`2026-11-27-1740`) boundaries, billing/quota/budget admission, Stripe webhook/idempotency checks, SQL/JSONB safety (`lib/primitives/jsonb-predicates.ts`), SSRF safe-URL guards, and explicit external I/O failure handling (E2B, GitHub, Slack, Stripe, LiteLLM) backed by trigger evidence and tests.
- Schema/runtime validation once at a genuine external trust boundary (HTTP `defineRoute`, webhook, DB JSONB, daemon/MCP IPC, external SDK response, `Mikka-frontend/packages/client/`).
- Variant logic housed in its owning provider/adapter module.
- Compatibility shims required by released desktop/mobile/daemon/frontend callers with documented R4 lifecycle registration (`scripts/compat-lifecycle-ledger.json`) or `HOSTED_API_FLOOR` fixtures.
- Intentional departure from legacy precedent documented in code or PR.
