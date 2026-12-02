---
id_prefix: reuse
verify: true
skip_when: pure-deletion or human-prose docs-only diff
---

# Reuse & Architecture

Check whether the diff reuses Mikka's canonical primitives and idioms, respects the single-reader/writer and public/hosted boundaries, and places fixes at the owning layer. Always search the surrounding codebase — never judge from the diff alone.

## Quick checklist

- **Primitive & helper reuse**: new ≥20-line behavior unit, route wrapper, SQL/JSONB helper, error class, or protocol serializer duplicating an existing primitive in `lib/primitives/`, `lib/`, or `packages/protocol/` (`docs/architecture/primitives.md`).
- **Live push over polling (Mikka hard invariant)**: introducing new `setInterval` / refetch polling or increasing `tests/idle-request-budget.json` instead of pushing live updates via `lib/live/*` and `hooks/use-live-key.tsx` (`scripts/polling-policy.mjs`, `scripts/focus-refetch-policy.mjs`).
- **Single authorized reader/writer**: introducing a second parallel reader, state machine, or writer for an operation that already has one canonical owner (`AGENTS.md`).
- **View-model decoupling**: coupling UI view models directly to filtered dispatch projections instead of keeping clean projection boundaries (`AGENTS.md`).
- **Five-Tier Truth single source**: duplicating model catalogs, plan tables, runtime config, or env keys instead of deriving from `lib/env/`, `lib/runtime-config/`, and billing/model catalogs (`docs/architecture/five-tier-truth.md`, `docs/operations/config-contracts.md`).
- **Fix placement on pipelines**: patching a single-provider/client quirk inside a shared orchestration layer (polluting generic code) or patching a class-wide bug at only one call site (leaving siblings broken).
- **Repo-split seam**: importing `@hosted/` outside approved build/test glue (`scripts/no-public-ui.test.mjs`) or reviving retired `@ui-slot/` seams.
- **Parameter sprawl & leaky abstractions**: stacking boolean flags onto shared functions instead of using a clear options object or existing extension seam.

## Rule sources (deep mode)

- `docs/architecture/primitives.md`
- `docs/architecture/five-tier-truth.md`
- `scripts/polling-policy.mjs`, `scripts/focus-refetch-policy.mjs`, `scripts/route-guard-policy.mjs`
- Nearest same-kind sibling module in `lib/`, `apps/`, or `packages/`

## How to check

1. **Precedent pass**: find the nearest same-kind sibling (route, repository, live channel, worker, daemon handler) and compare layering, error handling, and primitive usage.
2. **Outward search**: `rg` `lib/`, `packages/`, and sibling directories for behaviorally equivalent helpers before reporting duplication; populate `existing_implementations` with exact `file:line` matches.
3. **Pipeline ownership pass**: for bug fixes, verify whether the root cause belongs to one variant adapter or the shared layer, and check for existing extension seams.
4. **Live/polling pass**: verify zero new polling loops or redundant focus-refetch triggers.

## Violations

- New helper duplicates ≥1 behaviorally equivalent existing implementation (`existing_implementations` required).
- New polling path or duplicate reader/writer bypassing `lib/live/*` or canonical domain owner.
- Variant quirk patched into shared orchestration layer when an adapter seam exists, or class-wide fix applied to only one branch.
- Hand-maintained parallel catalog duplicating T1–T5 config truth.

## Not violations

- Pre-existing duplication untouched by this diff.
- Deliberate separation with an explicit documented constraint in code or PR.
- Migrating away from a legacy sibling toward the newer standard in `docs/architecture/primitives.md`.
