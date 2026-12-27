# An empty commit may re-run CI

- Date: 2026-11-30 20:45 UTC
- **Status:** Accepted (Alex, 2026-11-30)
- Source: Alex, 2026-11-30, after a `mikka-hosted-ui` pull request's `Cloudflare UI Policy` check timed out on its CI time budget and could be re-run only from GitHub's Re-run button: the repositories now allow pushing an empty commit to re-run CI.
- Supersedes in part: [Checkpoint-first and Git-first recovery](2026-11-29-checkpoint-first-git-first-recovery.md) (its "no empty commits" clause).
- Rule: [Engineering Handbook — Local-first development discipline](../../engineering/HANDBOOK.md#local-first-development-discipline), [`AGENTS.md`](../../../AGENTS.md); `mikka-cloud/AGENTS.md` and `mikka-hosted-ui/AGENTS.md` carry the same line.

## Decision

In `aspectly-labs/Mikka`, `aspectly-labs/mikka-cloud` and `aspectly-labs/mikka-hosted-ui`, a person or agent may push an empty commit (`git commit --allow-empty`) to a pull request's own branch to re-run its CI, for example after a check failed on a time budget or an infrastructure fault that the change did not cause. The commit message names the check it re-runs and why. Every other rule stays: no empty commits as checkpoints or artificial churn, no pushes to `main`, no force pushes, and a re-run never replaces fixing a failure the change caused.

## Why

The Cloudflare checks that gate these repositories are created by a GitHub App, so their Re-run button reaches only that App, and an agent cannot press it. Without another way to re-run, a timed-out check left a pull request waiting on a person for a click. An empty commit on the PR's branch starts the same checks on an unchanged tree.
