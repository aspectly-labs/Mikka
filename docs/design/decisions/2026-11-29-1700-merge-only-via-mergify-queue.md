# Merge to main only through the Mergify queue

- Date: 2026-11-29 17:00 UTC
- **Status:** Accepted (Alex, 2026-11-29)
- Source: Alex, 2026-11-29: in all three repositories (`aspectly-labs/Mikka`, `aspectly-labs/mikka-cloud`, `aspectly-labs/mikka-hosted-ui`) a PR reaches `main` only through the Mergify merge queue.
- Current procedure: [development workflow § 5](../../dev-workflow.md#5-ownership-and-merging) and the [queue owner guide](../../ci/merge-queue.md).

## Why this record exists

All three repositories run a Mergify queue (`default`, batches of up to five, each candidate tested on current `main` plus the PRs queued ahead of it). Most merges went through it, but some were merged directly by agents with the merge button or API, and one direct merge in `mikka-hosted-ui` (#608) turned `main` red: it never ran against the PRs that landed beside it. GitHub branch protection cannot enforce the queue on the private repositories without a paid plan, so the rule is written down and a check catches a bypass after it happens.

## Decision

1. **The only merge path is the queue.** To merge, the PR's owner comments `@Mergifyio queue` on it. Never merge with the merge button, the merge API, `gh pr merge`, GitHub auto-merge or an agent's merge tool.
2. **It binds everyone.** People, Claude, Codex, GPT, Antigravity and Devin agents, and bots follow the same rule. `mikka-cloud`'s overlay pin PRs (`chore/overlay-source-sync`) are queued like any other PR; there is no exception.
3. **Break glass needs Alex.** A merge outside the queue needs Alex's direct approval recorded in the PR before it merges.
4. **Every `main` push is checked.** Each pushed first-parent commit must be the merge commit of a PR merged by `mergify[bot]`; a direct push or any other merger fails the check, which names the PR and who merged it. Here it is `.github/workflows/merge-via-queue.yml` (default read-only token, no added permissions); `mikka-cloud` and `mikka-hosted-ui` run the same check on their `main` pushes in their Cloudflare CI.

## Consequences

- `AGENTS.md`, `docs/dev-workflow.md` § 5 and `docs/ci/merge-queue.md` no longer offer GitHub auto-merge or the native queue as merge paths.
- An approved break-glass merge leaves its `main` check red; the recorded approval in the PR explains it.
