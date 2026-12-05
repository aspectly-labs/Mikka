# Parallel-first engineering with Medium Docker Cloud Sandboxes

- Date: 2026-11-28
- **Status:** Accepted; cross-task reuse preference superseded in part by [fresh Medium sandbox for new tasks](2026-12-05-0346-fresh-medium-sandbox-for-new-tasks.md)
- Source: Alex, 2026-11-28, request to update the engineering rules for multiple parallel Medium sandboxes during #3484.
- Extends: [Medium-first engineering sandbox sizing](2026-11-28-2021-docker-engineering-medium-default.md); the starting tier and existing constraints remain in force.
- Rule: [Engineering Handbook — Local-first development discipline](../../engineering/HANDBOOK.md#local-first-development-discipline), [Development workflow — Parallel work and stalls](../../dev-workflow.md#9-parallel-work-and-stalls).

## Decision

Plan dependency-aware independent lanes before expensive work. When multiple released Medium sandboxes are available within the existing authorized budget, use them concurrently rather than queue independent work behind a busy sandbox. Starting allocation guide: one Medium for a small code change, two for independent build/static and database/runtime lanes of a substantial backend change, and three to four for a multi-domain Epic when enough independent work exists; dynamically shrink or expand within existing limits. These are planning defaults, not a minimum purchase or a reason to duplicate work. A single non-shardable workload that exceeds Medium resources can use Large on measured need. Keep each lane's checkout, DB, ports, receipts and ownership isolated; for one candidate use the same exact SHA and compatible pinned inputs, reconcile all required results before Ready, and rerun affected work when inputs change. Preserve dependency ordering and all required gates; never parallel-push the same branch or share mutable DB fixtures. If one environment is blocked, continue unaffected lanes and report the blocker; do not start extra machines merely to retry a common network failure. Stop each sandbox promptly and verify stopped status.

## Rationale and scope

Subagent concurrency alone does not provide independent compute. Separate execution capacity can reduce wall-clock waiting and contention, but cannot accelerate an indivisible build or fix a shared DNS/provider outage. Reuse existing authorized resources, do not create paid commitments or reserve idle capacity. Applies to engineering work in all three repositories, not customer cloud-computer sizes, production or CI runner configuration. Pure documentation changes remain outside product runtime acceptance; this decision does not alter protected checks.
