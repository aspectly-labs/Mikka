---
id_prefix: flow
verify: false
skip_when: "Light: no PR/CI context available; Deep: never (fast objective checks)"
---

# Workflow & Governance

Objective process checks for Mikka PRs and branches. Findings report verifiable external/repo facts and skip adversarial verification, rendering under `## Process` outside P0/P1/P2 defect counts.

## Quick checklist

- **Target branch & single-change PR**: PR targets `main` and holds one coherent change — zero batch or integration PRs (`docs/design/decisions/2026-11-27-1930-no-batch-prs.md`).
- **Draft & Mergify queue discipline**: PR stays Draft while review findings are open; final merge uses **normal merge commits via `@Mergifyio queue` only** (`docs/design/decisions/2026-11-29-1700-merge-only-via-mergify-queue.md`) — never merge button, `gh pr merge`, squash, rebase, force push, or direct push to `main`.
- **PR description freshness**: title, summary, test plan, and linked issue match the actual current diff (no stale claims after fix rounds); UI PRs cite their pinned top-product reference per surface.
- **Docs, ADR & skill gates**:
  - `pnpm docs:check` passes (and `pnpm docs:generate` was run if generated sources changed).
  - `pnpm i18n:check` passes when `messages/*.json` changed.
  - Existing ADRs in `docs/design/decisions/` remain immutable (only top `Status:` updated when superseded); frozen `docs/design/decisions.md` untouched.
  - In **public `aspectly-labs/Mikka`**, `.claude/skills/` contains zero scripts (`.sh`/`.js`/`.mjs`/`.ts`/`.py`) in new/updated Mikka skills and `.agents/skills/` symlinks resolve cleanly. Private `mikka-hosted-ui` prototype tooling under `.agents/skills/mikka-design-prototype/` is exempt when running paired cross-repo `deep-review`.
- **CI & Mac boundary**: required checks on the latest Ready head are green (or explicitly pending in Draft); no claim of running `pnpm build`, `pnpm typecheck`, PG17, or dev servers on the developer's Mac (`AGENTS.md`).
- **Checkpoint & secret hygiene**: remote branch SHA matches pushed work; zero secrets, `.env` dumps, or unrelated dirty changes committed.

## Rule sources (deep mode)

- `AGENTS.md` (Checkpoint-first, Local-first & Mac boundary, Ownership & merging)
- `docs/dev-workflow.md#5-ownership-and-merging`
- `docs/design/decisions/2026-11-29-1700-merge-only-via-mergify-queue.md`
- `docs/design/decisions/2026-11-27-1930-no-batch-prs.md`

## How to check

1. Run `gh pr view <num> --json title,body,baseRefName,isDraft,mergeable,statusCheckRollup` when in PR mode; compare body against `git diff --stat`.
2. Inspect `git log origin/main..HEAD --oneline` for commit hygiene and unexpected merge/batch commits.
3. Verify touched ADRs, docs, public `aspectly-labs/Mikka` skills (zero scripts in public `.claude/skills/`; private `mikka-hosted-ui` `.agents/skills/mikka-design-prototype/` exempt), and CI rollup status.

## Violations

- Any checklist item observably false, with the exact failing check name, drifted PR paragraph, non-`main` target, forbidden script path in public `.claude/skills/`, or mutated frozen ADR quoted.

## Not violations

- Pending CI on a Draft PR still undergoing review.
- Trivial docs-only PRs skipping unrelated runtime acceptance checklists.
