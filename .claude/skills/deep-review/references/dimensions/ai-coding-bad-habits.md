---
id_prefix: ai
verify: true
skip_when: human-prose docs/lockfile-only diff
---

# AI Coding Bad Habits

Catch locally plausible but mechanically unfinished edits: code that passes isolated checks while leaving narrow special cases in shared layers, incomplete renames, redundant internal guards, transcript narration comments, or precedent-blind patterns. Report observable code consequences — never speculate about authorship.

Keep ownership clean: if a finding is a proven duplicate or layer breach, emit it in `reuse-architecture`; never double-report the same root.

## Quick checklist

- **Narrow special case inside generic code**: embedding a single provider/model/edge condition or one-off helper inside a shared orchestration/stream/route layer instead of keeping variant logic in its adapter or explicit at the decision site.
- **Patch avoiding a necessary local refactor**: appending positional arguments, boolean flags, or wrappers solely to shrink the diff when updating internal callers to a clean typed options shape removes ambiguity and duplicated policy (never break released contracts to do so).
- **Partial refactor / stale aliases**: renaming a concept while leaving stale filenames, exports, test titles, docs, or unused `const newName = oldName` shims when no released caller depends on the old name.
- **Defensive type noise on trusted internal values**: scattering `typeof`, `in`, `isRecord`, or redundant optional chaining around values whose static TypeScript type and internal callers already guarantee the shape. Conversely, untrusted external boundaries (HTTP, webhooks, DB JSONB, daemon IPC, SDK responses) MUST validate once via Zod/schema at the boundary.
- **Narration comments instead of durable "why"**: comments echoing control flow or edit history ("Step 1: check cache") while omitting the actual invariant, workaround, or non-obvious constraint.
- **Precedent-blind implementation**: inventing local error wrappers, polling loops, env readers, or route plumbing when Mikka has an established primitive (`lib/primitives/`, `lib/env/`, `lib/live/*`) and sibling precedent.
- **Speculative guardrails & fake fallbacks**: silently adding permission-approval prompts, fallback mock data on real errors, or swallowing errors without `{ cause: error }` to "be safe."

## Rule sources (deep mode)

- `AGENTS.md`
- `docs/architecture/primitives.md`
- Nearest same-kind sibling implementation and callers of changed symbols

## How to check

1. **Scope locality**: check whether any new branch/helper has narrower vocabulary than the shared module hosting it.
2. **Refactor closure**: search both old and new names across code, tests, and docs; confirm whether any alias still has a real released caller.
3. **Type confidence**: inspect declared types and callers; distinguish trusted in-process values from external trust boundaries before flagging a guard.
4. **Comment signal**: read added comments standalone — keep durable invariants/constraints, flag transient narration.
5. **Precedent check**: compare against the nearest sibling; no concrete precedent means no precedent-blind finding.

## Violations

- Variant branch pollutes a generic layer or hides behind single-use indirection.
- Incomplete rename leaves conflicting names or dead compatibility shims with zero released callers.
- Redundant runtime checks obscure already-typed internal logic (or boundary validation is scattered instead of parsed once).
- Speculative fallback/approval/narration degrades correctness or clarity with concrete code-level cost.

## Not violations

- Variant logic housed in its owning provider/adapter module.
- Compatibility shims required by released desktop/mobile/daemon/`mikka-hosted-ui` callers (with documented deprecation path).
- Schema/runtime validation at a genuine external trust boundary (JSON, webhook, DB JSONB, IPC).
- Intentional departure from legacy precedent documented in code or PR.
