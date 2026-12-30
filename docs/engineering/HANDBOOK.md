# Mikka Engineering Handbook

**Audience:** Engineers, designers, and coding agents shipping product, infrastructure, or operational changes across `aspectly-labs/Mikka`, `aspectly-labs/Mikka-frontend`, and `aspectly-labs/mikka-cloud`.
**Scope:** Mikka's end-to-end 6-stage Software Development Life Cycle (SDLC) and Three-Tier Documentation Architecture across Web, Electron, API, Eve, Task runtime, CLI, daemon, and Cloudflare operations. [Native iOS development](../design/mobile.md) is paused for this phase.
**Out of scope:** Secret values, account credentials, and private deployment targets (see private `mikka-cloud/AGENTS.md` and `mikka-cloud/docs/operations/README.md`), per-feature product specifications (`docs/design/`), and frozen pre-2026-11-01 history (`docs/design/decisions.md`).

This handbook is the single Living Standard for how Mikka moves work from specification to production and turns every production incident into a permanent mechanical guard. Start at [`AGENTS.md`](../../AGENTS.md) for agent context routing and [`docs/README.md`](../README.md) for the full documentation index.

## Six-stage SDLC at a glance

The following table maps each stage to its required artifact, owning repositories, and enforcing mechanical gates:

| Stage | Objective | Primary spec / template | Owning repositories | Enforcing mechanical gates |
| --- | --- | --- | --- | --- |
| **1. Product & UI Spec** | Define the user job, reference target, 7 interaction states, and copy before coding | [frontend design](https://github.com/aspectly-labs/Mikka-frontend/blob/main/DESIGN.md), [review checklist](../review-checklist.md) | `Mikka`, `Mikka-frontend` | `scripts/check-i18n.mjs`, `scripts/check-copy.mjs`, `scripts/copy-policy.mjs` |
| **2. Architecture & Contracts** | Reuse Pit-of-Success primitives, preserve repo boundaries, and plan zero-downtime compatibility | [`templates/design-doc.md`](templates/design-doc.md), [`docs/architecture/primitives.md`](../architecture/primitives.md) | `Mikka`, `Mikka-frontend`, `mikka-cloud` | `scripts/no-public-ui.test.mjs`, `scripts/cloud-boundary-policy.mjs`, `scripts/check-migrations.mjs`, `Mikka-frontend/scripts/policy.mjs` |
| **3. Coding Standards & Static Analysis** | Enforce security, SQL safety, UI contracts, and zero patch stacking at commit time | [`AGENTS.md`](../../AGENTS.md), [quality gates](https://github.com/aspectly-labs/Mikka-frontend/blob/main/docs/engineering/quality-gates.md) | `Mikka`, `Mikka-frontend` | `pnpm lint:code` (`oxlint`), `scripts/route-guard-policy.mjs`, `scripts/sql-safety-policy.mjs`, `scripts/error-cause-policy.mjs`, `scripts/polling-policy.mjs`, `Mikka-frontend/scripts/policy.mjs` |
| **4. Automated Verification & Visual Gates** | Prove behavior with isolated tests, real rendered layouts, pixel diffs, and bundle budgets | [`docs/dev-workflow.md`](../dev-workflow.md), [`docs/acceptance.md`](../acceptance.md) | `Mikka`, `Mikka-frontend` | `.github/workflows/ui-policy.yml`, `.github/workflows/app-icon.yml`, `Mikka-frontend/.github/workflows/ci.yml`, `Mikka-frontend/scripts/budget.mjs` |
| **5. Progressive Release & Promotion** | Build immutable artifacts once, qualify in staging, and promote fail-closed | [`docs/operations/build-source-of-truth.md`](../operations/build-source-of-truth.md), [`docs/production-smoke.md`](../production-smoke.md) | `Mikka`, `mikka-cloud` | `.github/workflows/cloudflare-api-image.yml`, `.github/workflows/cloudflare-app-deploy.yml`, `mikka-cloud/operations/primitives/rollout-probe.mjs`, `scripts/ops/production-smoke.mjs` |
| **6. Observability & Blameless COE** | Detect failures without silent gaps and convert every incident into a permanent Stage 1–5 gate | [`templates/coe-postmortem.md`](templates/coe-postmortem.md), [`docs/operations/tracing.md`](../operations/tracing.md) | `Mikka`, `Mikka-frontend`, `mikka-cloud` | `lib/tracing/sanitize.ts`, `Mikka-frontend/packages/client/src/transport.ts`, `mikka-cloud/cloudflare/ops-scheduler/`, `mikka-cloud/operations/primitives/deep-health.mjs`, `mikka-cloud/.github/workflows/zero-residency-guard.yml` |

---

## Three-tier documentation architecture

Mikka separates active policy, historical provenance, and executable enforcement into three tiers so contributors never confuse an old snapshot with a live rule.

### Tier 1: Living standards and active specifications

Tier 1 documents are the **sole active prose authority**. Update the owning Tier 1 document in the same pull request that changes a product rule, primitive, or release workflow:

- **SDLC & engineering process:** `docs/engineering/HANDBOOK.md` (this document) and [`docs/dev-workflow.md`](../dev-workflow.md).
- **Agent context routers:** [`AGENTS.md`](../../AGENTS.md), `Mikka-frontend/AGENTS.md`, and `mikka-cloud/AGENTS.md`.
- **Product and visual standards.** See the [frontend design](https://github.com/aspectly-labs/Mikka-frontend/blob/main/DESIGN.md), [quality gates](https://github.com/aspectly-labs/Mikka-frontend/blob/main/docs/engineering/quality-gates.md), [Warp Factory and Stripe contracts](https://github.com/aspectly-labs/Mikka-frontend/blob/main/docs/adr/0002-capy-figma-warp-factory-and-stripe-standards.md) and [glossary](../design/glossary.md).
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
3. **Tier 1 Living Standards** (`HANDBOOK.md`, `Mikka-frontend/DESIGN.md`, `glossary.md`, `Mikka-frontend/docs/engineering/quality-gates.md`, `build-source-of-truth.md`).
4. **Verified current `main` implementation.**
5. **Tier 2 dated ADRs** (`docs/design/decisions/` — historical provenance only; a dated ADR never overrides a later Tier 1 standard or Tier 3 gate).

---

## Stage 1: Product and UI specification

Define what the user accomplishes, which visual standard governs the surface, and every edge state before writing UI or cross-cutting feature code.

### Mandatory specification inputs

1. **Define the scope before implementation.**
   - Describe the affected Web and Electron surfaces, user goal, interaction states and visual acceptance criteria in the frontend PR.
   - Copy [`docs/engineering/templates/design-doc.md`](templates/design-doc.md) for backend architecture, protocol, database schema, security, or release changes.
   - For a visible change, review the Figma proposal and obtain Alex’s confirmation before coding.
2. **Pin a mandatory visual reference before coding UI.** Cite an accepted frame or the governing reference product from [frontend design](https://github.com/aspectly-labs/Mikka-frontend/blob/main/DESIGN.md#product-design-in-figma). Use [Mikka in Figma](https://www.figma.com/file/DVpO3mn0OGxORxl6Zp2ROt?locale=en&type=design) as the only product design file for Web and Electron. Use `12Yn4bNPchBdDvdIb83KER` only for the brand mark and app icons.
   - **Capy and approved Figma frames** guide navigation, grouped Settings, flat tabs, directories, contextual panels and Thread layout.
   - **Warp Factory** governs progress and handoff. Use LobeHub and T3 Code/Open Vetta only as engineering references.
   - **Linear:** issue and board semantics not covered above.
   - **Apple Human Interface Guidelines (macOS 26)** govern Electron window chrome on macOS.
   - Cite the reference per surface and list remaining differences. Keep paid source and proprietary assets (BoardUI Pro, affectUI, beUI Pro) out of both public repositories and their images.
3. **Specify all seven interaction states:** Loading (shape-matched skeleton), Empty (first-use vs. zero-match search with Clear), Error & Recovery (inline recovery preserving user drafts; status re-check for unknown effectful mutations), Pending & double-submit lock, Dirty & destructive guard (dirty forms, one-time secrets, explicit confirmation), Keyboard/Focus/IME/Esc isolation, and Touch/Hover (`@media (hover: hover)`, `>= 44×44px` coarse hit target, `320px` reflow).
4. **Enforce copy density and domain terminology.** Remove filler following [review rules](../../REVIEW.md) and use the [glossary](../design/glossary.md). Chinese UI uses `线程` (never `对话` except `对话框`, never `会话`), `群聊`, `Bot`, `Agent`, `Mikka Cloud`, and `daemon`.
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
| `aspectly-labs/Mikka-frontend` (public) | Shared Web and Electron UI, client, design and interaction tests | Paid UI source, copied assets, production credentials | `Mikka-frontend/scripts/policy.mjs`, `Mikka-frontend/scripts/budget.mjs` |
| `aspectly-labs/mikka-cloud` (private) | Deployment policy, secret delivery (Infisical OIDC), staging/production promotion, rollback, runtime monitors, ops scheduler | Product application source | `scripts/ci/private-runner-placement.mjs` |

### Sign-in before product use

Every person must sign in before they can enter a workspace, configure a harness, choose a model, or start or operate a Factory turn. This applies equally to the web app, desktop, CLI and execution on a personal device. The service enforces identity and workspace permissions for each operation. Neither a loopback address nor an installed or paired device grants human access. Reuse only a validated session. Sign-out and session expiry close access until the person signs in again. Both Mikka Cloud and a user-operated Mikka server can authenticate the account. Scope settings, keys and connections to the selected server and account. Start with empty defaults on switch, then load that account's configuration. A self-hosted client must relay only through its own server, including when offline or retrying. Device execution runs on the paired computer. See the [sign-in decision](../design/decisions/2026-12-30-0158-sign-in-before-work.md).

### Factory execution and account selection

The [Blueprint and Worker decision](../design/decisions/2026-12-30-0524-blueprint-worker-authority.md) governs all dispatch. Both Bot and New chat enter the same Blueprint. Eve handles intake, including a direct answer through handoff and clarification while waiting for input. Only a current authorized stage may launch its worker. A worker may use its own configured route or inherit the task settings. Keep the exact credential through retries, follow-ups and placement changes. Require the owner's explicit choice to change billing source. Quota exhaustion pauses the run. A removed account stays unavailable even when another account offers the same model.

### Seven-layer backend and cross-repo primitive architecture

Every recurring defect class maps to one executable primitive layer (full path map in [`docs/architecture/primitives.md`](../architecture/primitives.md)):

1. **Shared UI primitives.** Use UI SDK and reviewed shadcn-compatible components in `Mikka-frontend/packages/ui` with a single set of Tailwind semantic tokens.
2. **Unified error and quota recovery:** `lib/primitives/error-contract.ts` (`MikkaErrorContract`) normalizes refusals, quota/rate limits, model unavailability, auth/Turnstile errors, and run failures with at most one typed `primaryAction` CTA and zero stack or secret leakage.
3. **Unified API route guards:** `lib/primitives/define-route.ts` (`defineRoute(spec, handler)`) requires explicit `auth`, `origin` (including native `mikka://` mobile clients), `workspace`, and `write` declarations, maps `WorkspaceError` to canonical `403`/`409` JSON (never unhandled `500`), and enforces PAT `tokenWorkspace` fencing.
4. **Conversations and subagents.** Use `lib/conversation-directory-input.ts` for targets and cursors, `lib/issue-run-conversation.ts` for thread items, and `lib/subagent-run-read.ts` for the read-only child view.
5. **Safe SQL and JSONB projections:** `lib/primitives/jsonb-predicates.ts` provides typed Drizzle JSONB helpers (`jsonbFlagIsTrue`, `jsonbFlagIsNotTrue`, `jsonbUnsetOrFalse`, `jsonbText`, `jsonbSafeInt`, `jsonbSafeUuid`) so queries never throw PostgreSQL `500` errors on unguarded `->>'...'::boolean` or scalar casts.
6. **Ops release, probe, registry, and deep health:** `mikka-cloud/operations/primitives/{rollout-probe,world-release-registry,deep-health}.mjs` govern deployment convergence, Cloudflare container-cap pruning, and composite readiness checks.
7. **Rule-as-code verification:** `scripts/engineering-handbook.test.mjs` and `scripts/rule-as-code-audit.mjs` verify that active architecture maps, ADR status headers, frozen snapshots, and documentation links stay aligned with code on disk.

### Frontend one-version rule and zero patch-on-patch

- **Shared patterns.** Reuse ApplicationShell, NavigationSidebar, WorkspaceTabBar, ContextPanel, ThreadScreen and Composer in `Mikka-frontend/packages/patterns`. Extend the shared variant or token instead of adding local overrides.
- **One lifecycle per request.** Mikka evaluates `lib/factory/core-blueprint.json` in `lib/factory/blueprint-engine.ts` and checks the resulting grant in `lib/factory/blueprint-authority.ts`. Mikka-frontend shows only visited stages, including for simple Q&A. Keep the work identity across attempts and reuse the idempotency key when retrying the same mutation. Follow the [Warp Factory and Stripe contracts](https://github.com/aspectly-labs/Mikka-frontend/blob/main/docs/adr/0002-capy-figma-warp-factory-and-stripe-standards.md).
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

- **Adopt / Reuse Over Hand-Rolling (L1/L2):** `AGENTS.md` embeds an always-resident **Canonical Reuse & Stack Index** so agents hit 100% reuse of existing primitives (`defineRoute`, `MikkaErrorContract`, `conversation-directory-input`, `jsonb-predicates`, `lib/live/*`) and mature libraries (`drizzle-orm`, `zod`, `hono`, `better-auth`, `ai`, `workflow`, `oxlint`, `knip`) instead of hand-rolling parallel implementations.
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

Use `.github/workflows/ui-policy.yml` for Mikka and `Mikka-frontend/.github/workflows/ci.yml` for frontend checks.

| Category | Gate / script | Rule enforced |
| --- | --- | --- |
| **Lint & types** | `pnpm lint:code` (`oxlint`), `pnpm typecheck`, `pnpm --filter @mikka/protocol typecheck`, frontend lint and type checks | Zero lint warnings/errors and strict TypeScript checking across backend, protocol and frontend |
| **API route security & Stripe contract ratchet** | `pnpm check:route-guard` (`scripts/route-guard-policy.mjs` + `scripts/route-guard-baseline.json`), `pnpm check:stripe-api-contract` (`scripts/stripe-api-contract-policy.mjs`), and `node apps/api/scripts/generate-routes.mjs --check` | Blocks any new unguarded `app/api/**/route.ts`, ratchets legacy ceiling strictly downward (fail-closed on shallow PR checkouts), enforces the **diff-aware Boy Scout rule**, and enforces Stripe API invariants (`X-Request-Id`, `X-Mikka-Api-Version`/`X-Mikka-Api-Floor`, `Idempotency-Key`, declarative `bodySchema`/`maxBodyBytes`, and canonical `routeError` without stack leaks; [2026-12-25-0600](../design/decisions/2026-12-25-0600-unify-warp-factory-and-stripe-standards.md)) |
| **SQL & JSONB safety** | `pnpm check:sql-safety` (`scripts/sql-safety-policy.mjs`) | Blocks unguarded JSONB type casts (`->>'...'::boolean`, `::int`, `::uuid`, `::numeric`, `::double precision`) across source |
| **Error causes & polling** | `scripts/error-cause-policy.mjs`, `scripts/polling-policy.mjs`, `scripts/focus-refetch-policy.mjs`, `tests/idle-request-budget.json` | Preserves `{ cause: error }` and localized `RunErrors.*`; bans new polling loops (`refreshInterval`, `setInterval`) in favor of `lib/live/*` push; idle page request ceilings in `tests/idle-request-budget.json` only decrease (`#1212`) |
| **Execution & cloud boundaries** | `pnpm check:cloud-boundary` (`scripts/cloud-boundary-policy.mjs`), `scripts/litellm-policy.mjs`, `scripts/external-client-mock-policy.mjs`, `scripts/check-migrations.mjs`, `scripts/no-public-ui.test.mjs` | Keeps private cloud code out of public `Mikka`, enforces LiteLLM-only managed model egress, forbids unreviewed `DROP COLUMN`, and keeps Web/Desktop UI out of public `Mikka` |
| **Client actions, entity ownership & copy** | `pnpm lint:ui` (`scripts/entity-ui-policy.mjs`, `scripts/interaction-policy.mjs`, `scripts/polling-policy.mjs`, `scripts/error-cause-policy.mjs`), `pnpm test:ui-policy` (`scripts/no-public-ui.test.mjs`, `scripts/navigation-policy.mjs`, `scripts/copy-policy.mjs`), `pnpm i18n:check`, `node scripts/check-copy.mjs` | Verifies backend entity exports, client action bindings when the frontend is mounted, navigation, polling, error causes and localized copy. Mikka-frontend owns component and style checks. |
| **Anti-hardcoding & five-tier truth** | `pnpm test:anti-hardcoding`, `pnpm check:config-contracts`, `pnpm lint:semantic`, `scripts/oxlint-plugin-mikka.mjs`, `scripts/config-contract-sync.mjs`, `scripts/semantic-lint/index.mjs` | Enforces the [Five-Tier Truth Model](../architecture/five-tier-truth.md) (T1–T5) at zero baselines: bans raw `process.env`, plan-name branching, hardcoded model IDs, hardcoded loopback/internal hosts, business literals in `messages/*.json` (`pnpm i18n:check`), full-repository semantic AST anti-patterns, and drift between runtime-config/capability schemas and [configuration contracts](../operations/config-contracts.md) |
| **Anti-bloat, boundaries & dead code** | `pnpm test:knip` (`scripts/check-knip.mjs`), `scripts/error-cause-policy.mjs`, and the repo-wide shrink-only AST anti-bloat ratchet defined in [`docs/architecture/anti-bloat-and-boundaries.md`](../architecture/anti-bloat-and-boundaries.md) | Enforces Parse, Don't Validate, Hard Boundaries vs. Speculative Defense, the Trigger-Evidence Rule, shrink-only file/function/nesting and silent-catch ratchets across backend and frontend, and zero dead files/unused exports via `knip` |
| **Handbook & ADR integrity** | `pnpm check:handbook` (`scripts/engineering-handbook.test.mjs`, `scripts/no-competitor-source.test.mjs`), `pnpm check:rule-as-code` (`scripts/rule-as-code-audit.mjs`) | Verifies every ADR in `docs/design/decisions/20*.md` carries a valid `Status:` header (archived UI successors retain their original URLs), `docs/design/decisions.md` stays frozen, local handbook references resolve and tracked files exclude competitor source details |
| **Architecture approval gate (L4)** | `scripts/ci/architecture-approval-gate.mjs` (`scripts/ci/architecture-approval-gate.test.mjs`), `.github/CODEOWNERS` | Detects PRs touching major architectural surfaces (new DB tables/core entities, public `@mikka/protocol` contracts, desktop RPC wire contracts, workspace/deployment package public export visibility changes, new R4 compat shims, CI/governance rules) and requires ADR/Spec/Issue authority with zero false positives on routine bug fixes and approved-architecture slices |

### PR sizing and CI auto-cancel discipline

Keep pull requests cohesive, reviewable, and runner-efficient:

- **Vertical-slice PR sizing (`200–600` effective lines, `size/M`):** Plan the complete feature, rewrite, or retirement first. Size each PR as a coherent, independently verifiable outcome with real production caller wiring and tests (size tiers `size/XS` `<50`, `size/S` `50–199`, `size/M` `200–600`, `size/L` `601–1200`, `size/XL` `>1200`, excluding lockfiles and generated artifacts; see `scripts/ci/pr-size-policy.mjs`). Do not open standalone 50–150 line unwired single-file contract or single-rule guard PRs; zero-reference orphan files are mechanically rejected by `knip`. Size tiers are review signals, not the scope of an issue. Keep coupled caller, contract, replacement, and retirement edits together when splitting would leave an invalid behavior or duplicate authority on `main`. If a larger change can land safely in steps, state their order, verification and rollback, and the explicit condition for removing the old path. If it cannot, explain why and agree the review scope up front. Do not bundle unrelated changes or keep compatibility indefinitely.
- **Automatic CI stop-bleed on close or draft:** `.github/workflows/cancel-on-pr-close.yml` listens to `pull_request` `closed` and `converted_to_draft` events and cancels queued/in-progress PR workflow runs for that head branch (never touching `main` or fork branches).

### Module replacement and retirement

- **Start from the capability, not the diff.** Trace real product entry points and released clients to the business result and its data owner. Use regression history and repeated changes to prioritize mechanically expensive parts. Decide whether to keep, merge, replace, or remove the whole path before editing. Ask whether removing a layer removes complexity or just moves it to its callers; prefer existing maintained interfaces.
- **Test behavior at the public boundary.** Capture the scenarios that must survive, then exercise the real supported entry point against the candidate. For intentional behavior or wire changes, list affected callers, move or retire them, verify the replacement, and remove the old route, writer, state and configuration as applicable. Reviewers check for a single live authority and for an explicit end to any warranted compatibility window; they do not approve a cleanup as a complete retirement.
- **Match the technique to the task.** Behavior-preserving refactoring techniques help with a retained module, but are not a substitute for an authorized architectural replacement or retirement. Reference reading: [architecture assessment and interface-level testing](https://www.skills.sh/mattpocock/skills/improve-codebase-architecture), [surgical refactoring](https://www.skills.sh/github/awesome-copilot/refactor), and [self-contained review units](https://google.github.io/eng-practices/review/developer/small-cls.html). Read the repository’s [pinned architecture skill](../../.claude/skills/improve-codebase-architecture/SKILL.md) and [companion design skill](../../.claude/skills/codebase-design/SKILL.md) before architecture subtraction or reworking a repeated failure. Use their findings within the existing issue/PR flow; do not install a second copy or interpret upstream facilitation steps as authorization to open local files in a UI, use CDNs, or change repo decisions.

**Wave 12 readiness (Alex, updated 2026-12-28; #4626 only).** Delete proven duplicate or retired code in a coherent change regardless of size. For a module that is hard to maintain, rewrite the whole owning module around its required behavior, migrate its real callers, and delete the old implementation. Do not substitute a series of local patches, a new forwarding layer, or an indefinite compatibility path. A genuinely local problem may still take a local repair. Verify existing supported behavior and keep authentication, tenant isolation, data and billing guarantees, and released contracts unless an approved migration changes them.

Report production-source additions, deletions and net change separately from total diff; distinguish merged changes from pending ones. Keep tests, docs, formatting, dependencies, and generated output out of the production-source count. Do not use a line minimum, net-deletion target, or insertion/deletion ratio to decide Ready. A necessary regression test can grow the total diff while duplicate production code is removed; a refactor that merely moves the same complexity is not subtraction. General PR sizing, anti-bloat gates, independent review, and required CI are unchanged.

At each implementation check-in, apply the vendored skills: verify the actual callers and data owner, ask whether deleting the old module removes complexity or moves it into callers, name the replaced path (or the specific blocker to retirement), and inspect the exact diff and tests through the supported interface when available. Correct drift when it appears; do not count a checkpoint or an incomplete migration as a finished retirement.

**Independent review has two gates for Wave 12:**

1. **Scope, before implementation is accepted as on track.** The independent reviewer traces the real product entry points, current and shipped callers, and the old implementation slated for removal. Record the verdict in the issue. A complete small retirement or a proven local repair can pass on its own. For a hard-to-maintain module, require the whole replacement, with a bounded caller migration and a removal condition if rollout must be staged. Return patch-only plans, unbounded compatibility, and designs that move complexity to callers for rework. Passing tests do not substitute for this scope decision.
2. **Implementation, before Ready.** Review the exact candidate SHA independently. Verify the old chain is gone (or that the approved migration step demonstrably moves toward its removal), retained callers and permissions still work, and user-entry runtime evidence and the available pre-Ready checks support the claim. Run required protected checks when eligible after Ready; queue in Mergify only after they pass. Keep the architectural issue open until the legacy path is actually retired. A reviewable migration PR is not completion of the retirement.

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

### Frontend verification, local visual review, and browser E2E CI (`aspectly-labs/Mikka-frontend`)

The [frontend workflow](https://github.com/aspectly-labs/Mikka-frontend/blob/main/.github/workflows/ci.yml) runs on pull requests, merge groups and pushes to main. Use the [frontend scripts](https://github.com/aspectly-labs/Mikka-frontend/blob/main/package.json) in that checkout.

1. **Run the [quality gates](https://github.com/aspectly-labs/Mikka-frontend/blob/main/docs/engineering/quality-gates.md).** Run *pnpm verify* for lint, dependency boundaries, anti-bloat, types, tests, build and bundle budgets. Resolve failures before merge.
2. **Exercise the browser.** Run *pnpm ci* to include the high-severity dependency audit and Playwright browser tests. Verify the affected Web and Electron paths when changing shared behavior.
3. **Review locally in cloud Linux.** Before marking the PR Ready, use the real compiled build in Chrome or Chromium (wide `1440×900` and narrow `390×844` viewports, Light and Dark). Inspect every rendered PNG directly for layout, contrast, horizontal overflow (`scrollWidth <= innerWidth`), tab/drawer geometry, and zero console/page errors.
4. **PR `## 视觉对照` / `## Visual comparison` enforcement (a review requirement, not a CI comparison):**
   - On `Mikka`, `scripts/ci/frontend-screenshot-check.mjs` verifies that frontend PR descriptions include a screenshot/media link or an accepted opt-out reason.
   - Include the built screen alongside the approved frames. A separate subagent must independently review screenshots before they reach Alex. Resolve or list its findings.
6. **App Icon validation (`.github/workflows/app-icon.yml`)** compiles the shared icon at `apps/desktop/build/icon.icon` with Xcode `actool` on `macos-26`. The existing `app-icon-previews` artifact contains the six Liquid Glass renditions (`Default`, `Dark`, `TintedLight`, `TintedDark`, `ClearLight`, `ClearDark`).

---

## Stage 5: Progressive release and fail-closed promotion

Code merge, artifact build, staging qualification, and production promotion are distinct, auditable gates.

### Build once, promote immutable digests

- Pushes to `main` in `aspectly-labs/Mikka` run source checks in `.github/workflows/cloudflare-source.yml`. A promoter starts the **public-root trusted build** by dispatching `.github/workflows/cloudflare-api-image.yml` on `main` with an empty `overlay_sha`. The build checks out the exact Mikka-frontend `overlaySource` SHA pinned in `mikka-cloud/docs/operations/releases/deploy-build-inputs.json` read-only into `.hosted-ui/`, builds content-addressed artifacts for changed services (Web, API, Eve, Task, World, LiteLLM), and uploads `release-manifest.json` with migration identity `v3` ([`docs/operations/build-source-of-truth.md`](../operations/build-source-of-truth.md)).
- **Ship features on:** Finished features ship enabled in production. Feature flags exist only for per-use paid compute/model cost, live incident kill switches, explicit decisions from Alex, or a staged rollout of a risky change: a new or replaced surface touching billing, payment or credits; auth, sessions or permissions; user-data writes; cross-client contracts or the desktop route allowlist; or a large UI replacement. A release flag is declared in `releaseFlags` (`lib/feature-flags.ts`) with an owner, `added`, `fullAt` once at 100%, and `removeBy` (all UTC dates; `removeBy` at most 60 days after `added` and 14 days after `fullAt`); it widens internal → small percentage → 100% only on clean error telemetry and is deleted with its dead branch at 100%. Every flag fails safe (a documented default while flags load, when PostHog is unreachable, and without a PostHog key), uses the shared `CLIENT_FLAG_KEYS` contract in the active clients (Electron picks up changes at its next bootstrap), and is enforced on the server when it guards security or billing. Flag readers take only `FlagKey`, so `pnpm typecheck` rejects an undeclared key, and the PostHog SDK's own flag methods, which take any string, are used only inside `lib/posthog-server.ts`. The `scripts/feature-flags-policy.mjs` check in `pnpm docs:check` fails on release-flag dates and on undeclared flag reads.

### Frontend source verification

The release manifest job requires **Verify selected frontend pair** for the selected Mikka and Mikka-frontend commits, including reused builds. Preserve the reviewed pair throughout release and follow the [build and promotion requirements](../operations/build-source-of-truth.md).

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
| **Frontend request failures** | `Mikka-frontend/packages/client/src/transport.ts` | Preserve the request ID for support and offer the server’s recovery action. Exclude secrets, query strings and personal data from diagnostics. |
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
| **3. Rule** | Numbered review rule or explicit binary gate checked by an independent reviewer in a Tier 1 standard or canonical skill | `Mikka-frontend/DESIGN.md`, `docs/review-checklist.md`, `.claude/skills/mikka-zero-base-ui-review/SKILL.md` | Only when mechanical detection is currently infeasible and human or fresh-auditor review must verify it |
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
