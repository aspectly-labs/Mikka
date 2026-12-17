# Implementation Plan: [FEATURE]

**Branch**: `[###-feature-name]` | **Date**: [DATE] | **Spec**: [link]

**Input**: Feature specification from `/specs/[###-feature-name]/spec.md`

**Note**: This template is filled in by the `/speckit-plan` command (resolved from `.specify/templates/overrides/plan-template.md`); its definition describes the execution workflow.

## Summary

[Extract from feature spec: primary requirement + technical approach from research]

## Technical Context

<!--
  ACTION REQUIRED: Replace the content in this section with the technical details
  for the project. The structure here is presented in advisory capacity to guide
  the iteration process.
-->

**Language/Version**: [e.g., TypeScript 5.x / Node.js 22 or NEEDS CLARIFICATION]

**Primary Dependencies**: [e.g., Drizzle ORM, Zod, Nitro/H3, AI SDK or NEEDS CLARIFICATION]

**Storage**: [if applicable, e.g., PostgreSQL 17 (Drizzle), files or N/A]

**Testing**: [e.g., `node --test`, Playwright + PG17 E2E, `oxlint`, `knip` or NEEDS CLARIFICATION]

**Target Platform**: [e.g., Cloud Linux / Cloudflare Workers / Electron main / Daemon CLI or NEEDS CLARIFICATION]

**Project Type**: [e.g., api-route/package/daemon/cli/workflow/migration or NEEDS CLARIFICATION]

**Performance Goals**: [domain-specific, e.g., <200ms p95, zero new polling or NEEDS CLARIFICATION]

**Constraints**: [domain-specific, e.g., Mac boundary, zero public UI, five-tier truth or NEEDS CLARIFICATION]

**Scale/Scope**: [domain-specific, e.g., 200-600 effective lines vertical slice or NEEDS CLARIFICATION]

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design. Governed by `.specify/memory/constitution.md`.*

- [ ] **Principle I — Adopt & Reuse Over Hand-Rolling**: Reuse & Existing Library Audit table completed below; zero hand-rolled replacements for capabilities covered by repository primitives or mature libraries.
- [ ] **Principle II — Repo Boundaries**: Zero UI in `aspectly-labs/Mikka`, zero competitor source/filenames, zero private cloud credentials.
- [ ] **Principle III — Domain Model**: Fits `Bot` / `Thread` / `Environment` (+ `Task` / `Automation` / `PR` / `Artifact`) without inventing parallel concepts.
- [ ] **Principle IV — Pit-of-Success Primitives & T1–T5**: Uses `defineRoute`, `MikkaErrorContract`, `jsonb-predicates`, `lib/live/*` (zero new polling), `lib/env/*`, and `lib/tracing/sanitize.ts`.
- [ ] **Principle V — Autonomous Execution & Security**: Zero permission/consent prompts; personal MCP non-shareable; personal vs. workspace model keys isolated.
- [ ] **Principle VI & VII — Verification & Delivery**: Scripted model acceptance (`2026-11-20-1855`), Mac boundary respected, vertical slice (`200-600` LOC) wired to callers + tests, constitution-only spec retirement planned.

## Reuse & Existing Library Audit & 8-Point Technical Research Evidence (MANDATORY)

> **HARD GATE (Constitution Principle I — Adopt / Reuse Over Hand-Rolling):**
> Before writing any code, list every capability required by this feature and audit BOTH (1) existing repository primitives (`packages/`, `lib/`, `shared/`, `lib/primitives/*`) AND (2) mature industry libraries/frameworks.
> **Plans missing this table, the 8-point research evidence below, or proposing hand-rolled replacements for covered capabilities MUST be rejected in review.**

| Capability / Problem | Existing Repo Primitive (`packages/` / `lib/` / `shared/`) | Mature External Library / Framework | Decision (`Reuse` / `Adopt` / `Extend` / `Custom`) | Justification (Required if `Custom`: concrete gap why reuse/adoption is infeasible) |
|----------------------|------------------------------------------------------------|-------------------------------------|----------------------------------------------------|-----------------------------------------------------------------------------------|
| [e.g., API route auth & workspace guard] | `lib/primitives/define-route.ts` (`defineRoute`) | N/A (repo primitive) | `Reuse` | Canonical route guard primitive |
| [e.g., Schema validation] | `packages/protocol` | `zod` | `Adopt` | Standard workspace schema validator |
| [Capability 3] | [Searched paths or `None`] | [Evaluated packages or `None`] | [`Reuse` / `Adopt` / `Extend` / `Custom`] | [Why this choice; if `Custom`, prove no existing primitive/library fits] |

### Mandatory 8-Point Technical Research Evidence

