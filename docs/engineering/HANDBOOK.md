# Mikka Engineering Handbook

**Audience:** Engineers, designers, and coding agents shipping product, infrastructure, or operational changes across `aspectly-labs/Mikka`, `aspectly-labs/mikka-hosted-ui`, and `aspectly-labs/mikka-cloud`.
**Scope:** Mikka's end-to-end 6-stage Software Development Life Cycle (SDLC) and Three-Tier Documentation Architecture across Web, Electron, API, Eve, Task runtime, CLI, daemon, and Cloudflare operations. [Native iOS development](../design/mobile.md) is paused for this phase.
**Out of scope:** Secret values, account credentials, and private deployment targets (see private `mikka-cloud/AGENTS.md` and `mikka-cloud/docs/operations/README.md`), per-feature product specifications (`docs/design/`), and frozen pre-2026-11-01 history (`docs/design/decisions.md`).

This handbook is the single Living Standard for how Mikka moves work from specification to production and turns every production incident into a permanent mechanical guard. Start at [`AGENTS.md`](../../AGENTS.md) for agent context routing and [`docs/README.md`](../README.md) for the full documentation index.

## Six-stage SDLC at a glance

The following table maps each stage to its required artifact, owning repositories, and enforcing mechanical gates:

| Stage | Objective | Primary spec / template | Owning repositories | Enforcing mechanical gates |
| --- | --- | --- | --- | --- |
| **1. Product & UI Spec** | Define the user job, reference target, 7 interaction states, and copy before coding | [`templates/ui-spec.md`](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/templates/ui-spec.md), [`mikka-hosted-ui/docs/design/design-system.md`](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/design-system.md), [`docs/review-checklist.md`](../review-checklist.md) | `Mikka`, `mikka-hosted-ui` | `scripts/check-i18n.mjs`, `scripts/check-copy.mjs`, `scripts/copy-policy.mjs`, `mikka-hosted-ui/scripts/copy-budget.test.mjs` |
| **2. Architecture & Contracts** | Reuse Pit-of-Success primitives, preserve repo boundaries, and plan zero-downtime compatibility | [`templates/design-doc.md`](templates/design-doc.md), [`docs/architecture/primitives.md`](../architecture/primitives.md) | `Mikka`, `mikka-hosted-ui`, `mikka-cloud` | `scripts/no-public-ui.test.mjs`, `scripts/cloud-boundary-policy.mjs`, `scripts/check-migrations.mjs`, `mikka-hosted-ui/scripts/paid-sources.mjs` |
| **3. Coding Standards & Static Analysis** | Enforce security, SQL safety, UI contracts, and zero patch stacking at commit time | [`AGENTS.md`](../../AGENTS.md), [`mikka-hosted-ui/docs/design/rules.md`](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/rules.md) | `Mikka`, `mikka-hosted-ui` | `pnpm lint:code` (`oxlint`), `scripts/route-guard-policy.mjs`, `scripts/sql-safety-policy.mjs`, `scripts/error-cause-policy.mjs`, `scripts/polling-policy.mjs`, `mikka-hosted-ui/scripts/frontend-best-practices-policy.mjs` |
| **4. Automated Verification & Visual Gates** | Prove behavior with isolated tests, real rendered layouts, pixel diffs, and bundle budgets | [`docs/dev-workflow.md`](../dev-workflow.md), [`docs/acceptance.md`](../acceptance.md) | `Mikka`, `mikka-hosted-ui` | `.github/workflows/ui-policy.yml`, `.github/workflows/app-icon.yml`, `mikka-hosted-ui/.github/workflows/ui-policy.yml`, `mikka-hosted-ui/.github/workflows/pairs-with-public-main.yml`, `mikka-hosted-ui/scripts/bundle-budget.mjs` |
| **5. Progressive Release & Promotion** | Build immutable artifacts once, qualify in staging, and promote fail-closed | [`docs/operations/build-source-of-truth.md`](../operations/build-source-of-truth.md), [`docs/production-smoke.md`](../production-smoke.md) | `Mikka`, `mikka-cloud` | `.github/workflows/cloudflare-api-image.yml`, `.github/workflows/cloudflare-app-deploy.yml`, `mikka-cloud/scripts/verify-hosted-ui-gates.mjs`, `mikka-cloud/operations/primitives/rollout-probe.mjs`, `scripts/ops/production-smoke.mjs` |
| **6. Observability & Blameless COE** | Detect failures without silent gaps and convert every incident into a permanent Stage 1–5 gate | [`templates/coe-postmortem.md`](templates/coe-postmortem.md), [`docs/operations/tracing.md`](../operations/tracing.md) | `Mikka`, `mikka-hosted-ui`, `mikka-cloud` | `lib/tracing/sanitize.ts`, `mikka-hosted-ui/components/mikka/observability/`, `mikka-cloud/cloudflare/ops-scheduler/`, `mikka-cloud/operations/primitives/deep-health.mjs`, `mikka-cloud/.github/workflows/zero-residency-guard.yml` |

---

## Three-tier documentation architecture

Mikka separates active policy, historical provenance, and executable enforcement into three tiers so contributors never confuse an old snapshot with a live rule.

### Tier 1: Living standards and active specifications

Tier 1 documents are the **sole active prose authority**. Update the owning Tier 1 document in the same pull request that changes a product rule, primitive, or release workflow:

- **SDLC & engineering process:** `docs/engineering/HANDBOOK.md` (this document) and [`docs/dev-workflow.md`](../dev-workflow.md).
- **Agent context routers:** [`AGENTS.md`](../../AGENTS.md), `mikka-hosted-ui/AGENTS.md`, and `mikka-cloud/AGENTS.md`.
- **Product & visual standards:** [`mikka-hosted-ui/docs/design/design-system.md`](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/design-system.md), [`docs/design/glossary.md`](../design/glossary.md), [`mikka-hosted-ui/docs/design/rules.md`](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/rules.md), [`mikka-hosted-ui/docs/design/components.md`](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/components.md), [`mikka-hosted-ui/docs/design/copy.md`](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/copy.md), and [`mikka-hosted-ui/docs/design/brand.md`](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/brand.md).
- **Executable architecture & truth standards:** [`docs/architecture/primitives.md`](../architecture/primitives.md), [`docs/architecture/five-tier-truth.md`](../architecture/five-tier-truth.md), and [`docs/architecture/anti-bloat-and-boundaries.md`](../architecture/anti-bloat-and-boundaries.md).
- **Build & release ownership:** [`docs/operations/build-source-of-truth.md`](../operations/build-source-of-truth.md) and [`docs/operations/tracing.md`](../operations/tracing.md).

Keep one source of truth per topic. Link to the owning Tier 1 document rather than restating its rules in a second file.

### Tier 2: Dated architecture decision records (`docs/design/decisions/`)

Every file in [`docs/design/decisions/`](../design/decisions/README.md) records **why** a decision was made on a specific date. Historical ADRs remain immutable provenance:

1. **Preserve history:** Never delete historical ADRs from `docs/design/decisions/` and never modify the frozen pre-2026-11-01 archive in [`docs/design/decisions.md`](../design/decisions.md).
2. **Require an explicit status header:** Every `docs/design/decisions/20*.md` file carries a top-level status header within its first 15 lines:
   - `- **Status:** Accepted`
   - `- **Status:** Superseded by [<successor>](<successor>.md)`
   - `- **Status:** Superseded in part by [<successor>](<successor>.md)`
