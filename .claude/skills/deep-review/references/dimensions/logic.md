---
id_prefix: logic
verify: true
skip_when: human-prose docs/lockfile-only diff
---

# Logic Correctness

Verify that the change matches its stated requirement and holds under real inputs, failure paths, and concurrency. Design/domain modeling belongs in `business-logic`; architectural placement belongs in `reuse-architecture`.

## Quick checklist

- **Boundary & empty inputs**: empty arrays/strings, zero, pagination bounds, single-item collections, missing optional relations (unlinked task, unlinked thread, null upstream metadata).
- **Parsers & extractors**: enumerate empty payload, delimiter-only payload, delimiter inside body, and truncated input systematically across every `indexOf`/`lastIndexOf`/regex in the function.
- **Null/undefined propagation**: nullable DB rows, optional JSONB fields, or sparse external API responses (GitHub, Linear, Composio) flowing into code assuming presence.
- **Concurrency & ordering**: concurrent writes, duplicate webhook/cron delivery, stale closures, un-awaited promises, or missing transactions/idempotency keys.
- **Error cause preservation & no silent catches (Mikka invariant)**: preserve `{ cause: error }`, use `CodedError` and localized `RunErrors.*`, log name/code only (`scripts/error-cause-policy.mjs`), never silently swallow errors (`catch {}` or `catch(() => null | undefined | [] | false)`) without a genuine external boundary contract + `// boundary-fallback: <reason>` (`docs/architecture/anti-bloat-and-boundaries.md`), and ensure failure paths never leave half-mutated state or stuck UI.
- **State machines**: unreachable or unhandled run/task/session states (including derived `Needs you` / `Waiting` vs workspace-defined task states) after this change.
- **Requirement deviation**: code contradicts acceptance criteria or recorded decisions in the PR/issue/ADR — report even if internally consistent (two-option fix: align code or update the record).
- **Tests & scripted model acceptance**: bug fixes include a regression test that fails pre-fix; DB/auth logic covers real boundaries; acceptance tests mock **only** the LiteLLM HTTP boundary and never send live model prompts (`docs/design/decisions/2026-11-20-1855-scripted-model-acceptance.md`).

## Rule sources (deep mode)

- Scope summary acceptance criteria
- `docs/architecture/anti-bloat-and-boundaries.md`
- `scripts/error-cause-policy.mjs`
- `docs/design/decisions/2026-11-20-1855-scripted-model-acceptance.md`
- `docs/ci/test-ownership.md`

## How to check

1. Read each changed function line by line asking "what concrete input, null, or retry sequence breaks this?"
2. Trace every `catch` and early-return path to verify `{ cause: error }`, rollback/cleanup, and caller state.
3. Compare observable behavior against the scope summary and any referenced ADR.
4. Confirm sibling `*.test.ts` / `*.db.test.ts` / `*.test.mjs` actually asserts the changed or fixed scenario.

## Violations

- Concrete input, null path, race, or retry produces wrong data, crash, stuck state, or silent swallow.
- Error handler drops `cause`, leaks raw internal stacks to user-facing copy, or violates `scripts/error-cause-policy.mjs`.
- Behavior silently drifts from stated requirement or ADR.
- Bug fix lacks a regression test (or test mocks away the real boundary under test, or sends live model prompts).

## Not violations

- Impossible states already guaranteed by upstream schema/type/route validation (verify callers before dismissing).
- Missing unit tests for trivial glue with zero branching.
- Concise happy-path code matching the repo's existing defensive bar where upstream guarantees hold.