1. **Internal Reuse Survey**: [Existing modules, primitives, services, and shared packages inspected in `packages/`, `lib/`, `shared/`]
2. **External Mature Solutions Survey**: [Evaluated open-source libraries, frameworks, or managed services]
3. **Industry Reference**: [Behavioral conclusions from leading products — *public `aspectly-labs/Mikka` strictly obeys `scripts/no-competitor-source.test.mjs`: state conclusions only; never cite competitor filenames, bundle names, offsets, or source excerpts*]
4. **Build vs. Buy vs. Adopt Comparison**: [Tradeoff matrix proving why `Reuse` / `Adopt` / `Extend` / `Custom` was chosen]
5. **Architectural Soundness**: [Entity relationships (`Bot` / `Thread` / `Environment` + auxiliary objects), module boundaries, and single data ownership]
6. **Deviation from Industry Conventions**: [Explicit justification for any intentional deviation, or `None`]
7. **Executable Anti-Regression Constraints**: [Tier 3 automated tests, lint rules, schema constraints, or static guards preventing architectural drift]
8. **Legacy Migration & Compatibility Shim Exit Conditions**: [Expand–Migrate–Contract plan, R4 shim owner & retirement condition, and R7 deletion checklist — or `N/A — no legacy shim`]

## Four-Fold Contract & External Architecture Approval Gate (MANDATORY)

> **HARD GATE (Decision Authority & Phase 2 Architecture Gate):**
> Full flow: `Specify → Clarify → Plan → Checklist → Tasks → Analyze → Architecture Approval Gate (external control: CODEOWNERS / independent reviewer / orchestrator; NO self-approval) → Implement → Converge → Review → CI → Merge → Retire`.
> `Clarify`, `Checklist`, and `Analyze` are optional for routine local bug fixes, and **mandatory** for any major architectural change.

**Decision Tier**: [`Agent Autonomous` | `Architecture Review / ADR Required` — link ADR/Issue if required]

- [ ] **1. TypeScript Strict Types / Discriminated Unions**: Illegal states are unrepresentable at compile time (no loose `string`/`any` escape hatches for state machines or protocol shapes).
- [ ] **2. Zod Runtime Validation**: Every external boundary (API request/response, webhook, IPC, env/config) validates payloads with canonical Zod schemas.
- [ ] **3. PostgreSQL Schema Constraints (if DB-touched)**: Enforced in Drizzle/PostgreSQL via `NOT NULL`, foreign keys, unique indexes, and `CHECK` constraints (or explicitly `N/A — no DB schema impact`).
- [ ] **4. Illegal-State Rejection Tests**: Automated unit/integration/DB tests explicitly prove invalid inputs, unauthorized actors, and forbidden state transitions fail closed.
- [ ] **5. `/speckit-checklist` & `/speckit-analyze` Gate Passed**: Cross-artifact consistency (`spec.md` ↔ `plan.md` ↔ `tasks.md` ↔ `.specify/memory/constitution.md`) reports zero unresolved Constitution/Architecture blockers (mandatory for major architectural changes).
- [ ] **6. External Independent Approval Gate**: Approved via external control (`CODEOWNERS` / independent reviewer / orchestrator — implementing agent MUST NOT self-approve) before entering `/speckit-implement`.
- [ ] **7. Four-Phase Isolation Confirmed**: Research (read-only) → Architecture Gate → Implement (isolated worktree) → Independent Review (read-only separate reviewer).

## Project Structure

### Documentation (this feature — ephemeral under constitution-only mode)

```text
specs/[###-feature]/
├── plan.md              # This file (/speckit-plan command output; retired after merge)
├── research.md          # Phase 0 output (/speckit-plan command)
├── data-model.md        # Phase 1 output (/speckit-plan command)
├── quickstart.md        # Phase 1 output (/speckit-plan command)
├── contracts/           # Phase 1 output (/speckit-plan command)
└── tasks.md             # Phase 2 output (/speckit-tasks command - NOT created by /speckit-plan)
```

*Enduring knowledge retirement target (required before merge)*: [Name the Tier 1 doc, Tier 2 ADR (`docs/design/decisions/`), or Tier 3 test/guard that preserves lasting decisions once `specs/[###-feature]/` is retired.]

### Source Code (repository root)
<!--
  ACTION REQUIRED: Replace the placeholder tree below with the concrete layout
  for this feature. Expand with real paths in aspectly-labs/Mikka
  (e.g., apps/api/, lib/, packages/, drizzle/, scripts/, tests/).
-->

```text
apps/api/                # Nitro/H3 API routes & runtime
lib/                     # Domain logic & Pit-of-Success primitives (lib/primitives/, lib/env/, lib/live/)
packages/                # Shared packages (@mikka/protocol, daemon, cli, etc.)
drizzle/                 # PostgreSQL 17 schema & migrations
scripts/                 # Tier 3 static guards & policy checks
tests/                   # Unit, integration, and PG17/Playwright E2E tests
```

**Structure Decision**: [Document the selected paths and reference the real directories captured above]

## Complexity Tracking

> **Fill ONLY if Constitution Check has violations that must be justified**

| Violation | Why Needed | Simpler Alternative Rejected Because |
|-----------|------------|-------------------------------------|
| [e.g., New package] | [current need] | [why existing package/primitive insufficient] |