3. **Update both directions when superseding:** When a later decision replaces an earlier ADR, add the replacement ADR, update the earlier ADR's `Status:` header to link to its successor, and update the affected Tier 1 document in the same pull request.

### Tier 3: Rule-as-code automated gates

Durable engineering rules live in TypeScript contracts and automated CI policy scripts so violations fail closed before merge. When prose and an executable gate disagree, update the stale side in the same pull request rather than bypassing the check.

### Authority precedence

When two sources conflict, the higher row wins:

1. **Alex's latest explicit approved decision**, reflected in Tier 1 documents and current code.
2. **Tier 3 executable primitives and CI policy gates** (compile-time types, static AST policies, layout/visual invariants, release preflight verifiers).
3. **Tier 1 Living Standards** (`HANDBOOK.md`, `mikka-hosted-ui/docs/design/design-system.md`, `glossary.md`, `mikka-hosted-ui/docs/design/rules.md`, `build-source-of-truth.md`).
4. **Verified current `main` implementation.**
5. **Tier 2 dated ADRs** (`docs/design/decisions/` — historical provenance only; a dated ADR never overrides a later Tier 1 standard or Tier 3 gate).

---

## Stage 1: Product and UI specification

Define what the user accomplishes, which visual standard governs the surface, and every edge state before writing UI or cross-cutting feature code.

### Mandatory specification inputs

1. **Choose the template:**
   - Copy [`mikka-hosted-ui/docs/design/templates/ui-spec.md`](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/templates/ui-spec.md) for any Web or Electron UI change.
   - Copy [`docs/engineering/templates/design-doc.md`](templates/design-doc.md) for backend architecture, protocol, database schema, security, or release changes.
   - Use [`mikka-hosted-ui/docs/design/spec-template.md`](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/spec-template.md) for design-only Figma specifications.
2. **Pin a mandatory visual reference before coding UI:** Name either an accepted Figma frame (`zPe5LKycb2XuT1ivCLRw07`, or `12Yn4bNPchBdDvdIb83KER` for brand mark and app icons) or the governing reference product from [`mikka-hosted-ui/docs/design/design-system.md`](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/design-system.md):
   - **ChatGPT / Codex + Claude Code:** chat chrome, transcript typography, composer, inline single-CTA status/quota strips, and flat quiet errors.
   - **Capy (`0.9.2`):** right rail, flat single-level tab bar, sidebar work tree, list pages (Pull Requests, Threads, Tasks), and task detail panel.
   - **Linear:** issue and board semantics not covered above.
   - **Apple Human Interface Guidelines (macOS 26)** govern Electron window chrome on macOS.
   - **Top products over paid blocks (R-90):** each surface matches its top-product reference (ChatGPT / Codex, Claude / Claude Code, Capy, Linear); BoardUI Pro, affectUI, and beUI Pro are raw material edited in place in `mikka-hosted-ui`, and the UI PR cites the reference per surface ([2026-11-27-1409](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/decisions/2026-11-27-1409-top-products-over-paid-blocks.md)).
3. **Specify all seven interaction states (`mikka-hosted-ui/docs/design/design-system.md` §4):** Loading (shape-matched skeleton), Empty (first-use vs. zero-match search with Clear), Error & Recovery (inline recovery preserving user drafts; status re-check for unknown effectful mutations), Pending & double-submit lock, Dirty & destructive guard (dirty forms, one-time secrets, R-102 confirm), Keyboard/Focus/IME/Esc isolation, and Touch/Hover (`@media (hover: hover)`, `>= 44×44px` coarse hit target, `320px` reflow).
4. **Enforce copy density and domain terminology:** Follow R-40 (delete every string whose removal leaves the screen unchanged), [`mikka-hosted-ui/docs/design/copy.md`](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/copy.md) (`C-01`..`C-10`), and [`docs/design/glossary.md`](../design/glossary.md). Chinese UI uses `线程` (never `对话` except `对话框`, never `会话`), `群聊`, `Bot`, `Agent`, `Mikka Cloud`, and `daemon`.
5. **Trace action coverage both ways:** For business actions, verify `command × permission × business transition × promised UI entry` with `.claude/skills/mikka-action-coverage/SKILL.md` and [`docs/review-checklist.md`](../review-checklist.md).

### Stage 1 exit criteria

- Reference Figma frame or reference product screen named explicitly.
- Wide and narrow viewports, Light and Dark themes, and all seven interaction states specified for the active clients.
- Zero unresolved severity 3–4 usability gaps on the user task walkthrough (`docs/review-checklist.md`).

---

## Stage 2: Architecture and contracts

Build inside Mikka's Pit-of-Success primitives so recurring security, SQL, protocol, and UI bugs are impossible by construction rather than caught only in review.

### Repository ownership boundaries

| Repository | Owns | Forbidden content | Guard |
| --- | --- | --- | --- |
| `aspectly-labs/Mikka` (public) | Node API (`apps/api`), Eve, Task runtime, `drizzle/` migrations, `@mikka/protocol`, CLI, `packages/daemon`, public build & CI orchestration | Web/Desktop/Mobile `.tsx`, CSS, fonts, `components/`, `hooks/`, legacy 1.x mobile client tree, `@ui-slot/` imports, paid UI source, private cloud issuers/credentials | `scripts/no-public-ui.test.mjs`, `scripts/cloud-boundary-policy.mjs` |
| `aspectly-labs/mikka-hosted-ui` (private) | Official Web/Electron UI (`core/`, `web/`, `slots/`, `styles/palette.css`, `components/mikka/`), native iOS source (`mobile-next/`), living `/preview/design-system` gallery | Backend API routes, database migrations, production secrets, preview bundles leaking into official builds | `mikka-hosted-ui/scripts/public-build-ownership.test.mjs`, `mikka-hosted-ui/scripts/official-build-excludes-preview.test.mjs` |
| `aspectly-labs/mikka-cloud` (private) | Deployment policy, secret delivery (Infisical OIDC), staging/production promotion, rollback, runtime monitors, ops scheduler | Product application source | `mikka-cloud/scripts/verify-hosted-ui-gates.mjs`, `scripts/ci/private-runner-placement.mjs` |

### Seven-layer backend and cross-repo primitive architecture

Every recurring defect class maps to one executable primitive layer (full path map in [`docs/architecture/primitives.md`](../architecture/primitives.md)):

