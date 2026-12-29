# Unify Bot & Factory, Flatten Sidebar Tree, and Evolve to Declarative Blueprints (Option A)

- **Status:** Accepted (Alex, 2026-12-28 14:17 PT; refined 2026-12-28)
- **Date:** 2026-12-28
- **Decision owner:** Alex (Option A explicitly approved 2026-12-28 14:17 PT; refined product shell, `Bot Chat` / `Runs` split, live Steer / split-pane sub-worker UX, and `@xyflow/react` Blueprint graph engine approved 2026-12-28)
- **Scope:** `aspectly-labs/Mikka` (backend domain, persistence, Factory runtime, and API/RPC contracts); companion frontend ADR [`aspectly-labs/Mikka-frontend/docs/adr/0003-one-factory-bot-flat-threads-blueprint.md`](https://github.com/aspectly-labs/Mikka-frontend/blob/main/docs/adr/0003-one-factory-bot-flat-threads-blueprint.md)
- **Supersedes in part:** [2026-12-06-1325-product-architecture-subtraction.md](2026-12-06-1325-product-architecture-subtraction.md) (retires orphan `bot_id = null` standalone Thread creation, the unbounded `bot_home` mega-log pattern, and the 2-level sidebar `Bot -> Thread` work tree; refines UI navigation so dispatched work threads surface under `Runs` while backend domain stays strictly `threads` + `factory_tasks.threadId`)
- **Extends:** [2026-12-17-1800-one-bot-model.md](2026-12-17-1800-one-bot-model.md), [2026-12-25-0600-unify-warp-factory-and-stripe-standards.md](2026-12-25-0600-unify-warp-factory-and-stripe-standards.md), [2026-11-04-2200-factory-flow-like-warp.md](2026-11-04-2200-factory-flow-like-warp.md)

## Context

Previous iterations left two parallel mental models and fragmented navigation across backend and UI:

1. **Fragmented entry points (`bot_home` mega-log vs. `WorkThread` vs. standalone `bot_id = null`):** Users had to choose between chatting inside an ever-growing per-Bot `bot_home` mega-log, opening a Bot-dispatched `WorkThread`, or launching an orphan standalone Thread (`bot_id = null` via `agents.startThread`) that bypassed real Factory admission.
2. **Deep sidebar hierarchy and visual noise:** A 2-level `Bot -> Thread` sidebar tree mixed Factory switching with thread discovery, while dense multi-line sidebar rows duplicated status projections that belong in dedicated list and inbox surfaces.
3. **Hardcoded Factory coupling:** `factory_tasks` required non-null `issueId` and `sourceEventId` columns (`lib/db/schema.ts`), forcing task-free Threads to either bypass Factory or fabricate synthetic Issue/Coordinator event links. Meanwhile, stage routing relied on hardcoded linear `flowVersion: 1 | 2` transitions (`lib/factory/contract.ts`), and worker roles were split between `factory_agent_profiles` (`lib/db/agent-profile-schema.ts`) and `eve_factory` stage roles (`lib/eve/factory/contract.ts`).

To converge Mikka on a single, low-friction agent-factory workflow without adding a fourth top-level entity, Alex explicitly approved **Option A** on 2026-12-28 14:17 PT and refined the shell chrome, `Bot Chat` dispatcher home, `Runs` UI navigation, Work Item live Steer + right split-pane sub-worker transcript, and `@xyflow/react` Blueprint graph engine on 2026-12-28.

## Decision

### 1. One Workspace -> Multiple Factories; One Factory = One Bot (1:1 Environment) + Dedicated `Bot Chat` Dispatcher Home

- **Identity convergence:** One **Workspace** supports multiple **Factories**. Every **Bot** — rigidly bound 1:1 to exactly one **Environment** (`bots.environmentId`, per [2026-12-17-1800-one-bot-model.md](2026-12-17-1800-one-bot-model.md)) — **is** one **Factory**. No fourth top-level product object is added; backend domain remains strictly centered on the **3 core objects** (`Bot`, `Thread`, `Environment`) plus **4 auxiliary features** (`Task`, `Automation`, `PR`, `Artifact`), with `agent_runs` internal-only and legacy `Project` retired.
- **Dedicated Bot Dispatcher Chat (`Bot Chat`) as Factory default home:** Opening a Factory lands on its fast, uncluttered **`Bot Chat`** dispatcher powered by the Factory's Eve-backed **Foreman** voice:
  - **Fast inline Q&A (`outcome: 'answer'`):** Quick Q&A and read-only guidance answer **directly inline** inside `Bot Chat` without double-hop worker dispatch latency, synthetic Tasks, or PRs (`outcome: 'answer'`, `completion: 'answered'`, zero PR, `factoryOutcomeAllowsGitHubWrite('answer') === false`, visited-only `triage -> completed`, zero `needsYou` once answered).
  - **Tracked work dispatch with compact live status cards:** Substantive engineering, research, and deliverable requests dispatch tracked Work Items backed by `threads` + `factory_tasks.threadId`, rendering **compact live status cards** inside `Bot Chat` that link directly to the dispatched work item in **`Runs`** (`thread:<threadId>`) — keeping `Bot Chat` fast, conversational, and free of sprawling raw worker logs.
- **Equal Bots, immutable Environment:** "Coordinator" remains solely the initial display name of the first Bot, never a privileged role or `environment_id = null` exception. A Thread's `Environment` is inherited from its owning Bot/Factory and stays immutable after creation; only `Model`, `Machine`, and thread-scoped env vars are overridable per Thread.

### 2. Two-Column Left Chrome (Warp-Aligned), Dedicated `Runs` UI Nav & Mandatory Factory Ownership

- **Two-column left chrome (Warp-aligned, specified in companion frontend ADR `0003`):** Retire the 2-level left-sidebar `Bot -> Thread` work tree in favor of:
  1. **Far-left 44px slim Icon Rail:** Workspace switcher trigger, **`Home`** (switches to global **`Inbox / Waiting on you`**), individual **Factory avatars** (clicking a Factory opens its **`Bot Chat`** home), **`+ New factory`**, and bottom Settings/Account controls.
  2. **Inner Factory Sidebar:** Active context header (`<Factory Name>` or `Home`), clean flat Factory navigation (`Bot Chat` [default], `New run`, `Inbox`, `Runs`, `Blueprint`, `Workers`, `Tasks`, `Pull requests`, `Automations`, `Environments`), and ultra-quiet collapsible **`Pinned` / `Recents`** rows displaying **only Warp-style minimalist single-line truncated titles** (no 2nd-line status text, no left colored status icon, no timestamps, no inline pin icon — only a subtle right-side running dot or unread dot).
- **Dispatched Work Items live in `Runs` (UI nav) while backend domain stays strictly `threads` + `factory_tasks.threadId`:**
  - In the UI navigation, dispatched work threads are surfaced in the dedicated **`Runs`** list/search page with full canonical 6-state `UserWorkStatus` (`Working`, `Needs you`, `Waiting`, `Blocked`, `Done`, `Archived`), search, filters, Factory scope, PR badges, timestamps, and `⋯` actions.
  - Across backend schema, RPC/HTTP contracts, and frontend domain types, dispatched work items remain strictly **`threads`** + **`factory_tasks.threadId`**. This **never** resurrects retired `Run Chain` / `rootRunId` or legacy `Project`, **never** introduces a public `Run` domain model (`type Run` remains prohibited in `Mikka-frontend/scripts/rules.mjs` `A03`), and keeps internal `agent_runs` / `factory_attempts` execution ledger rows strictly internal.
- **Mandatory Bot/Factory ownership on new Threads:** Stop creating new orphan standalone Threads (`thread.bot_id = null`) across web, desktop RPC (`agents.startThread`), and HTTP (`POST /api/v1/threads`). Every newly created Thread binds to an authorized Bot (Factory) in the workspace and inherits that Bot's immutable `Environment`.
- **Reparenting rules updated:** Reparenting a work Thread between two Bots bound to the **same `Environment`** remains allowed subject to workspace and resource authorization (preserving Thread ID, history, Environment, machine, model, PR, and personal credential boundaries). Cross-Environment reparenting, detaching a Thread into an orphan `bot_id = null` state, and reparenting `bot_home` threads are **forbidden**.
- **Read-only historical compatibility (R1–R8):** Historical `bot_id = null` Threads and `agent_runs` remain readable through existing queries and detail views under Expand–Migrate–Contract (R2/R4) with zero silent data loss; `threads.bot_id` remains nullable in PostgreSQL until historical backfill and contraction criteria are verified. Zero new write paths may emit `bot_id = null` standalone Threads (R6).

### 3. Work Item (`Runs`) Chat, Live Steer Composer & Right Split-Pane Sub-Worker Transcripts

- **Tracked Work Items (`threads` + `factory_tasks.threadId`):** Every dispatched work request (launched from a `Bot Chat` compact status card or `New run`) executes as an independent tracked Thread routing dynamically through visited-only Warp Factory stages (`triage -> [spec] -> implement -> [review] -> handoff -> completed`, or `cancelled`) without requiring an upfront `Task`, preserving same-worker persistent harness session continuity across questions, retries, and review revisions ([2026-11-17-1800-one-agent-per-thread.md](2026-11-17-1800-one-agent-per-thread.md)).
- **Main Foreman/Agent chat + live `Follow up` Steer composer + `Stop`:** Opening any Work Item in `Runs` presents its main Foreman/Agent chat alongside a live **`Follow up` Steer composer** (allowing live follow-up/steering messages even while execution is active, with retry-stable `Idempotency-Key`) and a live **`Stop`** control.
- **Right-hand resizable Split Pane (`Worker run`) for sub-worker transcripts:** Clicking any sub-worker step card inside a Work Item opens that sub-worker's transcript, tool events, verification output, artifacts, and safe HTTPS PR links in the right-hand resizable Split Pane (`Worker run`), cleanly switchable with **`Overview / Changes / Files / Sandbox`** tabs. This keeps the main Foreman narrative concise while preserving full drill-down visibility without exposing raw internal `agent_runs` IDs as user concepts.
- **Group chats (`群聊`) & legacy Bot transcripts:** Group chats continue to support multi-participant messaging with explicit delegation into tracked Factory Threads; existing `kind = 'bot_home'` rows and `coordinator_sessions` / `conversations` storage remain read-compatible under R2–R4 and back the dedicated `Bot Chat` dispatcher without data loss.

### 4. Phase 1 — Domain, Persistence & UI Consolidation

1. **Decouple `factory_tasks` from mandatory `issue_id` / `source_event_id` and bind to `Thread`:**
   - Via additive Drizzle migration (`drizzle/`), make `factory_tasks."issueId"` and `factory_tasks."sourceEventId"` nullable and add a first-class `thread_id` (`uuid`, FK to `threads.id`) with scoped indexes and partial uniqueness constraints (`(userId, issueId, sourceEventId)` where `issueId IS NOT NULL AND sourceEventId IS NOT NULL`, plus active thread-scoped lookup index).
   - Task-free Threads own real `factory_tasks` rows directly via `thread_id` instead of fabricating synthetic `issues` or `coordinator_events` rows. Optional `Task` (`issue_id`) attachment remains supported bidirectionally.
2. **Unify `startThread` into Bot/Foreman + real Factory:**
   - Converge `agents.startThread` (`app/actions/agents.ts`, `lib/threads/standalone.ts`, `lib/threads/standalone-input.ts`) and `POST /api/v1/threads` (`app/api/v1/threads/route.ts`) onto a single Bot/Foreman admission pipeline that resolves an authorized workspace `botId` (Factory), binds `thread.bot_id` and `thread.environment_id`, creates/links the real Factory lifecycle record, and routes either to fast inline Q&A (`answer`) or dynamic coding stages.
   - Retire the legacy `botId: null` standalone bypass while preserving floor-gated wire compatibility (`HOSTED_API_VERSION` / `HOSTED_API_FLOOR`) for released desktop/CLI/daemon callers under R3.
3. **Unify `Inbox / Waiting on you`, `Runs` & Factory Status on Canonical 6-State `UserWorkStatus` + `attentionKind`:**
   - Every `Runs` list row, Work Item header, Factory flow view, `Bot Chat` dispatched status card, and `Inbox / Waiting on you` entry projects the single canonical 6-state `UserWorkStatus` (`working | waiting | needs_you | done | blocked | archived` in `lib/user-work-status.ts`) paired with one closed `attentionKind` union:
     - `'question' | 'answered_question' | 'spec_review' | 'pr_review' | 'blocked' | 'failed'`
   - `answered_question` explicitly distinguishes a user-answered clarification awaiting worker resumption from an open `question` waiting on the user, allowing `Inbox` (`lib/inbox/*`), `Runs`, and `FactoryFlowView` (`lib/factory/public-flow.ts`) to stay in lockstep without parallel client-side status heuristics, while the sidebar's `Pinned` / `Recents` projection stays visually minimal (single-line title + quiet running/unread dot only).

### 5. Phase 2 — Declarative Blueprints, Unified Workers & Specialist Graph Visualizer

1. **MIT Open Factory Spec (`v0.2.0`) aligned Declarative Blueprints:**
   - Replace the hardcoded linear `flowVersion: 1 | 2` state machine (`FACTORY_STAGES`, `nextStage`, `nextStageForOutcome` in `lib/factory/contract.ts`) with declarative Factory **Blueprints** aligned with the public MIT-licensed **Open Factory Spec (`v0.2.0`)** concepts (alongside public Warp Factories workflow semantics):
     - **Stages & nested scopes:** Composable top-level stages and bounded nested sub-stages (e.g., a `Work` scope container holding `Triage -> Plan -> Implement -> Review`) whose visited subset drives `FactoryFlowView`.
     - **Natural-language semantic Transitions:** Declarative routing conditions evaluated by the Factory orchestrator/Foreman, bounded by deterministic schema validation and fail-closed capability allowlists (e.g., GitHub writes remain strictly gated by outcome/repository policy).
     - **Human Gates:** First-class pause points for `question`, `spec_review`, and `pr_review` / deliverable acceptance. Agents still never auto-merge and never ask tool-permission or consent approvals ([2026-11-27-1615](2026-11-27-1615-no-permission-approvals.md), [2026-11-27-1720](2026-11-27-1720-no-consent-asks.md)).
   - Default built-in Blueprint reproduces the canonical Warp Factory flow (`triage -> [spec] -> implement -> [review] -> handoff -> completed`, with fast inline Q&A short-circuit) so zero configuration is required out of the box.
2. **Unified `Workers` Model:**
   - Consolidate user-configured `factory_agent_profiles` (`lib/db/agent-profile-schema.ts`) and hardcoded `eve_factory` stage roles (`EVE_FACTORY_ROLES = ['classifier', 'analyst', 'implementer', 'reviewer']` in `lib/eve/factory/contract.ts`) into one canonical **Worker** definition scoped to the Factory/Bot.
   - A Worker declares its role identity, standing instructions, controlled Skills envelope (preserving progressive disclosure and SHA-256 receipts), conversation continuity mode (`persistent` vs. `isolated`), and execution routing (`inherit | claude_code | codex | eve_factory`), enforcing fail-closed invariants: **reviewer roles always fail closed to `isolated`** (preserving independent review while coding execution workers retain same-worker `persistent` conversations) and **`eve_factory` executes on cloud only** (rejecting local device placement). Authentication, personal MCP non-shareability ([2026-11-27-1700](2026-11-27-1700-personal-mcp-not-shareable.md)), and personal vs. workspace model-key ownership ([2026-11-27-1740](2026-11-27-1740-model-keys-personal-or-workspace.md)) stay strictly orthogonal.
3. **Blueprint Visualizer (`@xyflow/react`, MIT) & Workers API Contract:**
   - Publish typed, versioned, Zod-validated read/definition endpoints (`defineRoute`, Stripe API contract — `GET /api/factory/blueprints` returning the structured Blueprint graph plus server-rendered YAML, live stage counts, and human-review counts, alongside `GET/POST/PATCH/DELETE /api/factory/workers`).
   - On 2026-12-28, Alex explicitly approved **`@xyflow/react` (MIT)** as the lazy-loaded specialist interactive graph engine for `Mikka-frontend`'s `FactoryBlueprintView` (top-to-bottom DAG, nested scope containers, routed smooth edges with arrowheads, live colored run tiles inside every stage node, pan/zoom/fit controls). YAML rendering stays server-side (no client YAML parser), `@xyflow/react` is allowlisted exclusively for `packages/patterns` in `Mikka-frontend/scripts/rules.mjs`, and `Mikka-frontend/scripts/budget.mjs` enforces a separate lazy specialist chunk budget while keeping core web bundles strictly `<= 506,000 B` JS / `<= 10,500 B` CSS unchanged (companion frontend ADR `0003`, Phase 2B).

### 6. Preserved Security, Boundary & Public-Repo Invariants

- **Authorization & secrets unchanged:** Tenant isolation (`workspaceId`), personal vs. shared secret isolation ([2026-11-08-0240](2026-11-08-0240-credential-exposure-boundary.md)), personal MCP non-shareability ([2026-11-27-1700](2026-11-27-1700-personal-mcp-not-shareable.md)), model-key boundaries ([2026-11-27-1740](2026-11-27-1740-model-keys-personal-or-workspace.md)), LiteLLM-only egress ([2026-11-20-0530](2026-11-20-0530-litellm-only-model-egress.md)), zero permission/consent asks, and Stripe `defineRoute` contracts ([2026-12-25-0600](2026-12-25-0600-unify-warp-factory-and-stripe-standards.md)) remain mandatory without exception.
- **Public repository hygiene:** Documentation and specs reference only public open specifications (`Open Factory Spec v0.2.0`, public Warp Factories documentation) and observable product conclusions — never reverse-engineered artifacts, competitor filenames, bundle chunks, offsets, or source quotes (`scripts/no-competitor-source.test.mjs`).

## Architecture Evolution Exit Plan (R1–R8)

1. **Single owner (R1):**
   - Factory/Bot unification: `bots` (bound 1:1 to `workspace_environments`) + dedicated `Bot Chat` dispatcher home + `threads` (`bot_id` required on new writes) + `factory_tasks` (`thread_id` FK) own Factory chat and tracked work execution (`Runs` in UI nav), replacing unbounded `bot_home` mega-logs and orphan `bot_id = null` standalone threads.
   - Phase 2: Declarative Blueprint engine + unified `Workers` replace hardcoded `flowVersion: 1 | 2` linear transitions and split `factory_agent_profiles` / `eve_factory` role definitions.
2. **Compatibility tier (R3):**
   - Database schemas (`drizzle/`): strictly zero-downtime Expand–Migrate–Contract.
   - Installed clients (Desktop, CLI, Daemon; iOS paused): floor-gated (`HOSTED_API_VERSION` / `HOSTED_API_FLOOR`) for `agents.startThread` and `/api/v1/threads` payloads.
   - User data & exports: zero silent loss — historical `bot_id = null` and `bot_home` rows remain readable.
3. **Transition sequence (R2):**
   - **Expand (Phase 1A):** Additive migration making `factory_tasks.issueId` / `sourceEventId` nullable and adding `factory_tasks.thread_id`; dual-safe readers supporting both legacy issue-bound and thread-bound Factory rows; add `answered_question` to `attentionKind` projection.
   - **Migrate (Phase 1B–1C):** Cut `agents.startThread` and `POST /api/v1/threads` over to Bot/Foreman + Factory; ship the Warp-aligned 44px Icon Rail + inner Factory Sidebar (`Bot Chat` default home, `Runs` directory, ultra-quiet single-line `Pinned` / `Recents`, global `Inbox / Waiting on you`), live `Follow up` Steer composer + `Stop`, and right Split-Pane sub-worker transcript (`Worker run`) in `Mikka-frontend`; freeze new `bot_id = null` standalone creation paths.
   - **Evolve (Phase 2A–2B):** Introduce Open Factory Spec (`v0.2.0`) Blueprint runtime, migrate `factory_agent_profiles` + `eve_factory` roles into unified `Workers`, and ship the lazy-loaded `@xyflow/react` Blueprint Visualizer & Workers UI.
   - **Contract (later reviewed PRs):** After backfill verification and installed-client floor advancement, remove `flowVersion: 1 | 2` linear switch logic, legacy standalone bypasses, and retired split profile/role shims with explicit `-- migrate: contract` reviews.
4. **Shim expiry (R4):** Any transitional dual-read adapter (for historical `bot_id = null` threads, legacy `bot_home` transcripts, or legacy `v1`/`v2` Factory rows) must be registered with an explicit owner, retirement condition, and deletion target in `scripts/compat-lifecycle-ledger.json` when introduced in implementation PRs.
5. **No new legacy callers (R6):** Once Phase 1 write cutover lands, static/contract tests reject any new producer creating `bot_id = null` standalone Threads or new hardcoded stage branches outside the Blueprint engine.
6. **Retirement proof (R7):** Complete retirement is established only when legacy standalone/bypass writers, hardcoded `v1`/`v2` linear routers, and duplicate role tables/adapters are deleted, compat ledger entries removed, and `pnpm check` + PG17 DB suites pass green.

## Verification

- `pnpm docs:generate && pnpm docs:check`
- `pnpm check:handbook` (`scripts/engineering-handbook.test.mjs`, `scripts/no-competitor-source.test.mjs`)
- `pnpm check:rule-as-code`
