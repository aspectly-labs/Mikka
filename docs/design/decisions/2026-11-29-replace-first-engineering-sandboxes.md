# Replace-first disposable engineering sandboxes

- Date: 2026-11-29
- **Status:** Accepted; cross-task reuse preference superseded in part by [fresh Medium sandbox for new tasks](2026-12-05-0346-fresh-medium-sandbox-for-new-tasks.md)
- Source: User decision during #3484 after the original Pro 2 disk-capacity failure and both sessions' execution-channel interruptions.
- Extends: [Medium-first](2026-11-28-2021-docker-engineering-medium-default.md) and [Parallel-first](2026-11-28-2055-parallel-engineering-sandboxes.md).
- Rule: [Engineering Handbook — Local-first development discipline](../../engineering/HANDBOOK.md#local-first-development-discipline), [Development workflow — Parallel work and stalls](../../dev-workflow.md#9-parallel-work-and-stalls).

## Decision

Engineering sandboxes are disposable compute. Healthy released instances may be reused; a fresh authorized Medium is preferred to prolonged repair of a full disk, depleted inodes, polluted checkout, broken toolchain or persistent guest-specific failure. Perform bounded diagnosis, normally 5–10 minutes for ordinary environment issues, without interrupting healthy progress. Preserve the original source history, unpushed changes, essential source-bound results and ownership. Stop the old sandbox and verify provider state when reachable; retain its disk if any unique work remains unrecovered. Provision a healthy replacement within the existing authorization, quota and budget. Prefer an engineering template whose real guest command and toolchain checks pass; a published image or a running status alone is not guest acceptance. Validate disk/inodes, executable tools and required networking, use isolated worktrees and databases and a finite workload-appropriate TTL/on-timeout stop. Continue independent work while recovery is outstanding.

Do not build custom cleanup or transport frameworks or recursively audit large dependency trees solely to reclaim a disposable instance. Only perform bounded recovery of irreplaceable source/evidence or special state; do not delete unrecovered work, another owner's files, or shared data. Reuse a known-good authorized environment when the template is unavailable. Shared controller/transport failures are distinct from Docker guest failures: recover the controlling session or hand off after confirming exclusive ownership; avoid blind retries, duplicate writers, and new sandboxes for a common outage. Preserve checkpoints and report stop status as unknown when provider readback is unavailable.

## Rationale

[Pro 2's ledger](https://github.com/aspectly-labs/Mikka/issues/3484#issuecomment-7243479200) records a real ENOSPC failure and a subsequent inventory of 496,754 directories with about 194 MB of journal data, still incomplete. [The replacement Pro 1 ledger](https://github.com/aspectly-labs/Mikka/issues/3484#issuecomment-7248618781) records separate controller transport loss after actual parallel delivery. Neither proves a platform-wide Docker outage. Avoid turning ordinary disposable-environment recovery into an engineering project.

## Scope

This decision refines the earlier preference for reuse across Mikka, mikka-hosted-ui and mikka-cloud; it does not reduce local-first tests, independent review, exact-SHA evidence, merge/release protection, or credential/data isolation. It does not change production, CI, customer computer tiers, or paid commitments. No automatic deletion policy or runtime change is introduced.