1. **Design System v2 & restricted UI primitives:** `mikka-hosted-ui/docs/design/design-system.md`, `mikka-hosted-ui/styles/palette.css`, `ChatStatusStrip`, `TakeoverCard`, `AlertRow`, `WhyDisabled`, and `mikka-hosted-ui/components/mikka/list-page/` (`CapyListPage`).
2. **Unified error and quota recovery:** `lib/primitives/error-contract.ts` (`MikkaErrorContract`) normalizes refusals, quota/rate limits, model unavailability, auth/Turnstile errors, and run failures with at most one typed `primaryAction` CTA and zero stack or secret leakage.
3. **Unified API route guards:** `lib/primitives/define-route.ts` (`defineRoute(spec, handler)`) requires explicit `auth`, `origin` (including native `mikka://` mobile clients), `workspace`, and `write` declarations, maps `WorkspaceError` to canonical `403`/`409` JSON (never unhandled `500`), and enforces PAT `tokenWorkspace` fencing.
4. **Unified conversation, thread, and subagent protocol:** `lib/primitives/conversation-protocol.ts` normalizes `bot:`, `group:`, `thread:`, and `subagent:` IDs, shells, turns, and cursors across the backend and its clients, enforcing `readOnly: true` and `canReply: false` on subagent shells at compile time.
5. **Safe SQL and JSONB projections:** `lib/primitives/jsonb-predicates.ts` provides typed Drizzle JSONB helpers (`jsonbFlagIsTrue`, `jsonbFlagIsNotTrue`, `jsonbUnsetOrFalse`, `jsonbText`, `jsonbSafeInt`, `jsonbSafeUuid`) so queries never throw PostgreSQL `500` errors on unguarded `->>'...'::boolean` or scalar casts.
6. **Ops release, probe, registry, and deep health:** `mikka-cloud/operations/primitives/{rollout-probe,world-release-registry,deep-health}.mjs` govern deployment convergence, Cloudflare container-cap pruning, and composite readiness checks.
7. **Rule-as-code verification:** `scripts/engineering-handbook.test.mjs` and `scripts/rule-as-code-audit.mjs` verify that active architecture maps, ADR status headers, frozen snapshots, and documentation links stay aligned with code on disk.

### Frontend one-version rule and zero patch-on-patch

- **One shared primitive per surface grammar:** Reuse `CapyListPage` (`mikka-hosted-ui/components/mikka/list-page/`) for Pull Requests, Threads, and Tasks directories, `ChatBottomSlotProvider` + `ChatStatusStrip` + `TakeoverCard` for chat overlays, and `@hosted/core/components/icons` for Mikka UI icons. Do not build per-page toolbars or import duplicate icon/primitive libraries (`@remixicon/react`, `react-aria-components`, raw `lucide-react` outside task status glyphs).
- **Replace, never stack patches:** Never stack a second CSS override layer or `z-`/`zz-` patch on top of an existing paid-block override (`mikka-hosted-ui/patches/*.patch`). Either consolidate into one authoritative rule or extract Mikka-owned chrome into `mikka-hosted-ui/components/mikka/` through a single minimal structural render-slot prop. Per-target patch counts may only decrease, never increase.
- **Decouple UI view models from dispatch projections:** Project full user-owned catalogues (models, credentials, tasks) directly rather than inferring UI rows or sort order from filtered backend scheduling candidates ([2026-11-22-2205](../design/decisions/2026-11-22-2205-headless-public-engine-and-ui-decoupling.md)).

### Breaking contracts and database migrations

- **Three-step breaking API changes (`packages/protocol/src/version.ts`):**
  1. Ship readers accepting both old and new shapes and sending the next `HOSTED_API_VERSION`; retain old keys on servers and add an immutable old-caller regression test.
  2. Release compatible readers for the active installed clients (Electron, CLI, and daemon) from that reader commit or a descendant and record each immutable release receipt. Verify the wire contract for already released iOS installations with immutable old-caller fixtures in server-side protocol tests.
  3. Remove the old shape and raise `HOSTED_API_FLOOR` in a later PR only after the retained clients' compatibility is accounted for. Preserve compatibility for already released iOS installations during the pause. Clients below the new floor receive HTTP `426` `update_required` while `/api/version` stays readable.
- **Expand-backfill-contract migrations:** Generate timestamps with `pnpm migration:new MIGRATION_NAME` under `drizzle/` (`YYYYMMDDHHMMSS_<name>.sql`), add tables/columns and compatible code first, backfill, and contract in a separate later PR with a reviewed `-- migrate: contract #<issue> <evidence>` header (`scripts/check-migrations.mjs`). Executed SQL files are immutable forever.

### Architecture evolution policy (R1–R8)

