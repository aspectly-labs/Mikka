# Product architecture subtraction: Bot, Thread, Environment

- **Status:** Superseded in part by [Unify Bot & Factory and flatten sidebar tree](2026-12-28-1417-unify-bot-factory-flatten-tree.md) (orphan `bot_id = null` standalone thread creation, unbounded `bot_home` mega-log pattern, and 2-level sidebar Bot-to-Thread tree retired; each Factory opens on a dedicated `Bot Chat` dispatcher home with a 5-item Factory / 2-item Home sidebar and unified `Threads` directory [`All | Pull requests` tab], while strictly preserving this record's ban on exposing `Run` to end users; Coordinator exception also superseded by [One Bot model](2026-12-17-1800-one-bot-model.md))

2026-12-06. Explicit Tier-1 product architecture decision by Alex. Supersedes in part [2026-11-19-2100-environment-not-project.md](2026-11-19-2100-environment-not-project.md) (retires the remaining task-board Project concept completely) and [2026-11-10-2343-thread-attempt-is-a-run-in-a-chain.md](2026-11-10-2343-thread-attempt-is-a-run-in-a-chain.md) (elevates `Thread` from a runtime-inferred run chain to a first-class entity owning `Run`s).

## Core domain model

Mikka centers on **three core product objects** plus **four auxiliary features**:

- **Core objects (3):**
  1. **`Bot`** — the person-facing manager / Captain that chats with people and owns/manages work threads. A standard Bot is bound to exactly one `Environment` at creation; `Coordinator` is the workspace-level general assistant (`environment_id = null`).
  2. **`Thread` (`线程`)** — the first-class, independent conversation and work container (**Thread-first**, not Task-first) that a person opens, names, reads, and replies to. Owns its internal execution `Run`s (`run.thread_id`).
  3. **`Environment` (`环境`, `workspace_environments`)** — the sole runtime resource configuration (repositories, setup script, environment variables, secrets, machine defaults), matching Capy's Project.
- **Auxiliary features (4):** `Task` (`任务`, optional planning/board tool), `Automation` (`自动化`), `PR`, `Artifact`.
- **Internal-only concept:** **`Run`** (`agent_runs`) is an internal execution, admission, and billing ledger record only — **never exposed to end users** in UI copy, tabs, errors, or product surfaces.

## Six workstreams

### 1. Retire `Project` completely
- Continuing `#3310` and `#3318`, legacy `Project` (`mikka_projects` and all project-binding / task-grouping surfaces) is retired as a product concept in favor of `Environment`.
- **Immediate freeze:** stop adding any new `Project` UI surfaces, API routes, RPC actions, MCP tools, or schema fields.
- Existing persistence tables and `HOSTED_API_VERSION` compatibility shims follow the staged deprecation plan below before table drops.

### 2. Establish `Bot -> Thread` management ownership, reparenting matrix & Coordinator role
- A `Thread` can belong to **at most one** managing `Bot` at a time (`thread.bot_id` is **nullable** so standalone Threads can exist without a managing Bot).
- The prior copy/lint rule banning 「所属 Bot」 / 「Bot 的线程」 / "bot's threads" is **cancelled**. Management ownership belongs to the Bot; coding execution is still performed by the Agent (Claude Code, Codex, Cursor), so copy still never says an Agent *dispatched* a thread (`{agent} 派出`).
- **Exact reparenting rules:**
  - Reparent a work `Thread` between two Bots of the **same `Environment`**: **Allowed** (preserves Thread ID, message/execution history, Environment, machine, model, and PR; never leaks personal credentials or personal MCP servers).
  - Reparent a work `Thread` across **different `Environment`s**: **Forbidden**.
  - Add a standalone `Thread` to a Bot of the **same `Environment`**, or remove a `Thread` from a Bot (making it standalone): **Allowed**.
  - `kind = 'bot_home'` primary chat threads are **never** reparentable.
- **Coordinator (Default Workspace Bot):**
  - `Coordinator` is the workspace-level general assistant (`environment_id = null`).
  - It handles general Q&A in its own `bot_home` Thread without creating unnecessary Threads or Tasks, and coordinates across Environments by dispatching to Environment-bound Bots or creating standalone Environment-bound Threads (which can later be moved into any Bot of that same Environment).

### 3. Thread-first architecture & first-class `Thread` owning `Run`s
- **Thread-first (not Task-first):** `Thread` exists independently and can start, execute, and open PRs without any `Task`.
- `Task` is an optional planning/board tool: a `Task` may link to `Thread`(s) (defaulting to a single primary execution Thread to prevent duplicate dispatch), and a `Thread` may attach or detach a `Task` at any time.
- `Run` always belongs directly to `Thread` (`run.thread_id`); automation, CI wakeups, and recovery operate on `Thread`, never requiring a `Task`.
- Once backfilled and cut over, runtime recursive `Run Chain` inference (`rootRunId` traversal via `retryOf` / `continuesRunId` / `questionContinuation` in `lib/run-chain.ts`) is retired.
- `Run` remains strictly internal for execution orchestration, retry/continuation accounting, and cost/usage ledgers.

### 4. Rigid `Environment` binding & per-Thread execution overrides
- `Environment` (`workspace_environments`) is the single source of truth for repositories, setup script, environment variables, and secrets.
- **Standard Bot binding:** Bound to **exactly one** `Environment` at creation (`bots.environment_id`). All `Thread`s managed by that Bot **must** belong to that same `Environment`.
- **Immutable Thread Environment:** A `Thread`'s `Environment` is **immutable** once created. A standalone Thread may pick an `Environment` or have `environment_id = null` for non-repo work, but cannot change its `Environment` later — cross-environment work creates a new Thread referencing the prior Thread or communicates across Bots.
- **Per-Thread overridable execution options ONLY:**
  1. `Model` (inherits Bot default, overridable per Thread)
  2. `Machine` (cloud/local, inherits Bot default, overridable per Thread)
  3. Thread-scoped environment variables
- Each Run captures a frozen per-run configuration snapshot at admission so later Environment edits cause **zero drift on existing Threads**.
- Preserves strict **personal vs. shared secret isolation** (`docs/design/decisions/2026-11-08-0240-credential-exposure-boundary.md`, `2026-11-27-1700-personal-mcp-not-shareable.md`, `2026-11-27-1740-model-keys-personal-or-workspace.md`).

### 5. Unify all work entrypoints onto one `Thread` architecture
- All four work entrypoints — **Bot Chat dispatch**, **Direct New Thread**, **Task assign**, and **Automation** — create or address the same unified `Thread` model.
- **Bot Chat** is unified onto the base `Thread` model as `kind = 'bot_home'` (replacing parallel chat storage over staged migrations).

### 6. Frontend IA rules and long-term subtraction constraint
- User-facing navigation and surfaces expose only the 3 core objects (`Bot`, `Thread`, `Environment`) and 4 auxiliary features (`Task`, `Automation`, `PR`, `Artifact`). Neither `Project` nor `Run` appears as a user-facing concept.
- **Permanent architectural gate:** Before adding any feature, answer: *can existing `Bot`, `Thread`, and `Environment` carry it?* If yes, never invent a new product concept or parallel execution system.

## Strict staged execution order (Stages 1–7)

Changes execute strictly in order; **no DB migrations or schema rewrites are mixed into Stage 1**:

1. **Stage 1 — ADR, Glossary, Rules & Inventory (this PR):** Lock this ADR, update Tier 1 glossary/rules (cancelling the `"所属 Bot"` ban), and open the Master Tracking Issue with the full consumer inventory.
2. **Stage 2 — Frontend / Hosted UI & Copy Subtraction:** Remove user-facing `Project` and `Run` labels/surfaces in `MikkaUI` / `mikka-hosted-ui` and `messages/*.json`; add surface contract gates.
3. **Stage 3 — Rigid `Environment` Binding & Legacy `Project` Write Freeze:** Enforce single-Environment binding on standard Bots (`Coordinator` keeps `environment_id = null`), immutable Thread `Environment`, per-Thread overrides (`Model`, `Machine`, thread-scoped env vars), freeze remaining legacy `Project` write paths, and re-home `lib/project-map/*` decisions to Workspace/Environment scope.
4. **Stage 4 — First-Class `Thread` Schema & `Bot -> Thread` Ownership (`thread.bot_id` nullable):** Introduce first-class Thread-first persistence, `run.thread_id`, nullable `thread.bot_id`, optional Task attach/detach (default single primary Thread), and exact same-Environment reparenting / standalone attach-detach rules (blocking cross-Environment and `bot_home` reparenting).
5. **Stage 5 — Unify `Bot Chat` (`kind = 'bot_home'`) & Entrypoints:** Converge `coordinator_sessions` / `conversations` Bot Chat flows and all four work entrypoints onto the unified `Thread` model.
6. **Stage 6 — Retire Runtime `Run Chain` Inference:** Cut over readers from recursive `lib/run-chain.ts` / `rootRunId` traversal to direct `run.thread_id` queries and remove dead chain-inference helpers.
7. **Stage 7 — Drop Legacy `Project` & Retired Compatibility Surfaces:** After the 3-step `HOSTED_API_VERSION` window closes, remove retired `projects.*` / `project-resources.*` shims, HTTP routes, MCP tools, and drop legacy `mikka_projects*` tables via guarded migrations.

## Consumer inventory (current `main`)

### A. Legacy `Project` surfaces (for staged deprecation in Stages 3 & 7)
- **Already-retired Project-binding shims (returning `projectBindingsRetired`):**
  - `app/actions/project-resources.ts`: `saveProjectResources`, `setProjectDefaultEnvironment`
  - `app/api/workspaces/[workspaceId]/projects/[projectId]/repos/route.ts` (HTTP `410`)
  - Dead Zod schemas in `lib/project-resources/contracts.ts`: `addProjectRepositoriesBody`, `projectResourceMutation` (0 callers; removable in Stage 3)
- **Environment-backed endpoints still under legacy `project-resources` / `projects/[projectId]` paths:**
  - RPC actions (`lib/desktop-rpc/registry.ts`, `lib/desktop-rpc/schemas.ts`): `project-resources.{listProjectResources,saveEnvironment,shareEnvironment,unshareEnvironment,listProjectSetupVersions,rollbackProjectSetup,listDependencyRepositories,replaceDependencyRepositories,searchProjectPullAuthors,saveWorkspaceRepositoryPolicy,getEnvironmentInstructions,saveEnvironmentInstructions}`
  - HTTP routes: `/api/workspaces/[workspaceId]/projects/[projectId]/{setup,environment-variables/[name]/value,device-checkouts}`, `/api/organizations/[organizationId]/projects/[projectId]/environment-variables/[name]/value`, `/api/workspaces/[workspaceId]/devices/[deviceId]/project-checkout`
- **Legacy task-grouping `Project` schema, RPCs, MCP tools, and ACLs:**
  - Schema: `lib/db/project-schema.ts`, `lib/db/projects.ts`, `lib/db/governance-schema.ts` (`mikka_projects`, `mikka_project_events`, `mikka_project_tasks`, `mikka_project_members`, `mikka_organization_member_project_defaults`, `mikka_service_identity_projects`)
  - Actions & RPC: `app/actions/projects.ts`, `lib/desktop-rpc/` `projects.*` (11 actions) and `team-relations.{listProjectTeams,setProjectTeams}`
  - HTTP & MCP: `app/api/mcp/route.ts` (`list_projects`, `projectId` on `update_issue`), `/api/workspaces/[workspaceId]/{personal-default-project,project-visibility-default,service-identities/[identityId]/projects}`, `/api/service-identity/projects`
  - Helpers & backfill: `lib/project-access.ts`, `lib/project-input.ts`, `lib/project-lifecycle.ts`, `lib/task-project-options.ts`, `lib/resource-access/{projects,personal-project-selection,project-creation-default}.ts`, `lib/governance/service-project-access.ts`, `scripts/project-v2-backfill.mjs`
- **Project Map / Decisions (`lib/project-map/*`):**
  - Schema: `lib/db/project-map-schema.ts` (`project_decisions`, `project_decision_sources`)
  - Routes & MCP: `app/api/projects/[projectId]/decisions/*`, `record_project_decision` in `app/api/mcp/route.ts`
  - Support: `lib/live/project-map.ts`, `lib/secrets/project-map-mask.ts`, `lib/project-decision-prompt.ts`, `lib/project-decision-warnings.ts`

### B. `Run Chain` inference consumers (for Stage 4 & Stage 6 cutover)
- Core chain resolver: `lib/run-chain.ts` (recursive `retryOf` / `continuesRunId` / `questionContinuation` root resolution)
- Primary server/action consumers: `app/actions/task-runs.ts`, `app/actions/agents.ts`, `lib/agent-runs.ts`, `lib/issue-threads.ts`, `lib/issue-thread-questions.ts`, `lib/conversation-organization.ts`, `lib/conversation/store.ts`, `lib/run-recovery-due.ts`
- API & integration consumers: `app/api/threads/[issueId]/panel/route.ts`, `app/api/mobile/threads/[id]/route.ts`, `app/api/mobile/threads/[id]/machine/route.ts`, `app/v1/devices/[deviceId]/runs/[runId]/claim/route.ts`, `lib/interop/{threads,grants,continuation-grant,drive}.ts`, `lib/eve/{subscription-command,thread-pr-subscriptions}.ts`, `lib/chat-attachments/store.ts`, `lib/cloud-computer/machine-billing.ts`, `lib/billing/budget-thread-labels.ts`, `lib/context-usage-read.ts`, `lib/model-gateway/handler.ts`, `lib/secrets/run-events.ts`, `lib/coding-workspace/task-review/resources.ts`, `lib/mobile-thread-artifacts.ts`

### C. `Bot Chat` parallel storage consumers (for Stage 5 `kind = 'bot_home'` unification)
- Schema (`lib/db/schema.ts`): `coordinator_sessions`, `coordinator_messages`, `coordinator_events`, and the `conversations` table family (`conversations`, `conversation_members`, `conversation_messages`, `conversation_reads`, `conversation_links`, `telegram_conversations`)
- Core runtime & projection modules: `lib/coordinator/*` (chat state, projections, poll, dedupe, citations, instructions, context), `lib/group-conversations-store.ts`, `lib/conversation-directory.ts`, `lib/conversation-reads-store.ts`, `lib/conversation-workspace.ts`
- API & RPC surfaces: `app/api/mobile/chat/route.ts`, `CoordinatorChat` action family, and `task-runs.{listConversations,listConversationSidebar,readConversationOrganization,setConversationOrganization}`
