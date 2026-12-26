# Mikka Constitution

> Single source of truth for Spec-Driven Development (Spec Kit) in `aspectly-labs/Mikka`.
> Grounded in [`AGENTS.md`](../../AGENTS.md), [`docs/engineering/HANDBOOK.md`](../../docs/engineering/HANDBOOK.md), active Tier 2 ADRs (`docs/design/decisions/`), and Tier 3 CI policy gates.

## Core Principles

### I. Adopt & Reuse Over Hand-Rolling (NON-NEGOTIABLE)

Before writing any code, contributors and agents MUST audit two sources in order:
1. **Existing repository primitives**: `packages/`, `lib/`, `shared/`, `lib/primitives/*`, `lib/env/*`, `lib/live/*`, and `lib/tracing/*` (indexed in [`docs/architecture/primitives.md`](../../docs/architecture/primitives.md)).
2. **Mature, established libraries and frameworks**: existing workspace dependencies and standard ecosystem packages (e.g., Drizzle ORM, Zod, Nitro/H3, AI SDK, Spec Kit, Mergify, `oxlint`, `knip`, Playwright).

- Where an existing repository primitive or mature library already covers the capability, **hand-rolling a replacement implementation is strictly prohibited**.
- Every `/speckit-plan` MUST complete the mandatory **Reuse & Existing Library Audit** table defined in `.specify/templates/overrides/plan-template.md`.
- Any plan or PR that omits the audit table or hand-rolls a capability already covered by a repository primitive or mature library MUST be rejected in review.
- Custom implementation is permitted only when the audit table explicitly documents the concrete gap in existing primitives/libraries and why adopting or extending them is infeasible.

### II. Three-Tier Authority, Anti-Ossification & Repository Boundaries

