---
id_prefix: design
verify: true
skip_when: human-prose docs/lockfile-only diff
---

# Business Logic & Mikka Domain Design

Evaluate whether the implementation honors Mikka's product domain model, uses frameworks/platforms natively, and matches solution weight to the problem. Pure bugs belong in `logic`; duplicate repo helpers belong in `reuse-architecture`.

## Quick checklist

- **Mikka domain invariants (`docs/design/glossary.md`)**:
  - Run settings belong to **Environment** (`workspace_environments`), never a Project.
  - Bots follow the Captain model without Promote/Demote.
  - Creating a task records it only; assigning a Bot wakes execution.
  - Task states are workspace-defined; `Needs you` / `Waiting` are derived run states.
  - Thread root run ID, task ID, and execution run ID remain distinct (never conflate `conversation` table family with run IDs).
- **No permission approvals or consent asks (hard invariant)**: never introduce permission questions, Allow/Ask/Deny cards, remembered-approval tables, or device/screen consent prompts (`docs/design/decisions/2026-11-27-1615-no-permission-approvals.md`, `docs/design/decisions/2026-11-27-1720-no-consent-asks.md`). Every agent route runs with full access; only the workspace computer-use Block setting stays.
- **Ship-on & release flags discipline**: finished features ship enabled; feature flags exist only for paid compute/model cost, kill switches, explicit Alex decisions, or staged rollout of a risky change (`docs/engineering/HANDBOOK.md#stage-5-progressive-release-and-fail-closed-promotion`, `scripts/feature-flags-policy.mjs`). Migrate schema rather than disabling features.
- **Platform/framework misuse & self-inflicted complexity**: fighting Drizzle, Postgres 17, Cloudflare Workers, Hono/Node, Better Auth, Stripe, Composio, or E2B instead of using documented native features.
- **Solution-weight mismatch**: inventing a new abstraction layer, queue, or config engine for a narrow requirement — or conversely applying a brittle hack to billing, auth, or run-lifecycle paths.

## Rule sources (deep mode)

- `AGENTS.md` (Core engineering invariants)
- `docs/design/glossary.md`
- `docs/design/decisions/2026-11-27-1615-no-permission-approvals.md`
- `docs/design/decisions/2026-11-27-1720-no-consent-asks.md`
- `docs/engineering/HANDBOOK.md`

## How to check

1. Map every entity, state transition, and flag introduced by the diff against `docs/design/glossary.md` and active ADRs.
2. Check whether any added approval/consent gate violates `2026-11-27-1615` or `2026-11-27-1720`.
3. For any custom infrastructure (billing math, retry queue, auth glue), verify against official docs whether Stripe, Drizzle, Postgres, Better Auth, or Cloudflare Workers handles it natively.
4. Check whether solution weight aligns with the scope summary's requirement and lifespan; cite a concrete `rule_source` for every finding.

## Violations

- Code violates a Mikka domain invariant or re-introduces permission approvals / consent prompts.
- Finished capability hidden behind an unjustified flag or feature disabled instead of migrated.
- Custom machinery duplicating a native platform/framework capability (cite doc) or disproportionate complexity without stated constraint.

## Not violations

- Questions about *what* work to do, provider logins, or security/isolation/secret boundaries (those stay; they are not permission approvals).
- Straightforward implementations matching the codebase's existing bar.
- Complexity with an explicit, documented technical constraint in the code or PR.
