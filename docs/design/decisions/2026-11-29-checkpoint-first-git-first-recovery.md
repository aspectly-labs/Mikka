# Checkpoint-first and Git-first recovery for every engineering environment

- Date: 2026-11-29
- **Status:** Superseded in part by [2026-11-30-2045-empty-commit-may-rerun-ci](2026-11-30-2045-empty-commit-may-rerun-ci.md)
- Source: User decision during #3484: timely remote code commits are a general daily development rule, not a sandbox-only rule.
- Extends: [Replace-first](2026-11-29-replace-first-engineering-sandboxes.md), [Parallel-first](2026-11-28-2055-parallel-engineering-sandboxes.md).
- Rule: [Engineering Handbook — Local-first development discipline](../../engineering/HANDBOOK.md#local-first-development-discipline), [Development workflow](../../dev-workflow.md), [Contributor guide](../../../CONTRIBUTING.md).

## Decision

**Checkpoint-first (all engineering work)**: Commit coherent, meaningful source changes in small increments and push them promptly to the task's authorized remote development branch, regardless of whether work runs on a developer workstation, VM, cloud sandbox, or agent session. Aim to preserve a new checkpoint within 30 minutes of meaningful unpushed progress and always before long validation, environment replacement, handoff, or planned stop. Do not wait for the complete test suite to finish before preserving source; known red or incomplete checkpoints remain explicitly unvalidated on a development branch/Draft PR, never Ready. Check the staged diff, secret/privacy boundaries and applicable lightweight checks; never upload credentials, private artifacts to public repos, customer data, build caches or raw sensitive logs. Verify the remote ref/commit actually contains the checkpoint (local commit or attempted push is insufficient). Record the SHA, test state and next action in the existing task/PR; no empty commits, artificial churn, or periodic automation. Use normal fast-forward pushes only to the owned branch, never main, force pushes, or simultaneous writers. If the remote is unavailable, preserve a safe local commit or authorized durable recovery artifact, record the blocker, and synchronize when connectivity returns. Draft lightweight/security checks may still run; do not dispatch full CI or mark Ready until exact-candidate local acceptance and independent review meet the existing gates.

**Git-first recovery**: On takeover or environment failure, first read the existing issue/PR, remote branch tip and last verified checkpoint; confirm exclusive write ownership, then use a fresh or healthy authorized checkout of the remote source. Reuse only applicable exact-source evidence. Inspect an old sandbox only for material work or essential evidence missing remotely, with a short bounded recovery attempt; if recovery costs more than safely rebuilding a small missing change, reconstruct it on the existing task branch and verify normally. Keep unrecovered unique state intact; never discard another owner's work or treat an old local SHA as remotely available. Record the remote ref/SHA and remaining gaps, then continue independent tasks. This rule governs all environments and complements Replace-first without weakening local-first acceptance or branch protection.

## Operational examples

- After a coherent reproduction, implementation or regression-test increment, commit and push to the owned remote branch. A red reproduction is legitimate recovery material, not a merge candidate. No code changes means no artificial checkpoint.
- Before a lengthy build or full acceptance run, verify the source checkpoint is already recoverable remotely. Keep the existing PR Draft or use an authorized recovery ref if pushing to a Ready PR would start expensive final CI; preserve history and promote the exact validated candidate through the original PR and its normal protections.
- If a local commit cannot be pushed, report the actual failed push and preserve unique state within authorized storage. Resume remote synchronization when possible; do not bypass network or security policy.
- A new agent first reads the task, existing remote branch/PR, exact SHA, verification state and ownership. A healthy replacement checks out that source. Only missing unique work/evidence warrants bounded recovery from an older environment.

## Scope

All routine development and agent work across Mikka, mikka-hosted-ui and mikka-cloud, in local workstations (subject to the Mac execution boundary), authorized Linux VMs, Docker or other approved execution environments. This is a source durability and recovery policy, not a new scheduler, CI workflow, mandatory paid compute or release mechanism. Existing local-first tests, independent review, exact-SHA evidence, private/public boundaries, merge queue and production protections remain authoritative.