When sources conflict, the higher tier wins ([`docs/engineering/HANDBOOK.md`](../../docs/engineering/HANDBOOK.md#three-tier-documentation-architecture)):
1. Alex's latest explicit approved decision.
2. Tier 3 executable primitives and CI policy gates (`scripts/*`, `pnpm lint`, `pnpm docs:check`).
3. Tier 1 Living Standards (`AGENTS.md`, `docs/engineering/HANDBOOK.md`, `docs/design/glossary.md`, `docs/architecture/primitives.md`, `docs/architecture/five-tier-truth.md`, `docs/operations/build-source-of-truth.md`).
4. Verified current `main` implementation.
5. Tier 2 dated ADRs (`docs/design/decisions/` — immutable historical provenance; edit only a superseded ADR's top `Status:` header; never touch frozen `docs/design/decisions.md`).

**Anti-Historical-Error Ossification (NON-NEGOTIABLE):** Never codify legacy defects as permanent policy. Every architectural statement MUST distinguish three categories:
- **Approved Principles**: enduring invariants ratified into `.specify/memory/constitution.md` and Tier 1 Living Standards.
- **Confirmed Target Architecture**: approved designs referenced by formal ADR (e.g., [`2026-12-06-1325`](../../docs/design/decisions/2026-12-06-1325-product-architecture-subtraction.md) 3-core-object model).
- **Legacy Architecture & Compatibility Shims Under Remediation**: transitional code or R4 shims being retired — **strictly forbidden** from being treated or maintained as permanent standards; zero new callers may depend on them (R6) and they must be deleted upon migration completion (R7).

Strict repository ownership boundaries MUST be preserved:
- **`aspectly-labs/Mikka` (public)**: product engine, Node API (`apps/api`), Eve, Task runtime, `drizzle/` migrations, `@mikka/protocol`, CLI, `packages/daemon`, and public build/CI orchestration. **Zero UI** (`scripts/no-public-ui.test.mjs`), **zero private cloud credentials/issuers** (`scripts/cloud-boundary-policy.mjs`), and **zero competitor file names, bundle names, offsets, or source quotes** (`scripts/no-competitor-source.test.mjs`).
- **`aspectly-labs/mikka-hosted-ui` (private)**: all Web/Electron UI, CSS, fonts, hooks, and hosted design docs/research.
- **`aspectly-labs/mikka-cloud` (private)**: release policy, secrets delivery, staging, cutover, and rollback.

### III. Thread-First Domain Model & Architecture Subtraction

Center every design on **3 core objects** (**Bot**, **Thread**, **Environment**) plus **4 auxiliary features** (**Task**, **Automation**, **PR**, **Artifact**) per [`docs/design/glossary.md`](../../docs/design/glossary.md) and ADR [`2026-12-06-1325`](../../docs/design/decisions/2026-12-06-1325-product-architecture-subtraction.md):
- Mikka is **Thread-first**: Threads run independently and own `Run`s (`run.thread_id`); `Task` is an optional planning/board tool; legacy `Project` is retired in favor of `Environment` (`workspace_environments`); `Run` (`agent_runs`) is internal-only.
- Before adding any feature, confirm whether existing `Bot`, `Thread`, and `Environment` can carry it; if yes, never invent a new concept or parallel execution system.
- Evolve architecture via **Expand–Migrate–Contract (R1–R8)** (`HANDBOOK.md`): every temporary shim requires an explicit owner and retirement condition (R4), zero new callers may depend on retired paths (R6), and replacements are incomplete until old code, flags, and baselines are deleted (R7).
- Follow canonical Chinese terminology (`线程`, `Bot 聊天`, `群聊`; never `会话` or "Conversation"; `pnpm i18n:check`).

### IV. Pit-of-Success Primitives & Five-Tier Truth

Build inside Mikka's executable primitive layers rather than ad-hoc helpers:
- **Route guards**: `lib/primitives/define-route.ts` (`defineRoute`) with explicit `auth`, `origin`, `workspace`, and `write` declarations (`scripts/route-guard-policy.mjs`).
- **Errors**: `lib/primitives/error-contract.ts` (`MikkaErrorContract`), preserving `{ cause: error }`, `CodedError`, localized `RunErrors.*`, and zero stack/secret leakage (`scripts/error-cause-policy.mjs`).
- **Conversation & thread protocol**: `lib/conversation-directory-input.ts`, `lib/issue-run-conversation.ts`, `lib/subagent-run-read.ts`.
- **SQL & JSONB safety**: typed Drizzle helpers in `lib/primitives/jsonb-predicates.ts` (`scripts/sql-safety-policy.mjs`); migrate schema rather than disabling features.
- **Live updates**: push via `lib/live/*` — zero new polling (`scripts/polling-policy.mjs`) and non-increasing `tests/idle-request-budget.json`.
- **Five-tier truth ([`docs/architecture/five-tier-truth.md`](../../docs/architecture/five-tier-truth.md))**: keep T1–T5 separated — zero raw `process.env` outside `lib/env/`, zero hardcoded hosts, model IDs, plan-name branches, or business literals in `messages/*.json`.
- **Tracing**: allowlist any new attributes in `lib/tracing/sanitize.ts`.

### V. Autonomous Execution & Security Boundaries

- **No permission approvals or consent asks** ([`2026-11-27-1615`](../../docs/design/decisions/2026-11-27-1615-no-permission-approvals.md), [`2026-11-27-1720`](../../docs/design/decisions/2026-11-27-1720-no-consent-asks.md)): agents run with full authorized access once the user has spoken; never add Allow/Ask/Deny approval cards, approval policies, remembered-approval paths, or consent prompts. Keep workspace computer-use Block settings, logins, and security boundaries intact.
- **Personal MCP servers are not shareable** ([`2026-11-27-1700`](../../docs/design/decisions/2026-11-27-1700-personal-mcp-not-shareable.md)): a person's MCP server serves only threads they started; never add share-to-workspace paths or grant tables.
- **Model keys are personal or workspace-scoped** ([`2026-11-27-1740`](../../docs/design/decisions/2026-11-27-1740-model-keys-personal-or-workspace.md)): never share or move keys between personal and workspace scopes; no grant tables for model keys.
- **Secret hygiene**: keep secrets in secret managers/workload delivery; never commit, write locally, or print secrets.

### VI. Verification, Scripted Acceptance & Mac Boundary

- **Escalation ladder**: escalate recurring defects up `structure > lint > rule > style` on their second recurrence instead of adding prose reminders.
- **Scripted model acceptance** ([`2026-11-20-1855`](../../docs/design/decisions/2026-11-20-1855-scripted-model-acceptance.md)): keep admission, auth, tools, daemon, and PG17 real, mocking only the LiteLLM HTTP boundary. Never send live model prompts from dev acceptance, CI, local-loop, or nightly jobs.
- **Mac boundary**: run dev servers, databases, `pnpm build`, `pnpm typecheck`, PG17/daemon suites, and production-build screenshots in cloud Linux (`pnpm local:plan`, `pnpm local:check`, `pnpm local:ready`) or CI — **never on the developer's Mac**. Lightweight source-only checks (`node --test`, `pnpm docs:check`, `oxlint`) are permitted locally.

### VII. Vertical Slices, Mergify-Only Merging & No Batch PRs

- **Cohesive vertical slices**: target `200–600` effective lines (`size/M`) wired to real production callers and tests; no standalone unwired files (`knip`, `scripts/ci/pr-size-policy.mjs`).
- **Ship enabled**: release finished features enabled; restrict feature flags to paid compute/model cost, kill switches, explicit Alex decisions, or staged rollouts of risky changes.
- **Single-change PRs & Mergify-only merging** ([`2026-11-27-1930`](../../docs/design/decisions/2026-11-27-1930-no-batch-prs.md), [`2026-11-29-1700`](../../docs/design/decisions/2026-11-29-1700-merge-only-via-mergify-queue.md)): every PR targets `main` with one cohesive change and merges exclusively via `@Mergifyio queue` using normal merge commits (never squash, rebase, force push, direct push to `main`, or `gh pr merge`).

## Decision Authority & 4-Phase Isolation

### Decision Authority Matrix

Every change MUST be classified before planning or coding:

| Tier | Scope | Authority | Required Evidence |
|------|-------|-----------|-------------------|
| **Agent Autonomous** | Local bug fixes, reusing existing primitives/components, implementing features strictly within an already-approved architecture, adding/tightening tests and static guards | Agent may design, implement, and submit PR directly | Passing `/speckit-plan` Reuse Audit + CI gates |
| **Architecture Review / ADR Required** | Creating a new core entity, changing entity relationships, adding/modifying state-machine semantics, custom-building a capability covered by a mature library/primitive, changing public API/protocol contracts, adding a compatibility shim (R4), or creating a new subsystem | Requires explicit Architecture Gate approval / dated ADR (`docs/design/decisions/`) and owner sign-off (`@alexj11324`) | Approved ADR/spec + Reuse Audit + Four-Fold Contract checklist + passing `/speckit-analyze` gate before `/speckit-implement` |

### Four-Phase Permission Isolation & Delivery Workflow

Execute every non-trivial change across four isolated permission phases:
1. **Research (Read-Only)**: Inspect codebase primitives, dependencies, ADRs, and runtime evidence without modifying tracked files.
2. **Architecture Gate (Spec & External Approval)**: Author spec/plan/checklist/tasks, pass `/speckit-analyze`, and obtain **external independent approval** (via `CODEOWNERS` / independent reviewer / orchestrator — the implementing agent MUST NEVER self-approve).
3. **Implement (Isolated Worktree Write)**: Implement in a dedicated git worktree/branch (`chore/*`, `feat/*`, `fix/*`, `refactor/*`), wired to real callers and tests.
4. **Independent Review (Read-Only Verification)**: A separate reviewer agent (never the author) verifies Spec + Standards + Reuse compliance and CI checks before `@Mergifyio queue`.

**Full Spec Kit Delivery Flow (11 Steps + Merge & Retire):**
`Specify` → `Clarify` → `Plan` → `Checklist` → `Tasks` → `Analyze` → **Architecture Approval Gate (external control; no self-approval)** → `Implement` → `Converge` → `Review` → `CI` → `Merge` → `Retire`

- **Optional vs. Mandatory Gates**: `/speckit-clarify`, `/speckit-checklist`, and `/speckit-analyze` are optional for routine local bug fixes or minor scoped adjustments, and **mandatory** for any change touching a major architectural decision (new core entity, entity relationship change, new framework/infrastructure, public API/protocol contract change, new subsystem, or new long-lived compatibility shim).

## Spec Aging & Retention Matrix (Constitution-Only Mode)

`aspectly-labs/Mikka` operates under Spec Kit's **constitution-only** persistence model (`/specs/` is gitignored in `.gitignore`):

| Artifact Class | Examples | Lifecycle Policy |
|----------------|----------|------------------|
| **Permanently Retained** | `.specify/memory/constitution.md`, `.specify/templates/overrides/`, dated ADRs (`docs/design/decisions/`), API/protocol contracts, core entity relationships, state-machine & business invariants, automated architecture tests & Tier 3 CI guards (`scripts/`) | Version-controlled on `main`; updated in lockstep with code changes |
| **Archived / Retired After Contract Migration** | `specs/*/spec.md`, `specs/*/plan.md`, `specs/*/tasks.md`, `specs/*/research.md` | Working delivery artifacts only; once valuable findings and permanent contracts are promoted into Tier 1–3 docs, ADRs, or automated tests, archive/retire from working tree (never retained on `main`) |

## Governance & Routine Upgrades

- This constitution is subordinate to Alex's explicit decisions and Tier 3 CI gates, and stays synchronized with `AGENTS.md` and `docs/engineering/HANDBOOK.md`.
- Amendments require a reviewed PR updating this file (and any affected Tier 1 document) with `pnpm docs:check` and all relevant static guards passing.
- All `/speckit-plan` and code reviews MUST verify compliance with Core Principles I–VII, especially Principle I (**Adopt & Reuse Over Hand-Rolling**).
- **Routine Spec Kit Upgrades**: use official manifest-driven commands — never edit generated skills manually and never run ad-hoc `specify upgrade`:
  - `specify integration status` (verify clean manifests)
  - `specify integration upgrade claude` and `specify integration upgrade codex` (refresh integration skills while preserving `.specify/templates/overrides/` and `.specify/memory/constitution.md`)
  - `specify self upgrade` (upgrade the CLI binary itself)
  - Reserve `specify init --here --force` strictly for initial setup or necessary recovery, and review the full `git diff` afterward.
- For day-to-day agent routing, progressive disclosure, and branch-specific standards, follow [`AGENTS.md`](../../AGENTS.md).

**Version**: 1.0.0 | **Ratified**: 2026-12-07 | **Last Amended**: 2026-12-07