Mikka evolves by replacing redundant layers cleanly rather than accumulating parallel implementations or permanent shims. Apply R1–R8 alongside [Three-tier documentation architecture](#three-tier-documentation-architecture) and [Breaking contracts and database migrations](#breaking-contracts-and-database-migrations):

1. **R1 — One canonical owner per capability:** Never leave two active systems, routers, or surfaces solving the same job indefinitely. Name the single target owner and the retired path explicitly.
2. **R2 — Expand–Migrate–Contract:** Execute breaking schema, wire, and runtime transitions in three bounded stages: additive **Expand**, verified backfill and consumer **Migrate**, and **Contract** deletion of the old path once retirement criteria hold.
3. **R3 — Graded compatibility:** Match compatibility rigor to the real blast radius in the matrix below instead of applying either blanket freezes or reckless breakage.
4. **R4 — Compatibility with expiry:** Every temporary compatibility shim, dual-read, or fallback must declare its owner, reason, concrete retirement condition, and deletion verification target; never treat a temporary shim as permanent policy.
5. **R5 — Simplify layers without dropping approved product capabilities:** Architecture subtraction removes redundant wrappers, legacy routers, and dead concepts while preserving Alex-approved product paths (including connected model subscriptions, which remain a standard supported capability).
6. **R6 — No new legacy dependencies:** Once a module, concept, or contract is marked retired or in contraction, zero new callers may import or build on it; enforce mechanically via static/lint gates.
7. **R7 — Complete retirement:** A replacement is complete only after the retired code, flags, shims, unused exports, and stale baseline entries are deleted and CI is green.
8. **R8 — Product decision protection:** Agents must never infer or expand unapproved product rules, nor add repo-wide checks or bans for unconfirmed inferences. Codify and gate only Alex's explicit approved decisions, Tier 1 standards, and Tier 3 gates.

#### Graded compatibility matrix

| Surface / Asset | Compatibility policy | Allowed transition |
| --- | --- | --- |
| **Unreleased features & internal experiments** | No backward compatibility required | Replace or delete directly in one PR |
| **Internal modules & private helpers** | Single-owner refactor; no long-lived shims | Refactor callers in place or use bounded shrink-only ledger |
| **Database schemas (`drizzle/`)** | Strictly zero-downtime Expand–Migrate–Contract | Additive migration → backfill + dual-safe readers → reviewed `-- migrate: contract` PR |
| **Web frontend** | Atomic deploy with matching backend compatibility | Expand backend first → cut Web over → remove old Web path |
| **Installed clients (Desktop, CLI, Daemon; iOS paused)** | Floor-gated compatibility across released builds | Ship compatible readers first → verify release floor → retire old wire shape (`HOSTED_API_FLOOR`) |
| **Public APIs & versioned RPC contracts** | Frozen producer contracts (`HOSTED_API_VERSION` / `HOSTED_API_FLOOR`) | Additive fields/versions → deprecation window + old-caller tests → floor bump |
| **User data & exports** | Zero silent loss or corruption | Read-compatible migration or deterministic backfill before contracting storage |
| **Audit logs & billing / credit ledgers** | Append-only financial & compliance integrity | Never rewrite or backfill historical ledger semantics silently; evolve via explicit versioned fields |

#### Replacement exit-plan checklist (6 questions)

Before opening a PR that introduces a replacement path or temporary compatibility shim, answer these six questions in the design doc or PR description:

1. **Single owner (R1):** What exact legacy module, concept, or contract is being replaced, and what is the single canonical target owner?
2. **Compatibility tier (R3):** Which row(s) of the graded compatibility matrix apply, and why is any temporary shim necessary?
3. **Transition sequence (R2):** What is the exact Expand → Migrate → Contract order across PRs?
4. **Shim expiry (R4):** For each temporary shim, who owns it, what is its retirement condition, and when/how is deletion verified?
5. **No new legacy callers (R6):** What mechanical gate blocks new imports or dependencies on the retiring path during migration?
6. **Retirement proof (R7):** What concrete deletions (files, flags, baseline entries) and passing CI checks prove complete retirement?

### Agent architecture governance (L1/L2/L4)

Integrate Spec-driven planning, always-resident reuse indexing, and external approval gates into the existing Three-Tier SDLC without creating parallel processes:

- **Adopt / Reuse Over Hand-Rolling (L1/L2):** `AGENTS.md` embeds an always-resident **Canonical Reuse & Stack Index** so agents hit 100% reuse of existing primitives (`defineRoute`, `MikkaErrorContract`, `conversation-protocol`, `jsonb-predicates`, `lib/live/*`) and mature libraries (`drizzle-orm`, `zod`, `hono`, `better-auth`, `ai`, `workflow`, `oxlint`, `knip`) instead of hand-rolling parallel implementations.
- **Anti-legacy ossification:** Explicitly separate (1) **Approved Principles** (Tier 1 living standards and `.specify/memory/constitution.md`), (2) **Confirmed Target Architecture** (formal ADRs such as [2026-12-06-1325](../design/decisions/2026-12-06-1325-product-architecture-subtraction.md)), and (3) **Transitional Legacy / Compatibility Mechanisms** (bounded temporary shims under R4). Never codify transitional legacy behavior as permanent policy.
- **Decision authority & external approval gate (L4):**
  - **Agent autonomous:** Local bug fixes, tests, doc/copy polish, reusing existing primitives, and vertical slices inside an already-approved ADR/Spec (`Clarify`, `Checklist`, and `Analyze` are optional).
  - **Architecture Approval Gate required:** New DB tables or core entities (`lib/db/schema.ts`, `drizzle/`), entity-relationship or state-machine changes, custom infrastructure duplicating a mature library/primitive, public protocol/API contract changes (`packages/protocol/`), desktop RPC wire contract changes (`lib/desktop-rpc/` contract/codec surfaces, freeze ledger, and generated schema artifact), workspace or deployment package public export visibility changes, new temporary compat shims (`scripts/compat-lifecycle-ledger.json`), new subsystems, or CI/governance gate edits (`AGENTS.md`, `docs/engineering/HANDBOOK.md`, `.specify/`, `.github/CODEOWNERS`, `.github/workflows/`, `scripts/ci/`). Approval is enforced externally via `.github/CODEOWNERS`, an independent reviewer, or the orchestrator (**implementing agents never self-approve**), and mechanically verified by `scripts/ci/architecture-approval-gate.mjs`.
- **11-step flow & 4-stage permission isolation:**
  1. **Research (read-only):** `Specify → Clarify → Plan → Checklist → Tasks → Analyze`. For major architectural changes, `Clarify`, `Checklist`, and `Analyze` are mandatory, and `Plan` must record **8 technical research evidence items**: (1) internal reuse audit, (2) external mature libraries/SaaS, (3) industry reference (public `Mikka` records conclusions only — zero competitor filenames or source excerpts per `scripts/no-competitor-source.test.mjs`), (4) Build vs. Buy vs. Adopt comparison, (5) architectural soundness (entities, boundaries, data ownership), (6) justification for any deviation from industry convention, (7) executable automated constraints, and (8) legacy migration & compat-shim exit criteria.
  2. **Architecture Approval Gate (external):** Verify ADR/Spec/Issue authority and external sign-off before implementation.
  3. **Implement (isolated worktree write):** Execute a `200–600` line vertical slice with **four-layer constraints**: strict TypeScript / discriminated unions + Zod runtime validation + PostgreSQL constraints (`FOREIGN KEY` / `CHECK` / `UNIQUE`) + invalid-state rejection tests, then converge.
  4. **Independent Review (read-only) → CI → Merge → Retire:** Separate reviewer verifies Spec, Standards, and Adopt/Reuse compliance before `@Mergifyio queue`.
- **Constitution-only spec aging & Spec Kit upgrades:**
  - **Retain permanently:** `.specify/memory/constitution.md`, Tier 1 living standards, ADRs (`docs/design/decisions/`), API contracts, core entity relationships, state machines and business invariants, and automated architecture tests.
  - **Archive / retire after permanent contracts are extracted:** working `spec.md`, `plan.md`, `tasks.md`, and `research.md`.
  - **Manifest-based Spec Kit upgrades:** Use `specify integration status`, `specify integration upgrade codex`, and `specify integration upgrade claude` (never `specify upgrade`); reserve `specify init --here --force` for initial setup or recovery with mandatory diff review.

### Stage 2 exit criteria

- Non-trivial architecture, protocol, security, or schema changes carry a reviewed design doc (`templates/design-doc.md`).
- Every new route uses `defineRoute`, every new JSONB query uses `jsonb-predicates.ts`, and every new user error maps through `MikkaErrorContract`.
- Rollback behavior and backward compatibility with the last serving release are documented explicitly.

---

## Stage 3: Coding standards and static analysis

Enforce quality mechanically on every pull request so defects never depend on reviewer memory.

### Local-first development discipline

- Develop, build, typecheck, and run isolated PostgreSQL 17 / API / daemon tests inside cloud Linux (`pnpm local:plan`, `pnpm local:check --test=SCRIPT`, `pnpm local:ready`).
- **Checkpoint-first (all engineering work)** ([decision](../design/decisions/2026-11-29-checkpoint-first-git-first-recovery.md)): Commit coherent, meaningful source changes in small increments and push them promptly to the task's authorized remote development branch, regardless of whether work runs on a developer workstation, VM, cloud sandbox, or agent session. Aim to preserve a new checkpoint within 30 minutes of meaningful unpushed progress and always before long validation, environment replacement, handoff, or planned stop. Do not wait for the complete test suite to finish before preserving source; known red or incomplete checkpoints remain explicitly unvalidated on a development branch/Draft PR, never Ready. Check the staged diff, secret/privacy boundaries and applicable lightweight checks; never upload credentials, private artifacts to public repos, customer data, build caches or raw sensitive logs. Verify the remote ref/commit actually contains the checkpoint (local commit or attempted push is insufficient). Record the SHA, test state and next action in the existing task/PR; no empty commits as checkpoints, artificial churn, or periodic automation. An empty commit on a PR's own branch may re-run its CI; its message names the check it re-runs and why ([decision](../design/decisions/2026-11-30-2045-empty-commit-may-rerun-ci.md)). Use normal fast-forward pushes only to the owned branch, never main, force pushes, or simultaneous writers. If the remote is unavailable, preserve a safe local commit or authorized durable recovery artifact, record the blocker, and synchronize when connectivity returns. Draft lightweight/security checks may still run; do not dispatch full CI or mark Ready until exact-candidate local acceptance and independent review meet the existing gates.
- **Git-first recovery**: On takeover or environment failure, first read the existing issue/PR, remote branch tip and last verified checkpoint; confirm exclusive write ownership, then use a fresh or healthy authorized checkout of the remote source. Reuse only applicable exact-source evidence. Inspect an old sandbox only for material work or essential evidence missing remotely, with a short bounded recovery attempt; if recovery costs more than safely rebuilding a small missing change, reconstruct it on the existing task branch and verify normally. Keep unrecovered unique state intact; never discard another owner's work or treat an old local SHA as remotely available. Record the remote ref/SHA and remaining gaps, then continue independent tasks. This rule governs all environments and complements Replace-first without weakening local-first acceptance or branch protection.
- **Engineering Docker Cloud Sandbox sizing and freshness** ([decision](../design/decisions/2026-12-05-0346-fresh-medium-sandbox-for-new-tasks.md)): Across all three repositories, a new engineering task using Docker Cloud Sandbox starts on a fresh **Medium** sandbox by default, not on Small and not on a prior task's machine merely because it exists. Reuse a sandbox only within the same task or one of its lanes after confirming exclusive ownership, a clean checkout/state, health and authorization, or when Alex explicitly authorizes that existing environment; otherwise provision a fresh Medium from a verified engineering template. Do not require a Small failure before using Medium. Use **Large** only when measured resource or capability limitations of Medium prevent the required work. Prefer replacement over repair-at-all-costs; stop the sandbox when work finishes and verify its stopped state. Keep existing budget, authorization, isolation and local-first acceptance rules. This is an engineering environment rule, not a change to product task-machine sizes, customer cloud computers, or Cloudflare CI/production instance profiles.
- **Parallel-first engineering execution** ([decision](../design/decisions/2026-11-28-2055-parallel-engineering-sandboxes.md)): Plan dependency-aware independent lanes before expensive work. When multiple freshly provisioned or verified-clean same-task Medium sandboxes are available within the existing authorized budget, use them concurrently rather than queue independent work behind a busy sandbox. Starting allocation guide: one Medium for a small code change, two for independent build/static and database/runtime lanes of a substantial backend change, and three to four for a multi-domain Epic when enough independent work exists; dynamically shrink or expand within existing limits. These are planning defaults, not a minimum purchase or a reason to duplicate work. A single non-shardable workload that exceeds Medium resources can use Large on measured need. Keep each lane's checkout, DB, ports, receipts and ownership isolated; for one candidate use the same exact SHA and compatible pinned inputs, reconcile all required results before Ready, and rerun affected work when inputs change. Preserve dependency ordering and all required gates; never parallel-push the same branch or share mutable DB fixtures. If one environment is blocked, continue unaffected lanes and report the blocker; do not start extra machines merely to retry a common network failure. Stop each sandbox promptly and verify stopped status.
- **Replace-first engineering sandboxes** ([decision](../design/decisions/2026-11-29-replace-first-engineering-sandboxes.md)): Treat engineering sandboxes as disposable execution capacity, not long-lived servers. Within a task, reuse only a healthy, clean, released environment whose ownership is confirmed; a new task does not inherit a prior task's machine by default. On ENOSPC/inode exhaustion, contamination, broken toolchain or persistent instance-specific failure, make a short bounded diagnosis (normally 5–10 minutes; not a license to interrupt a healthy long-running test). Preserve exact source history, unpushed work, essential source-bound test/failure receipts and ownership; then stop and verify the old sandbox where reachable and switch to a fresh Medium from a verified working engineering template, or to a verified-clean same-task released Medium within existing authorization and quota. Do not recursively inventory shared dependencies, build custom cleanup/transport controllers, or spend hours repairing a replaceable instance. Keep the old disk intact if unique work or evidence is not safely recovered; never delete another owner's data or claim stopped without provider readback. Exception: bounded recovery of irreplaceable state, with other independent lanes continuing. Fresh instances must pass a real guest command and basic toolchain, disk/inode and network readiness checks before work; use a known-good authorized environment if the published template fails. Set a finite task-appropriate TTL/on-timeout stop and check actual stop state when reachable. A ChatGPT/agent controller or transport failure is a separate fault domain: distinguish it from a Docker guest failure, preserve remote checkpoints, recover the controller or hand off to a fresh authorized session after confirming ownership, and do not blindly create/restart instances on a common outage. This rule supersedes reuse-at-all-costs, not acceptance, isolation, or budget gates.
- **Do not run dev servers, databases, `pnpm build`, or `pnpm typecheck` on the developer's Mac.** Small source-only `node --test` unit and policy checks may run locally without a server.
- Keep shell commands non-interactive (`-y`, `--force`, `DEBIAN_FRONTEND=noninteractive`). Never commit or print secret values in terminal logs, screenshots, or PR bodies.

### Static analysis and ratcheted policy gates

The following gates run in CI (`source-checks` in `.github/workflows/ui-policy.yml` and `mikka-hosted-ui/.github/workflows/ui-policy.yml`):

| Category | Gate / script | Rule enforced |
| --- | --- | --- |
| **Lint & types** | `pnpm lint:code` (`oxlint`), `pnpm typecheck`, `pnpm --filter @mikka/protocol typecheck`, `mikka-hosted-ui` `oxlint` (`react`, `react-hooks`, `jsx-a11y`, `typescript`) | Zero lint warnings/errors and strict TypeScript checking across backend, protocol, and hosted UI |
| **API route security & Stripe contract ratchet** | `pnpm check:route-guard` (`scripts/route-guard-policy.mjs` + `scripts/route-guard-baseline.json`), `pnpm check:stripe-api-contract` (`scripts/stripe-api-contract-policy.mjs`), and `node apps/api/scripts/generate-routes.mjs --check` | Blocks any new unguarded `app/api/**/route.ts`, ratchets legacy ceiling strictly downward (fail-closed on shallow PR checkouts), enforces the **diff-aware Boy Scout rule**, and enforces Stripe API invariants (`X-Request-Id`, `X-Mikka-Api-Version`/`X-Mikka-Api-Floor`, `Idempotency-Key`, declarative `bodySchema`/`maxBodyBytes`, and canonical `routeError` without stack leaks; [2026-12-25-0600](../design/decisions/2026-12-25-0600-unify-warp-factory-and-stripe-standards.md)) |
| **SQL & JSONB safety** | `pnpm check:sql-safety` (`scripts/sql-safety-policy.mjs`) | Blocks unguarded JSONB type casts (`->>'...'::boolean`, `::int`, `::uuid`, `::numeric`, `::double precision`) across source |
| **Error causes & polling** | `scripts/error-cause-policy.mjs`, `scripts/polling-policy.mjs`, `scripts/focus-refetch-policy.mjs`, `tests/idle-request-budget.json` | Preserves `{ cause: error }` and localized `RunErrors.*`; bans new polling loops (`refreshInterval`, `setInterval`) in favor of `lib/live/*` push; idle page request ceilings in `tests/idle-request-budget.json` only decrease (`#1212`) |
| **Execution & cloud boundaries** | `pnpm check:cloud-boundary` (`scripts/cloud-boundary-policy.mjs`), `scripts/litellm-policy.mjs`, `scripts/external-client-mock-policy.mjs`, `scripts/check-migrations.mjs`, `scripts/no-public-ui.test.mjs` | Keeps private cloud code out of public `Mikka`, enforces LiteLLM-only managed model egress, forbids unreviewed `DROP COLUMN`, and keeps Web/Desktop UI out of public `Mikka` |
| **UI, copy & paid-block ratchets** | `pnpm lint:ui` (`scripts/ui-policy.mjs`, `scripts/interaction-policy.mjs`, `scripts/control-size-policy.mjs`, `scripts/motion-policy.mjs`, `scripts/split-pane-policy.mjs`, `scripts/icon-button-policy.mjs`, `scripts/navigation-policy.mjs`, `scripts/copy-policy.mjs`), `pnpm i18n:check`, `node scripts/check-copy.mjs`, `mikka-hosted-ui/scripts/paid-sources.mjs`, `mikka-hosted-ui/scripts/frontend-best-practices-policy.mjs` | Enforces Design System v2 tokens, control heights, motion tokens, copy/i18n rules, zero stale paid patches, per-file patch-count ceiling, and bans `transform`+`translate` double-shift, scrollWidth-inflating negative tab insets, `absolute` + `pointer-coarse:opacity-100` row-icon overlays, raw hex colors, and duplicate icon/UI imports |
| **Anti-hardcoding & five-tier truth** | `pnpm test:anti-hardcoding`, `pnpm check:config-contracts`, `pnpm lint:semantic`, `scripts/oxlint-plugin-mikka.mjs`, `scripts/config-contract-sync.mjs`, `scripts/semantic-lint/index.mjs`, `mikka-hosted-ui/scripts/oxlint-plugin-mikka-ui.mjs` | Enforces the [Five-Tier Truth Model](../architecture/five-tier-truth.md) (T1–T5) at zero baselines: bans raw `process.env`, plan-name branching, hardcoded model IDs, hardcoded loopback/internal hosts, business literals in `messages/*.json` (`pnpm i18n:check`), full-repository semantic AST anti-patterns, and drift between runtime-config/capability schemas and [configuration contracts](../operations/config-contracts.md) |
| **Anti-bloat, boundaries & dead code** | `pnpm test:knip` (`scripts/check-knip.mjs`), `scripts/error-cause-policy.mjs`, and the repo-wide shrink-only AST anti-bloat ratchet defined in [`docs/architecture/anti-bloat-and-boundaries.md`](../architecture/anti-bloat-and-boundaries.md) | Enforces Parse, Don't Validate, Hard Boundaries vs. Speculative Defense, the Trigger-Evidence Rule, shrink-only file/function/nesting and silent-catch ratchets across backend and frontend, and zero dead files/unused exports via `knip` |
| **Handbook & ADR integrity** | `pnpm check:handbook` (`scripts/engineering-handbook.test.mjs`, `scripts/no-competitor-source.test.mjs`), `pnpm check:rule-as-code` (`scripts/rule-as-code-audit.mjs`) | Verifies every ADR in `docs/design/decisions/20*.md` carries a valid `Status:` header (a UI-only successor in `mikka-hosted-ui` is linked by its full URL), `docs/design/decisions.md` stays frozen, every local path, link, and `pnpm` script referenced by `HANDBOOK.md` and `primitives.md` exists, and no tracked file cites Capy or Codex source internals (unpacked app paths, bundle names with offsets; the evidence lives in `mikka-hosted-ui/docs/research/`) |
| **Architecture approval gate (L4)** | `scripts/ci/architecture-approval-gate.mjs` (`scripts/ci/architecture-approval-gate.test.mjs`), `.github/CODEOWNERS` | Detects PRs touching major architectural surfaces (new DB tables/core entities, public `@mikka/protocol` contracts, desktop RPC wire contracts, workspace/deployment package public export visibility changes, new R4 compat shims, CI/governance rules) and requires ADR/Spec/Issue authority with zero false positives on routine bug fixes and approved-architecture slices |

### PR sizing and CI auto-cancel discipline

Keep pull requests cohesive, reviewable, and runner-efficient:

- **Vertical-slice PR sizing (`200–600` effective lines, `size/M`):** Size each feature or refactor PR as a complete vertical slice carrying real production caller wiring and tests (size tiers `size/XS` `<50`, `size/S` `50–199`, `size/M` `200–600`, `size/L` `601–1200`, `size/XL` `>1200`, excluding lockfiles and generated artifacts; see `scripts/ci/pr-size-policy.mjs`). Do not open standalone 50–150 line unwired single-file contract or single-rule guard PRs; zero-reference orphan files are mechanically rejected by `knip`.
- **Automatic CI stop-bleed on close or draft:** `.github/workflows/cancel-on-pr-close.yml` listens to `pull_request` `closed` and `converted_to_draft` events and cancels queued/in-progress PR workflow runs for that head branch (never touching `main` or fork branches).

### Review risk triage

For every actionable review finding, estimate real-world `occurrence (1–10) × impact (1–10)` with a concrete failure path:

- **Product `< 5`:** File or deduplicate an issue and avoid speculative rewrite churn.
- **Hard override:** Never use the score to defer credible security, authorization, tenant isolation, privacy, credential exposure, data loss, or irreversible external side-effect risks.
- **Subtraction-first blind review ("删减反证"):** Independent reviewers ([`.claude/skills/deep-review/SKILL.md`](../../.claude/skills/deep-review/SKILL.md), [`.claude/skills/code-review/SKILL.md`](../../.claude/skills/code-review/SKILL.md)) audit every new `if`/guard/`catch`/`fallback`/`retry`/`compat` branch against [`docs/architecture/anti-bloat-and-boundaries.md`](../architecture/anti-bloat-and-boundaries.md) and flag untestable speculative defense, silent error swallowing, dead shims, or monolith bloat as P1 while preserving genuine hard boundaries.

---

## Stage 4: Automated verification and visual gates

CI is the independent final merge gate, not the first debugging loop. Draft PRs run required aggregators that **fail closed** (`#2997`); marking a PR Ready for review activates full affected checks, and the GitHub Merge Queue (`merge_group`) verifies the exact combined candidate before merge.

### Layered backend and daemon verification (`aspectly-labs/Mikka`)

1. **Selected unit, integration, and daemon suites:** Nx Core selection (`scripts/ci/select.mjs`) runs affected `Core unit checks`, `Integration unit checks`, `Source checks`, and `Daemon checks` on Node 24, with conservative full fallback on global, security, or unknown inputs (`docs/ci/incremental.md`).
2. **Isolated PostgreSQL 17 database shards:** `Database checks` runs across isolated PG17 shards with empty-database migration replay (`tests/migrate-empty-db.test.mjs`), `workspace-governance-checks`, and `analytics-checks` — zero skipped suites permitted (`REQUIRE_DB=1`).
3. **Scripted model acceptance (never live inference):** Development acceptance, CI, and local-loop jobs substitute only the LiteLLM HTTP boundary with scripted or recorded responses covering streaming, tool calls, timeouts, `429`, upstream `5xx`, and usage/cost receipts ([2026-11-20-1855](../design/decisions/2026-11-20-1855-scripted-model-acceptance.md)).

### Frontend verification, local visual review, and browser E2E CI (`aspectly-labs/mikka-hosted-ui`)

Hosted UI CI runs DOM and behavior assertions against the compiled app. Visual review runs locally in cloud Linux. The [browser policy](../design/decisions/2026-12-04-0744-chromium-hosted-web-ci.md) takes effect when the hosted runner update reaches its `main` branch.

1. **Zero known test failures:** `mikka-hosted-ui/scripts/known-test-failures.json` stays ratcheted at `0`. Phase 1 on every Ready PR and `main` push (`mikka-hosted-ui/scripts/cloudflare-ci.mjs`, the same stage list in Workers Builds and the `mikka-hosted-ui-ci` container) runs all non-browser hosted tests, `paid-sources` (paid-source list and patch ledger), `oxlint`, `frontend-best-practices-policy` and `pr-visual-evidence-check`, reported as `Cloudflare UI Policy` and `Cloudflare UI Fast Gate` (Draft PRs launch zero CI containers). Running this repository's official-UI tests there with `MIKKA_REQUIRE_OFFICIAL_UI=1` (a missing checkout fails instead of skipping) lands with the hosted Electron CI change; the Desktop release's route contract (`test:desktop-release-guard`) already sets it.
2. **Routed E2E.** Ready PRs run the specs in `mikka-hosted-ui/e2e/electron/routes.json` in headless Chromium. Routed native desktop specs launch Electron. The check is `Cloudflare Electron E2E`, with `skipped` when no spec matches. Main runs `Cloudflare Desktop Golden Smoke` in Electron. `Cloudflare UI Nightly` runs the full suite with Chromium, WebKit, Electron, and the DOM layout audit. Only failing tests keep traces or screenshots, in private R2.
3. **Targeted local visual verification (`mikka-hosted-ui/scripts/local-visual-verify.mjs`):** Before marking a UI PR Ready, verify changed routes locally in cloud Linux via `pnpm --dir mikka-hosted-ui visual:local --target <slug>` against the real compiled build using local Chrome/Chromium (wide `1440×900` and narrow `390×844` viewports, Light and Dark). Inspect every rendered PNG directly for layout, contrast, horizontal overflow (`scrollWidth <= innerWidth`), tab/drawer geometry, and zero console/page errors.
4. **PR `## 视觉对照` / `## Visual comparison` enforcement (a review requirement, not a CI comparison):**
   - On `Mikka`, `scripts/ci/frontend-screenshot-check.mjs` verifies that frontend PR descriptions include a screenshot/media link or an accepted opt-out reason.
   - On `mikka-hosted-ui`, `mikka-hosted-ui/scripts/pr-visual-evidence-check.mjs` enforces the `## 视觉对照` / `## Visual comparison` section naming the reference target and documenting local real-build screenshot verification.
   - The screenshot sweep and pixel diff (`mikka-hosted-ui/scripts/cloudflare-playwright-ci.mjs`, `visual-pixel-diff.mjs`) are manual local tools only.
5. **PR bundle size budget (`mikka-hosted-ui/scripts/bundle-budget.mjs`):** Runs in `Cloudflare UI Fast Gate` / `Workers Builds` after the official Web Vite build, records raw, gzip-9, and brotli-11 totals in `bundle-report.{json,md}`, and fails CI if Total JS, Total CSS, Largest JS, or Largest CSS exceeds the tight `+8%` ceiling in `mikka-hosted-ui/scripts/bundle-budget.json`.
6. **App Icon validation (`.github/workflows/app-icon.yml`)** compiles the shared icon at `apps/desktop/build/icon.icon` with Xcode `actool` on `macos-26`. The existing `app-icon-previews` artifact contains the six Liquid Glass renditions (`Default`, `Dark`, `TintedLight`, `TintedDark`, `ClearLight`, `ClearDark`).

---

## Stage 5: Progressive release and fail-closed promotion

Code merge, artifact build, staging qualification, and production promotion are distinct, auditable gates.

### Build once, promote immutable digests

- **Public-root trusted build:** Pushing to `aspectly-labs/Mikka` `main` triggers `.github/workflows/cloudflare-api-image.yml`, which checks out the exact `overlaySource` SHA pinned in `mikka-cloud/docs/operations/releases/deploy-build-inputs.json` read-only into `.hosted-ui/`, builds content-addressed artifacts for changed services (Web, API, Eve, Task, World, LiteLLM), and uploads `release-manifest.json` with migration identity `v3` ([`docs/operations/build-source-of-truth.md`](../operations/build-source-of-truth.md)).
- **Ship features on:** Finished features ship enabled in production. Feature flags exist only for per-use paid compute/model cost, live incident kill switches, explicit decisions from Alex, or a staged rollout of a risky change (decision `mikka-hosted-ui/docs/design/decisions/2026-11-27-0330-staged-rollout-release-flags.md`): a new or replaced surface touching billing, payment or credits; auth, sessions or permissions; user-data writes; cross-client contracts or the desktop route allowlist; or a large UI replacement. A release flag is declared in `releaseFlags` (`lib/feature-flags.ts`) with an owner, `added`, `fullAt` once at 100%, and `removeBy` (all UTC dates; `removeBy` at most 60 days after `added` and 14 days after `fullAt`); it widens internal → small percentage → 100% only on clean error telemetry and is deleted with its dead branch at 100%. Every flag fails safe (a documented default while flags load, when PostHog is unreachable, and without a PostHog key), uses the shared `CLIENT_FLAG_KEYS` contract in the active clients (Electron picks up changes at its next bootstrap), and is enforced on the server when it guards security or billing. Flag readers take only `FlagKey`, so `pnpm typecheck` rejects an undeclared key, and the PostHog SDK's own flag methods, which take any string, are used only inside `lib/analytics/posthog.ts`, `lib/posthog-server.ts` and `packages/protocol/src/analytics-client.ts` (its own closed `FeatureFlag` list); `scripts/feature-flags-policy.mjs` (in `pnpm docs:check`, and with `--overlay-only` in `mikka-hosted-ui` `pnpm lint`) fails on release-flag dates and on undeclared flag reads.

### Fail-closed hosted-UI promotion gate

Because private `aspectly-labs/mikka-hosted-ui` cannot rely solely on GitHub branch protection, `mikka-cloud/scripts/verify-hosted-ui-gates.mjs` enforces fail-closed admission on every overlay sync (`mikka-cloud/.github/workflows/overlay-source-sync.yml`) and before every staging or production deployment (`mikka-cloud/operations/business-api/pipeline-preflight.mjs`):

1. `Cloudflare UI Policy` (browser-free static UI policy, `paid-sources`, `oxlint`, `frontend-policy`, and non-browser hosted unit tests; or legacy `ui-policy.yml`) reached `completed` + `success` on `main` for the exact `overlaySource` SHA (never exemptible).
2. `Cloudflare UI Fast Gate` / `Workers Builds` (official Web Vite build + `bundle-budget`; or legacy `pairs-with-public-main.yml`) reached `completed` + `success` on `main` for that exact SHA (exemptible only with an explicit audited break-glass reason).
3. Remote CI screenshot archives (`ui-visual-evidence`) are not required for routine promotion; visual verification happens locally in cloud Linux before merge (operators may still opt in to strict artifact checks via `--require-visual-artifact` after a manual audit).

### Staging qualification and production cutover

1. **Staging zero-human smoke:** `mikka-cloud` stages changed services only, confirms container convergence with `mikka-cloud/operations/primitives/rollout-probe.mjs`, prunes unreferenced revisions under the Cloudflare container ceiling (`mikka-cloud/operations/primitives/world-release-registry.mjs`, alerting at 80% capacity), checks `/health` + `/jwks.json` + serving revision (`mikka-cloud/operations/primitives/deep-health.mjs`), and runs `mikka-cloud/operations/business-api/staging-smoke-fixture.mjs`.
2. **Production promotion & database window:** The release owner controls Cloudflare promotion and `production-migrate-database` windows through `#1954`. Never bypass migration admission checks.
3. **Post-deploy smoke & external-only acceptance:** Every production Web deploy runs `scripts/ops/production-smoke.mjs` (sign-in, shell, capability reads), and `.github/workflows/cloud-run-canary.yml` runs a scheduled real cloud run canary four times daily (`docs/production-smoke.md`). External-only integrations (OAuth, subscriptions, model providers, GitHub App, payments, push notifications) are verified in production using the shared smoke account (`docs/acceptance.md`).

### Rollback policy

- **Restore code/artifacts, never delete data:** Roll back by re-promoting the previous immutable `release-manifest.json` / image digests through `mikka-cloud`, and revert or fix forward in Git through a normal PR.
- **Forbidden manual mutations:** Never delete deployments, revoke shared tokens, modify production Neon settings, or create paid cloud resources without explicit approval from Alex.

---

## Stage 6: Observability and blameless Correction of Errors (COE)

Production systems fail visibly, preserve privacy, and feed every failure back into Stages 1–5 as an automated guard.

### Observability stack and privacy invariants

| Signal layer | Implementation | Contract & privacy boundary |
| --- | --- | --- |
| **Backend APM, DB, daemon & AI tracing** | PostHog OpenTelemetry (`docs/operations/tracing.md`, `apps/api/runtime/request-trace.ts`, `packages/daemon/src/tracing.ts`, `lib/tracing/ai.ts`) | One W3C `traceparent` + bounded opaque carrier (`mikka.run_id`, `mikka.thread_id`, `mikka.task_id`, `mikka.workflow_run_id`) end to end. Allowlist enforced in `lib/tracing/sanitize.ts`: zero SQL literals, zero prompt/output text, zero emails/IPs/secrets; errors export class + code only |
| **Frontend RUM & global error boundaries** | `mikka-hosted-ui/components/mikka/observability/` (`AppErrorBoundary`, `SectionErrorBoundary`, Core Web Vitals `LCP`/`CLS`/`INP`/`FCP`/`TTFB` collector) | Prevents white-screen crashes with localized `Retry`/`Reload` recovery; flushes sanitized metrics strictly on `visibilitychange === 'hidden'` / `pagehide` or route transition (zero idle polling under `#1212`, zero query strings or PII) |
| **Structured logs & ops monitor** | `lib/request-log.ts`, `app/api/cron/ops-monitor` (`ops_monitor_observations`) | Tracks API success, dispatch start, due work, wake backlog, expired worker leases, uncertain provider receipts, secret cleanup, and DB health; 503 on collector failure so dead monitors surface |
| **Out-of-band cloud guardrails** | `mikka-cloud/cloudflare/ops-scheduler/`, `mikka-cloud/operations/primitives/deep-health.mjs`, `mikka-cloud/operations/runtime-monitor/zero-residency-guard.mjs` → Datadog US5 (`us5.datadoghq.com`) | Continuous external health probing, container-capacity warnings (80% cap), and Cloudflare container residency metrics routed to approved alert webhooks |

### Blameless Correction of Errors (5-Whys COE loop)

Write a COE from [`docs/engineering/templates/coe-postmortem.md`](templates/coe-postmortem.md) after every production outage, security or tenant-isolation defect, broken release, or recurring user-reported regression:

1. **Blameless systems analysis:** Focus strictly on missing primitives, ambiguous specs, blind tests, or leaky release gates. "Someone forgot to check X" is never a root cause.
2. **Five Whys to the structural root:** Ask *Why?* iteratively until you reach a systemic cause that a computer can enforce automatically.
3. **Mandatory mechanical close-out:** A COE is incomplete until at least one permanent **Stage 1–5 mechanical guard** (a compile-time primitive, static AST policy rule, layout invariant, pixel-diff route, or fail-closed release check) is merged and proven red→green on the exact failure mode. Choose the highest feasible layer under the [escalation ladder](#escalation-ladder-and-living-log-freshness).
4. **Close the documentation loop:** If the incident revealed a stale Tier 1 rule or an undocumented supersession, update the Tier 1 document and affected Tier 2 ADR `Status:` header in the same pull request.

---

## Escalation ladder and living-log freshness

Keep `AGENTS.md`, `HANDBOOK.md`, and `.claude/skills/` free of prose sediment by enforcing recurring engineering lessons at the strongest feasible layer and giving temporary field notes explicit expiration conditions.

### Escalation ladder (`structure > lint > rule > style`)

Whenever a defect, review miss, or operational footgun is discovered, choose the highest feasible layer from the ladder below:

| Layer | Mechanism | Mikka examples | When to choose |
| --- | --- | --- | --- |
| **1. Structure** *(strongest)* | Make invalid states unrepresentable via types, Pit-of-Success primitives, schemas, or API boundaries | `lib/primitives/define-route.ts`, `lib/primitives/error-contract.ts`, `lib/primitives/jsonb-predicates.ts`, `lib/feature-flags.ts` (`FlagKey`) | Default choice whenever the invariant can be encoded at compile time or inside a single owning primitive |
| **2. Lint / CI gate** | Fail closed mechanically in static AST policies, CI scripts, or targeted regression tests | `pnpm lint:code`, `pnpm lint:semantic`, `pnpm check:route-guard`, `pnpm check:sql-safety`, `pnpm check:handbook`, `pnpm docs:check` | Whenever violations are syntactically or behaviorally detectable before merge |
| **3. Rule** | Numbered review rule or explicit binary gate checked by an independent reviewer in a Tier 1 standard or canonical skill | `mikka-hosted-ui/docs/design/rules.md`, `docs/review-checklist.md`, `.claude/skills/mikka-zero-base-ui-review/SKILL.md` | Only when mechanical detection is currently infeasible and human or fresh-auditor review must verify it |
| **4. Style / Field note** *(weakest)* | Prose note in a skill or living operational log | `.agents/acceptance/common-mistakes.md` | Temporary stopgap only; **requires an explicit `why_not_code` justification** stating what blocks Layers 1–2 today |

**Mandatory second-recurrence escalation:**
- If a defect class recurs a **second time**, it **must escalate up at least one layer** (`style → rule`, `rule → lint`, or `lint → structure`).
- Never pile another soft prose reminder onto `AGENTS.md`, `HANDBOOK.md`, or a skill file for a defect that has already recurred. Promote the guard upward and delete the superseded prose reminder in the same pull request.

### Living-log freshness (`since` + `holds-while`)

Living operational field-note logs (such as `.agents/acceptance/common-mistakes.md`) record active integration gotchas, not permanent policy. Every active entry must carry explicit expiration metadata:

- **`since`:** ISO date (`YYYY-MM-DD`) when the observation was first recorded.
- **`holds-while`:** falsifiable condition under which the lesson still applies (naming the specific seam, build boundary, or unguarded manual step).
- **`why_not_code`:** why Layers 1–2 cannot enforce it yet (required for every Layer 4 note).

Audit living logs and the `.claude/skills/` catalog with [`.claude/skills/skills-audit/SKILL.md`](../../.claude/skills/skills-audit/SKILL.md):
- **Retire** any entry whose `holds-while` condition no longer holds (remove the stale note; keep provenance in git history or the linked issue/ADR).
- **Escalate** any entry whose failure mode recurred a second time up at least one layer on `structure > lint > rule > style`.
- **Consolidate or prune** overlapping or off-stack skills rather than accumulating competing instructions in agent context.
