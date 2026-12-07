---
id_prefix: risk
verify: true
skip_when: no DB schema/migration, no schemaless persisted payload, no workflow/cron/daemon payload, no env/config dependency, no outbound sender, no prompt/tool-description text, no shared API/high-frequency surface, and single obvious PR purpose
---

# Release Risk

Assess recovery cost and blast radius if code that looks right fails after deploy. Every finding must name a concrete rollback, migration, or operational consequence — broad reach alone is not a defect.

## Quick checklist

- **Postgres & Drizzle migrations (`drizzle/`)**: destructive drops/renames, `NOT NULL` / `UNIQUE` constraints on populated tables without expand-contract backfill, migration-order collisions (`scripts/check-migrations.mjs`), or dev-cycle migration residue (creating and modifying the same table across uncommitted/fixup migrations).
- **Schemaless persisted shapes**: changes to JSONB columns, cached session/run payloads, daemon state files, or client storage where older code cannot read newly written shapes (or new code crashes on historical rows).
- **Deploy-moment in-flight state**: queued coordinator wakes, active `@workflow` / daemon runs, or Cloudflare cron workers failing on mid-flight payloads during rolling deploy, or bulk writes fanning out irreversible outbound emails/webhooks/Stripe calls.
- **Prompt & tool-description surfaces**: changes to system prompts, tool schemas, or context assembly that alter agent behavior without scripted evals/tests or proportionate rollout guardrails (`2026-11-20-1855`).
- **Rollout & rollback granularity**: high-blast-radius runtime behavior change with no scoped release flag when staged rollout is justified (`docs/engineering/HANDBOOK.md#stage-5-progressive-release-and-fail-closed-promotion`) — balanced against Mikka's ship-on default (finished safe features ship enabled).
- **PR purity (`2026-11-27-1930-no-batch-prs.md`)**: bundling unrelated independently deployable changes into one batch/integration PR, forcing a single rollback unit.

## Two Output Shapes

- **`issues`**: code/migration diff proves a concrete deploy or rollback hazard.
- **`release_checks`**: safe deploy depends on live production state the repo cannot answer (existing production row shapes, Neon/Cloudflare env vars, in-flight queues). Emitted as `[{"item", "why", "blocks_deploy"}]` and rendered unverified under `Pre-deploy checklist` — never use `release_checks` to park weak code defects.

## Rule sources (deep mode)

- `docs/engineering/HANDBOOK.md#breaking-contracts-and-database-migrations`
- `docs/engineering/HANDBOOK.md#stage-5-progressive-release-and-fail-closed-promotion`
- `docs/dev-workflow.md#6-rule-ids-and-migrations`
- `docs/design/decisions/2026-11-27-1930-no-batch-prs.md`

## How to check

1. Write the concrete rollback sequence for every schema, persisted-payload, workflow, or contract change: what happens if the new release is reverted 10 minutes after deploy?
2. Separate proven code/migration hazards (`issues`) from unknown production state (`release_checks`).
3. Keep ownership sharp: security leaks belong in `security`, missing tests in `logic`, PR metadata in `workflow`.

## Violations

- **P0**: effectively irreversible data loss, billing/financial corruption, auth failure, or incompatible deploy with no recovery window.
- **P1**: recoverable breakage requiring emergency migration, backfill, queue drain, coordinated multi-repo deploy, or costly PR split/revert.
- **P2**: minor rollback-note gap, migration churn, or small PR-purity cleanup.

## Not violations

- Additive, backward-compatible migrations with safe defaults and clean rollback.
- Small, verifiable, cheap-to-revert changes shipping enabled without a flag (Mikka ship-on rule).
- Properly declared env vars in `lib/env/` with fail-loud validation or safe defaults.
