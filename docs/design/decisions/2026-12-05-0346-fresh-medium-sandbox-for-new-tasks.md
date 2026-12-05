# Fresh Medium sandbox by default for each new engineering task

- Date: 2026-12-05
- **Status:** Accepted
- Source: Alex, 2026-12-05, during the frontend governance handoff: “新任务默认就是新的机器”.
- Supersedes in part: [Medium-first engineering sandbox sizing](2026-11-28-2021-docker-engineering-medium-default.md), the cross-task reuse preference in [Parallel-first engineering sandboxes](2026-11-28-2055-parallel-engineering-sandboxes.md), and the cross-task reuse preference in [Replace-first disposable engineering sandboxes](2026-11-29-replace-first-engineering-sandboxes.md).
- Rule: [Engineering Handbook — Local-first development discipline](../../engineering/HANDBOOK.md#local-first-development-discipline), [Development workflow — Local first](../../dev-workflow.md#1-local-first).

## Decision

For engineering across Mikka, mikka-cloud and mikka-hosted-ui, when Docker Cloud Sandbox is used, a new task starts on a fresh **Medium** sandbox by default. Do not reuse a prior task's machine merely because it is stopped, healthy-looking or already provisioned. Reuse is limited to:

1. the same task or a dependent lane after confirming exclusive ownership, clean checkout/state, guest health and current authorization;
2. a separately authorized non-Docker cloud Linux environment that is clean and assigned to the task; or
3. an existing environment Alex explicitly authorizes for that task.

A fresh Medium remains the minimum Docker sandbox shape: do not start on Small or require a Small failure first. Use Large only when measured Medium resource or capability limits prevent the required work. Fresh instances must pass a real guest command plus basic toolchain, disk/inode and network readiness checks before engineering work. Set a finite task-appropriate TTL/on-timeout stop, keep lane checkouts and databases isolated, and stop the sandbox when work finishes while verifying provider stop state.

## Rationale

The earlier “prefer existing” / “healthy reuse” wording was easy to read as permission to inspect or adopt whatever stopped sandbox happened to exist. That conflicts with Git-first recovery for most takeovers: a new task normally has no need for a prior task's checkout, credentials, caches, database or agent state, and accidental reuse increases contamination and duplicate-writer risk. A fresh machine is the safer default; same-task reuse remains useful for continuation and parallel lanes.

## Scope

This decision changes only the default freshness of engineering Docker Cloud Sandboxes. It does not change Medium minimum sizing, parallel lane planning, replace-first recovery, local-first acceptance, protected CI, customer cloud-computer tiers, production resources, or budget authorization. Historical evidence and the non-conflicting parts of earlier decisions remain unchanged.
