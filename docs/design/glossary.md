# Product and execution glossary

This file is the single definition of these words. Specs, designs, issues and
code comments use them in this sense. Follow the source order in [the design entry point](README.md) when a
newer accepted decision changes a definition here.

The thread and task definitions follow Alex’s [November 13 decision](https://github.com/alexj11324/Mikka/issues/2262), [task detail decision](https://github.com/alexj11324/Mikka/issues/2271), the [2026-12-06 product architecture subtraction decision](decisions/2026-12-06-1325-product-architecture-subtraction.md), and the [2026-12-28 Bot/Factory unification & IA subtraction decision](decisions/2026-12-28-1417-unify-bot-factory-flatten-tree.md): Mikka centers on **3 core objects** (**Bot**, **Thread**, **Environment**) plus **4 auxiliary features** (**Task**, **Automation**, **PR**, **Artifact**). Legacy **Project** is retired in favor of **Environment** (`workspace_environments`), and internal **`agent_runs`** records remain strictly internal execution/ledger records — **never** expose `Run`, `Runs`, `New run`, or `Work item` as user-facing product concepts (never resurrecting retired `Run Chain` / `rootRunId` or creating a public `Run` domain model; every UI surface uses **`Thread` / `Threads`**). Under Option A (refined 2026-12-28 18:28 PT), one Workspace supports multiple Factories; **1 Factory = 1 Bot (bound 1:1 to 1 `Environment`) + Foreman** front-door voice with a single default **`Bot Chat`** dispatcher home, while dispatched work threads (`threads` + `factory_tasks.threadId`) surface in the unified **`Threads`** directory (`All | Pull requests` tab) and ultra-quiet single-line sidebar `Pinned`/`Recents`.

## Threads, tasks and execution

| Word | 中文 | What it is | Where it shows | Its name |
| --- | --- | --- | --- | --- |
| **Bot** | Bot | One **Factory** (rigidly bound 1:1 to one `Environment`) plus its **Foreman** front-door voice. Opening a Factory lands on its single default **`Bot Chat`** dispatcher home (quick Q&A answers inline; substantive work dispatches tracked Threads with compact live status cards offering **`Open thread`**). Every Bot owns its work, binds one Environment, and can hold a continuous responsibility. “Coordinator” is only the initial display name of the first Bot, never a role or exception ([2026-12-17-1800](decisions/2026-12-17-1800-one-bot-model.md)). | Far-left 44px **Icon Rail** (Factory avatars + `+ New factory`, replacing the retired 2-level `Bot -> Thread` tree), inner sidebar **`Bot Chat`** default home, and group chats. | The bot's own name, e.g. "Mikka Frontend". |
| **Thread** | 线程 | The single user-facing execution concept: first-class, independent (**Thread-first**, not Task-first) tracked conversation and work container that a person opens, names, reads, and steers (`Follow up` + `Stop`); can start, execute, and open PRs without any Task. Every newly created Thread is owned by the active Factory's Bot (`thread.bot_id` non-null on new writes) and inherits that Bot's immutable `Environment` — orphan `bot_id = null` standalone thread creation is retired (historical `bot_id = null` rows remain read-compatible under R1–R8). Simple Q&A answers inline (`completion: 'answered'`, 0 PR); dispatched coding work routes dynamically (`triage -> [spec] -> implement -> [review] -> handoff`) with same-worker persistent conversations and clickable sub-worker `Work steps` cards opening transcripts in the right Split Pane (`Step details`). Work threads may reparent only between Bots of the same `Environment` (never across Environments or into an orphan `bot_id = null` state; `bot_home` threads stay non-reparentable). Per-Thread overridable options are `Model`, `Machine`, and thread-scoped env vars only. Owns its internal execution `agent_runs` (`run.thread_id`) and direct Factory lifecycle (`factory_tasks.thread_id`). Code says `thread`. | Unified **`Threads`** directory (`All \| Pull requests` tab, rich 6-state `UserWorkStatus`, filters, PR badges, timestamps, `Search threads`, `+ New thread`), ultra-quiet single-line sidebar `Pinned` / `Recents` (with `+` direct creation), `Inbox / Waiting on you`, compact live `Dispatched thread` cards inside `Bot Chat` (`Open thread`), `Blueprint` stage counts (`3 threads` / `1 thread`) & `Threads` inspector tab, and a task's thread list. | Its stored title or the existing fallback. |
| **Environment** | 环境 | Sole runtime resource configuration (`workspace_environments`: repositories, setup script, environment variables, secrets, machine defaults), matching Capy's Project. All Bots bind rigidly to one Environment at creation, and a Thread's Environment is immutable once created (with per-run config snapshots and personal vs. shared secret isolation). Replaces legacy Project ([2026-12-06-1325](decisions/2026-12-06-1325-product-architecture-subtraction.md)). | `Settings → Cloud environments`, `Bot Chat` right-rail Environment card, and Bot/Factory environment bindings (not a primary sidebar nav item). | Its environment name. |
| **Bot or group chat** | Bot 聊天 / 群聊 | Dedicated **`Bot Chat`** (`Bot 聊天`) is each Factory's single default conversation & dispatcher home (eliminating top-level `New run` overlap): quick Q&A answers inline, while work requests dispatch tracked Threads with compact live `Dispatched thread` cards linking via **`Open thread`** (retiring the old unbounded `bot_home` mega-log pattern). Multi-participant group chat (`群聊`) keeps its messages and reply status together and explicitly delegates work into tracked Factory Threads ([2026-12-28-1417](decisions/2026-12-28-1417-unify-bot-factory-flatten-tree.md)). | Factory default **`Bot Chat`** home and group chats. | Its Bot or group name. |
| **Task** | 任务 | Optional planning/board work item with its own ID, title, assignee and status. May link to `Thread`(s) (defaulting to a single primary execution Thread to prevent duplicate dispatch), and a Thread may attach or detach a Task at any time; execution, Factory orchestration, automation, CI wakeups and recovery operate on `Thread` and never require a Task. Removed from the primary Factory sidebar to prevent `Task` vs. `Thread` overlap (simple flow: `Bot Chat → Thread → Inbox → PR`). | Optional board, task list and task detail (secondary to the primary Factory sidebar). | Its task title and issued identifier. |
| **Run** _(internal execution row)_ | _(internal)_ | Strictly internal execution record in `agent_runs` (and `factory_attempts`). Work attempts belong to their Thread (`run.thread_id`). A `group_chat` row tracks a reply on the source conversation and has no independent work identity. **Never** expose `Run`, `Runs`, `New run`, or `Work item` as user-facing product concepts (the interim 2026-12-28 v2 note permitting `Runs` as a UI navigation label is superseded; all UI surfaces use **`Thread` / `Threads`** and **`Step details`**). | Internal execution, admission, billing ledger and deep-link routing only. | Never exposed to end users in UI copy, navigation, tabs, errors, or product surfaces. |

How they connect: Mikka is **Thread-first** (not Task-first), and **1 Factory = 1 Bot (bound 1:1 to 1 `Environment`) + Foreman** ([2026-12-28-1417](decisions/2026-12-28-1417-unify-bot-factory-flatten-tree.md)). A person picks a Factory on the far-left 44px Icon Rail and lands on its single default **`Bot Chat`** dispatcher home (or selects `Home` for global `Inbox / Waiting on you`). Simple Q&A answers inline in `Bot Chat` (`outcome: 'answer'`, `completion: 'answered'`, 0 PR, no double-hop latency); work requests dispatch tracked **Threads** (`threads` + `factory_tasks.threadId`) with compact live status cards (`Open thread`, also listed in **`Threads`** — no new orphan `bot_id = null` standalone threads), keeping the simple primary flow **`Bot Chat → Thread → Inbox → PR`**. A web task stays with the bot: one of its sub-agents (分身) does it in its own browser, it shows only as a card in the chat, outside the task lists, and the bot reports the result itself (R-72). Coding stages of a thread are executed by a coding Agent (Claude Code, Codex, Cursor) with same-worker persistent conversations, live `Follow up` Steer + `Stop`, and clickable sub-worker `Work steps` cards opening transcripts in the right Split Pane (`Step details`), never claimed as dispatched by the Agent (`{agent} 派出`). Because a Bot manages its Factory's threads, management-ownership copy such as 「所属 Bot」 / 「<Bot> 的线程」 is permitted ([2026-12-06-1325](decisions/2026-12-06-1325-product-architecture-subtraction.md)). Work threads may be reparented between Bots of the **same `Environment`** without changing their Thread ID, history, Environment, machine, model, PR, or personal credential boundaries; cross-Environment reparenting, detaching into an orphan `bot_id = null` state, and reparenting `bot_home` threads are forbidden (historical `bot_id = null` rows remain read-compatible under R1–R8). Task rows show the task's own state icon, and thread execution stretches show their state icon. The Agent's mark identifies the coding Agent where it is named (R-52, R-74, R-78). A cloud thread runs on its own thread machine, not on the dispatching bot's machine (`cloud-computer-backend.md` § 2).

## Workspaces

| Word | 中文 | What it is |
| --- | --- | --- |
| **Account** | 账号 | The person: 账户, security, 偏好, 通知, profile memory (个人资料类记忆), 密钥与登录, 设备 and 「模型与订阅」. The same in every workspace. |
| **Personal workspace** | 个人工作区 | One per person. Only that person's bots, chats, tasks, threads and their memory; personal 计费 and 用量; no team settings. |
| **Shared workspace** | 共享工作区 | Members, 团队权限, 密钥与环境, 审计日志, team 用量 and 计费. Nothing moves between it and a personal workspace. |
| **Organization** | 组织 | Manages membership, organization connections, policies and billing across attached Workspaces. Each Workspace remains an independent tenant; an Organization role does not confer private content access. |
| **Resource owner** | 所有者 | Manages an Environment, Task, Thread, Bot or Artifact's access and controlled ownership transfer. Ownership does not bypass a private ancestor or a revoked Workspace membership. |
| **Actor** | 操作者 | The authenticated person or service principal responsible for a message or operation. Kept separately from the Thread Owner, execution identity, credential owner and payer. |

Decision: [2026-11-01-2310](decisions/2026-11-01-2310-personal-and-team-workspaces-apart.md).
Collaboration and financial authority: [2026-11-10-0017](decisions/2026-11-10-0017-collaboration-governance.md).

## Rules for designs

- The left navigation replaces the retired 2-level `Bot -> Thread` work tree with a **Warp-aligned two-column chrome** ([2026-12-28-1417](decisions/2026-12-28-1417-unify-bot-factory-flatten-tree.md)): a **44px slim Icon Rail** (Workspace menu, `Home` -> global `Inbox / Waiting on you`, individual Factory avatars, `+ New factory`, bottom Settings/Account) paired with a minimal **5-item Factory Sidebar** (**`Bot Chat`** [default], **`Inbox`**, **`Threads`** [unified directory with `All | Pull requests` tab, `Search threads`, `+ New thread`], **`Blueprint`** [with inline `Configure workers` link], **`Automations`**) and **2-item global `Home` Sidebar** (**`Inbox`** [default], **`Threads`** [`All | Pull requests` tab]), followed by ultra-quiet **`Pinned` / `Recents`** rows showing **only minimalist single-line truncated titles** (no 2nd-line status text, no left colored status icon, no timestamps, no inline pin icon — only a subtle right-side running dot or unread dot; `Recents +`, `⌘N`, or `Threads` `+ New thread` handle direct thread creation). `New run`, `Tasks`, `Environments`, `Workers`, and `Pull requests` are omitted from the primary sidebar (`Environments` lives in `Settings → Cloud environments` + `Bot Chat` right-rail Environment card; `Workers` lives in `Settings → Agent → Workers` + `Blueprint` inline `Configure workers`; `Pull requests` is a tab inside `Threads`). Rich 6-state `UserWorkStatus` (`working | waiting | needs_you | done | blocked | archived`) plus `attentionKind` (`question | answered_question | spec_review | pr_review | blocked | failed`) renders on `Inbox / Waiting on you`, the unified **`Threads`** list/search page, Thread headers, and `Bot Chat` compact `Dispatched thread` cards.
- Task lists show one row per task. The unified **`Threads`** page (`All | Pull requests` tab) lists dispatched work threads (`threads` + `factory_tasks.threadId`) with search, filters, PR badges, and timestamps, including those without a task. A task’s thread list opens the same thread with the same access checks.
- The right resizable Split Pane / contextual panel reflects the active Factory (Bot) / Thread's real capabilities and resources (**`Step details`** sub-worker transcript via `WorkerStepPane` when a `Work steps` card is clicked, switchable with **`Overview / Changes / Files / Sandbox`**, plus Open PRs, Waiting Threads, Environment, Artifacts, acceptance/diff, and Phase 2 Blueprint / Workers inspectors). A task's title appears in its task row and detail, never as the Bot/Factory header (Alex, 2026-10-28; `mikka-hosted-ui/docs/design/rules.md` R-02, R-50).
- Switching the active Factory (Bot) on the Icon Rail opens that Factory's `Bot Chat` home and updates the inner sidebar, `Pinned`/`Recents`, `Threads` scope, direct new-thread target (`Recents +` / `⌘N` / `Threads` `+ New thread`), and contextual right-rail resources together.
- Inside a dispatched Thread, read its turns oldest first and steer or follow up live via the **`Follow up` Steer composer** + **`Stop`** button; clicking any sub-worker `Work steps` card opens that sub-worker's transcript in the right Split Pane (`Step details`). A task can link to several distinct threads. Activity shows human-level changes and comments. Its Work section presents the linked threads, PRs and expandable progress.
- **Attempt** is an internal data term only (`factory_attempts`, a thread's
  runs). User-facing copy never says 「尝试」 or "attempt".

## Task status (状态) and Agent mark

A task has one status, its status field: 待整理, 待办, 进行中, 评审中, 已完成,
已取消 or 重复. Every surface that shows a task shows that status, with the
same icon and word
([decision](decisions/2026-11-13-1405-one-task-status.md)). It advances with
the work (Agent starts → 进行中, submitted or PR delivered → 评审中, PR merged
or accepted → 已完成) and the person can always set it.

The **Agent mark** is one small glyph that says what a thread's Agent is
doing: working, waiting for the person, or error. It belongs to the
thread (after its title, on its dispatch card, on the board card's
line), never beside a task's status icon: a task chip has exactly one icon.
It is not a status and has no group, column or status word. What needs the person is
listed in 收件箱.

受阻 is a board column for a task the person flagged or one blocked by an open
task. It is not a status either.

A **thread** (线程: a run and the runs that continue it) is named by
its own bounded short title, the same wherever it is named; a task keeps the
title it was given, at any length.

_Avoid_: 运行中 / 排队中 / 等待你 / 失败 as a task's status, a list grouped by
them, 「任务状态」 for the Agent mark.

A Bot dispatches work to a Claude Code or Codex thread. Factory records which
stage is active. A single Run can include several tool calls, including opening
a pull request and subscribing to CI. GitHub events subscribed to by a thread
enter its queue. The next Run in that thread can act on them.

## Thread execution state (internal run result)

How a thread's latest internal run came out, rendered as state-only labels
(never naming "Run" to end users) on every surface that shows it: the
task page's 活动 rows, the right column's 活动 rows and the task's thread
(`hooks/use-run-result.ts`), and iOS (`MobileCore.attempts`). A 活动 row shows
the state of its Agent stretch's latest execution. It is the execution's own state, never
the task's status: task status, Factory stage and execution state are different
things (#1687).

| Result | 中文 | English | When |
| --- | --- | --- | --- |
| running | 运行中 | Running | The run is working. |
| queued | 排队中 | Queued | The run waits for a machine. |
| waiting | 等你回复 | Needs your reply | The run waits on the person; its reason may say more (等你确认, 待审阅). |
| done | 完成 | Done | The run finished its work. |
| failed | 失败 | Failed | The run failed. |
| blocked | 受阻 | Blocked | The run stopped on something it cannot fix itself, such as 额度用完. |
| idle | 暂不处理 | On hold | The run decided there is nothing to do now. |
| ended | 已结束 | Ended | An earlier run left waiting while the thread went on. |

_Avoid_: 「换 Codex」 or 「换 Codex 继续」 (a row or a change of Agent is labelled by the
Agent's own mark and name), 已解决 for a run (a thread group word, R-52), 已替换, 进行中 for a run
(进行中 is the board column), 尝试.

## Other words

Decided by Alex, 2026-10-28.

| Word | 中文 | What it is |
| --- | --- | --- |
| **Artifact** | Artifact | Something a thread produces for the person to look at or accept, such as an acceptance (验收), a PR, a document or a web page. The word is never translated (not 产物, 工件 or 成果). Lives on the Artifact rail page (R-56). An open thread's header always has an Artifact button, and the message that finishes a thread carries its Artifact card (Alex, 2026-11-06). |
| **Agent** | Agent | The coding agent that runs a thread: Claude Code, Codex, Cursor (`agents` table, a harness). It does the coding work; a bot never does. Every dispatch names its Agent (none named: `agentRequired`), and a thread keeps that one Agent for life: retries and continuations never switch to another ([2026-11-17-1800](decisions/2026-11-17-1800-one-agent-per-thread.md)). Each Agent has its own 优先使用的模型 list; the other Agent's list is never a fallback. Shown by its own brand mark wherever a thread or run has an icon (R-78). Never called harness or 执行器 in the UI (R-43). |
| **Agent Profile / Worker** | Agent 配置 / Worker | A reusable logical coding role owned by a person in a workspace: responsibilities, capabilities, private instructions and controlled Skills. Managed in Settings › Models and subscriptions; frozen into each selected run. Has its own mark (a glyph and colour), the main mark of its Agent stretches (R-78). It never becomes a Bot or a left-column row. [Spec](factory-agent-profiles.md). In Phase 2 of [2026-12-28-1417](decisions/2026-12-28-1417-unify-bot-factory-flatten-tree.md), `factory_agent_profiles` and `eve_factory` stage roles consolidate into unified Factory **Workers** orchestrated by MIT Open Factory Spec (`v0.2.0`) aligned declarative **Blueprints** (Stages/nested scopes, natural-language semantic Transitions, Human Gates; visualized lazily via Alex-approved `@xyflow/react`). |
| **Library** | 资料库 | A bot's files, listed under 概览 › 详情; the person can delete their own (R-51). Files are added with the composer's 「+」. |
| **Browser** | 浏览器 | The person's own local browser, one for the whole app, opened from the globe in the top bar (R-57). |
| **Computer** | 电脑 | A bot's cloud computer: its own desktop (X display) on its owner's bot machine, which is one per person per workspace (`cloud_machines` keyed by `workspaceId`, `ownerId`; `bot_desktops` keyed by `botId`). Used by that bot only; a thread that needs a desktop gets its own machine ([0251](decisions/2026-11-02-0251-desktop-runs-get-their-own-machine.md)). Shown in the 电脑 tab of 概览 (R-50). Never called 浏览器. |
| **Bot machine** | Bot 机器 | The E2B sandbox that hosts one person's bot desktops in a workspace. One per person per workspace, not one per bot. |
| **Thread machine** | thread 机器 | The E2B sandbox one cloud thread runs on, from the verified official-derived template. Separate from the bot machine. |
| **Workspace policy** | 工作区策略 | Target contract (Capy parity): the only authorization surface — MCP servers (allow / read-only / disabled), devices (allow), computer use (allow / deny). Never per Bot. Current builds still carry per-Bot rows until the workspace rule lands. |

## Words to avoid

- Use the far-left 44px **Icon Rail** (Factory avatars + `Home` + `+ New factory`) for switching the active Factory (Bot); the 2-level left-column `Bot -> Thread` work tree is retired ([2026-12-28-1417](decisions/2026-12-28-1417-unify-bot-factory-flatten-tree.md)). Dispatched work threads surface in the unified **`Threads`** list/search page (`All | Pull requests` tab, backed strictly by `threads` + `factory_tasks.threadId`, never resurrecting retired `Run Chain` / `rootRunId` or creating a public `Run` domain entity).
- Use **Thread / 线程 / `thread`** as the single user-facing execution concept (what a person opens, names, replies to, and steers), **Environment / 环境** for repo + runtime configuration, and **Task / 任务** for the auxiliary work item. **Never** expose retired **Project** (`项目`), `Run` / `Runs` / `New run` / `Work item` as user-facing product concepts (the interim 2026-12-28 v2 note permitting `Runs` as a UI navigation label is superseded), a public `Run` domain model (`type Run`), or raw internal `agent_runs` execution ledger IDs (`一次运行` / `此运行`) ([2026-12-06-1325](decisions/2026-12-06-1325-product-architecture-subtraction.md), [2026-12-28-1417](decisions/2026-12-28-1417-unify-bot-factory-flatten-tree.md)); `agent_runs` stays strictly internal to backend execution, admission, ledger and debugging code.
- 对话 anywhere in the Chinese UI (Alex, 2026-11-15): use 线程 for Agent work, Bot 聊天 for messages exchanged with a Bot, and 群聊 for group chats; only 对话框 (a dialog box) keeps the characters. `pnpm i18n:check` fails on any other 对话.
- For a thread: 会话, 执行线程, 运行链 in Chinese; "Conversation", "session" or "run chain" in English UI; `conversation` or `session` in code. Code keeps `conversation` for the `conversations` table family (`conversations`, `conversation_members`, `conversation_messages`, `conversation_reads`, `conversation_links`, `telegram_conversations`) and the code about it. `session` stays for sign-in sessions and the harness's own `agent_runs.sessionId`. 会话 stays only for a sign-in session.
- A Chinese word for Artifact. Keep **Artifact**.
- "浏览器" for a bot's cloud computer, or "电脑" for the local browser.
- "Agent" when you mean the thing on the left. Say **bot**. **Agent** is the
  right-side worker that runs threads (`agents` table, Claude Code, Codex).
- "harness" or 「执行器」 in the UI for that worker. Say **Agent** (R-43).
- 「E2B」 as the cloud machine's name. It is **Mikka Cloud** in both languages,
  never translated; E2B names only the provider and its API key.
  Code identifiers may keep `harness`.
- 「{agent} 派出」 / "dispatched by {agent}". An Agent executes a thread; a Bot dispatches and manages it. (Note: the earlier ban on 「所属 Bot」 / 「Bot 的线程」 was cancelled on 2026-12-06 with `Bot -> Thread` management ownership; see [2026-12-06-1325](decisions/2026-12-06-1325-product-architecture-subtraction.md).)
- 「Mikka Cloud」 for the hosted model, or 「Mikka 默认」 for the cloud machine.
  Mikka 默认 is a model, Mikka Cloud is a machine ([orchestration](orchestration.md) § 1).

## Domain terms: tenancy and ownership

Who owns what, in the format of the domain-modeling skill's glossary
(`mattpocock_skills` `GLOSSARY-FORMAT.md`). Each term names the aggregate it
belongs to (DDD: the consistency boundary that owns it). Where a line below
and the Workspaces table above differ about 密钥与环境, the line below follows
[2026-11-02-0231](decisions/2026-11-02-0231-workspace-is-the-tenant.md), which
records the workspace tenancy rules. Bounded contexts, aggregates and the code that
stores them: [information-architecture.md](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/information-architecture.md) § 1.

### People and tenants

**Account (账号)**:
The person. Not a tenant: what is bound to the person follows them into every
workspace they belong to.
_Owner_: itself (Account aggregate).
_Avoid_: 账户 for the whole level (账户 is one settings page), user, profile.

**Workspace (工作区)**:
The tenant. Every bot, chat, task, thread, secret, credit and invoice belongs
to exactly one workspace, and nothing crosses between workspaces.
_Owner_: its owner account; administered by its admins (Workspace aggregate).
_Avoid_: 工作空间, organization, space, team (for the workspace itself).

**Personal workspace (个人工作区)**:
A workspace with exactly one member, created with the account and kept as long
as the account exists. It has everything a workspace has except what is
between people.
_Owner_: the account (Workspace aggregate).
_Avoid_: 个人空间, "my account", the personal level.

**Shared workspace (共享工作区)**:
A workspace with more than one possible member. Only it has what is between
people: members, teams, roles and team permissions, member audit, shared
credits and seats, transfer.
_Owner_: its owner account; administered by its admins (Workspace aggregate).
_Avoid_: 团队工作区 and 团队 on its own (a 团队 is only a group inside a workspace), organization.
_Note_: target term (decision D11 of the coordinating session, 2026-11-02). The UI
now says 共享工作区 / shared workspace (2026-11-08); code still says `team` for it until the rename in Known naming debt.

**Team (团队)**:
A named group of members inside a shared workspace, with its own task prefix
and tasks (as a Linear team).
_Owner_: the shared workspace (Team aggregate).
_Avoid_: 团队 for the workspace, group, squad.

**Member (成员)**:
An account's place in one workspace, with a role (管理员 or 成员) and a state
(active or suspended).
_Owner_: the workspace (inside the Workspace aggregate).
_Avoid_: user, seat (a seat is a billing count), collaborator.

### Work

**Bot**:
As defined above: one **Factory** rigidly bound 1:1 to one `Environment`, plus its **Foreman** front-door voice with a single default **`Bot Chat`** dispatcher home (quick Q&A inline; substantive work dispatches tracked Threads with compact live `Dispatched thread` status cards offering `Open thread`). One Workspace supports multiple Factories; each Bot lives in one workspace and has one owner account; “Coordinator” is only the initial display name of the first Bot, never a privileged role ([2026-12-17-1800](decisions/2026-12-17-1800-one-bot-model.md), [2026-12-28-1417](decisions/2026-12-28-1417-unify-bot-factory-flatten-tree.md)).
_Owner_: the workspace, held by the owner account (Bot aggregate).
_Avoid_: Agent, assistant, 机器人.

**Agent**:
As defined above: the coding worker (Claude Code, Codex) that runs a thread.
Which Agent a person's bots use is the person's choice per workspace
(模型与订阅).
_Owner_: the account (Agent aggregate).
_Avoid_: harness, 执行器, bot.

**Thread (线程)**:
As defined above: the single user-facing execution concept — first-class, independent (**Thread-first**) tracked work and conversation container
(`threads` + `factory_tasks.threadId`) owned by its active Factory's Bot (`thread.bot_id`
non-null on new writes; historical `bot_id = null` and `bot_home` rows remain
read-compatible under R1–R8), surfaced in the unified **`Threads`** directory (`All | Pull requests` tab) and ultra-quiet single-line sidebar `Pinned`/`Recents` (`Recents +`, `⌘N`, or `Threads` `+ New thread` for direct creation), and executed inline by the Bot/Foreman (simple Q&A)
or dynamically by a coding Agent/Worker with live `Follow up` Steer + `Stop` and right Split-Pane sub-worker transcripts (`Step details`). Its `Environment` is immutable once
created; work threads may be reparented between Bots of the same `Environment`
without changing Thread ID, history, Environment, machine, model, PR or
credentials (cross-Environment reparenting, detaching into `bot_id = null`, and
reparenting `bot_home` threads are forbidden).
_Owner_: the workspace, owned by one Factory/Bot (Thread aggregate).
_Avoid_: 对话, 会话, 执行线程, 运行链, conversation, session, 任务, `Run` / `Runs` / `New run` / `Work item` as user-facing product concepts (`agent_runs` stays strictly internal execution row only).

**Task (任务)**:
An auxiliary unit of work with an immutable UUID and issued Mikka identifier, a
status, and an optional human assignee who is an active member of its Workspace.
A thread works on it; it is not a thread. Team is an optional group inside that
Workspace and does not own the task or change its issued identifier. (Legacy
`Project` is retired in favor of **Environment**; see
[2026-12-06-1325](decisions/2026-12-06-1325-product-architecture-subtraction.md).)
_Owner_: the workspace (Task aggregate).
_Avoid_: issue in the UI, ticket, 工单, thread.
_Note_: 受阻 (Blocked) is a board column a task falls into while its newest
thread, a task it is blocked by or the person's flag stops it; it is not one of
the task's statuses ([2026-11-06-1600](decisions/2026-11-06-1600-blocked-board-column.md)).

**Task identifier (任务编号)**:
The immutable human reference issued to a Task. Historical Team, personal and
Linear spellings are scoped aliases, not access grants. New shared tasks use a
Workspace prefix/counter; existing publication identifiers and branches stay
frozen. See [stable identity](decisions/2026-11-07-2301-stable-task-identity.md).
_Owner_: the Task; the issuing counter belongs to its Workspace.
_Avoid_: deriving identity from the current Team, owner prefix or a Run number.

**Human assignee (人类负责人)** and **Agent Delegate**:
The assignee is the active person responsible for the work, or nobody. Delegate
is an independent Bot, Agent or Agent Profile reference for execution. Neither
is the reviewer/approver, and changing either does not rewrite an existing Run.
“Assigned to me” uses the human relation; following is explicit subscription.
See [compatibility contract](task-responsibility-contract.md).
_Owner_: the Task, within its Workspace.
_Avoid_: treating the owner of the executing Bot/Agent as the human assignee.

### Resources

**Device (设备)**:
A computer or server of the person's that runs their Agents through the
desktop app or the daemon. Not a bot's cloud computer (电脑).
_Owner_: the account (Device aggregate).
_Avoid_: 电脑 (a bot's cloud computer), machine in the UI, runner.

**Daemon (daemon)**:
The background service on a device that connects it to Mikka and runs its
Agents. The UI calls it daemon in both languages, with no 「Mikka」 in front:
「重启 daemon」, "Update daemon". Not the Mikka desktop app.
_Avoid_: Mikka 客户端, Mikka client, 客户端 (reads as the desktop app).

**Connection (连接)**:
An authorized link to an outside provider. Personal app connections (Gmail,
GitHub, Linear, Telegram…) and Claude Code/Codex subscriptions belong to the
account. Organization model connections are API keys, gateways or custom
endpoints owned by the organization. Sharing content never shares a connection.
_Owner_: the account or organization (Connection aggregate); a Subscription
connection is always account-owned and never a public member resource pool.
_Avoid_: integration, plugin (a 插件 is the store item, the connection is
what linking it creates), binding.

**Secret (密钥)**:
A named value authorized for work in one workspace, or one repository in it.
Sensitive third-party API values follow the scoped capability boundary in
[decision 2026-11-08-0240](decisions/2026-11-08-0240-credential-exposure-boundary.md).
`lib/secrets/runtime.ts` separates ordinary env and explicit direct delivery
from protected HTTP capabilities, which the claim route seals for the run.
Deployed protection requires the decision's runtime canaries and evidence.
_Owner_: the account for Personal secrets, or the Workspace/Environment for Shared
secrets. Thread scope narrows delivery to authorized work; it does not change
ownership or authorize delivery of someone else's Personal secret.
_Avoid_: credential (a model credential is the account's), token, 环境变量 as
a separate thing (an environment variable is a kind of secret).

**Credits (点数) and free allowance (免费额度)**:
Credits are what a workspace spends on Mikka 默认 and pays for; the free
allowance is the credits a new workspace starts with once its owner is
verified. A model subscription's quota (订阅额度) is the subscription owner's,
never the workspace's.
_Owner_: the workspace (Billing aggregate); 订阅额度 belongs to the account.
An Organization can explicitly designate an attached Workspace's existing
billing account for its platform resources. Existing balances keep their
owner and ledger history. External API keys, subscriptions and E2B bills remain
external; an unavailable provider amount is **Unknown**, never zero.
_Avoid_: bare 额度 (say 免费额度 or 订阅额度), balance, quota for credits.
## Known naming debt

Code names that disagree with this file. They stay for now (no large rename,
2026-11-02). Whoever next changes the related code renames it in that PR,
with a migration for database names, and deletes the row here. Until then
read the code name in the sense given below.

| Term in code | Current meaning(s) (where) | Target | Note |
| --- | --- | --- | --- |
| `coordinator` (tables, `lib/coordinator/*`, `CoordinatorChat` action type) | Shared chat storage and actions for any Bot: `coordinator_sessions`, `coordinator_messages`, `coordinator_events` (`lib/db/schema.ts`) and `lib/coordinator/*`. | **Bot chat**. The shared hosted UI uses `BotChat` in `routes/bot-chat.tsx`. | Keep the existing public action types and storage names until a separate migration. `Coordinator` names the designated Bot role. |
| `agent` | Three things: an `agents` row is a harness configuration and subscription-consumer identity registered against a device (`lib/db/schema.ts`, `lib/device-agents.ts`); the Agent brand (Claude Code, Codex), stored as `harness`; and a group-chat member/author type `'agent'` plus `conversations.leadAgentId` (`lib/db/schema.ts`, `lib/group-conversations-store.ts`). A cloud task's actual execution device is `agent_runs.deviceId`, proved by that run's owner-bound `computer_run_bindings` and `thread_machines`; host placement can differ from the configuration's registered device. | Agent configuration identity for the row; the run and its machine binding for execution placement; `harness` for the brand; **bot** for the group-chat member, author and lead. | Local execution retains the registered-device check. Cloud placement retains the exact owner, workspace, bot, issue, device and repository checks. The UI word **Agent** above is unchanged: the coding Agent runs on the thread machine, and the bot only dispatches. |
| 团队 / `teams` | Both a team workspace (`workspaces.kind = 'team'`, `lib/db/workspace-schema.ts`) and a sub-team inside a workspace (`mikka_teams`, `lib/db/team-schema.ts`). | **Team** (团队, `mikka_teams`) is only the sub-team inside a workspace, matching Linear's Team, since tasks sync to Linear. The team workspace becomes **shared workspace** (共享工作区) in code and copy, opposite **personal workspace**. | Copy renamed 2026-11-08 (UI audit gap-12); code names (`workspaces.kind = 'team'`) still to rename. |
| `issues.scope` `'personal'` / `'workspace'` | Linear-sync visibility of an issue (`lib/db/schema.ts`), not the personal workspace. | `'unsynced'` (not synced to Linear) for `'personal'`. | Collides with **Personal workspace**. Renaming needs a migration. |
| `factory_tasks` | A factory job, not a task (`lib/db/schema.ts`). | `factory_jobs` (thread-bound via `thread_id` FK). | "Task" means only an issue (`MIK-xx`); Phase 1 of [2026-12-28-1417](decisions/2026-12-28-1417-unify-bot-factory-flatten-tree.md) makes `issueId` and `sourceEventId` nullable and binds `factory_tasks` directly to `threads.id` via `thread_id`. |
| Chat key | One chat, three encodings: `conversation_reads` id `'coordinator'` or `'bot:<uuid>'` (`lib/conversation-reads-store.ts`); `chat_preferences.chatKey` = raw bot id; `bot_model_choices.botKey` = bot id or `'coordinator'` (`lib/model-api-keys.ts`). | One `chatKey(botId)` format. | Remove the `'coordinator'` sentinel with a migration. |
| `agentName` on a run | The name of the bot that dispatched the run, not an Agent's (`lib/agent-runs.ts:59`, from `runBotName` in `lib/run-bot-name.ts`). | `botName`. | Code unchanged for now (2026-11-02). Read it as the dispatching bot. |
| `conversation` for the 线程 directory | The directory and its per-person state cover threads as well as Bot and group chats: `lib/conversation-directory.ts`, `lib/conversation-organization.ts`, `lib/conversation-workspace.ts` (`withConversationWorkspace`), the mobile `apps/mobile/lib/conversation-journal.ts` and `conversation-submission.ts` (one outbox for chats and threads), the `task-runs` actions `listConversations`, `readConversationOrganization`, `setConversationOrganization`, the inbox entry type `'conversation'`, the `agent_runs` columns `conversationPinnedAt`, `conversationArchivedAt` and `conversationRestoredAt`, and the `task-conversation` slot (a task's threads). | `thread` where only threads are meant; `conversation` where the `conversations` table family is. | Left on the thread rename (2026-11-15) because each mixes threads and chats or is a slot contract; split when that code next changes. |
| `session` | Six things: `coordinator_sessions` (bot chat state); `agent_sessions` (old chat archive); `agent_runs.sessionId` and `factory_attempts.sessionId` (the harness CLI session); `session_mailboxes` (`lib/session-mailbox.ts`); `browser_sessions` (`lib/credentials/store.ts`); and sign-in in `lib/session.ts`. | `harnessSessionId` for the CLI session field; bot chat for `coordinator_sessions` (row 1). Others keep their names. | UI never says 会话 for any of them (see above). |
| `project` / `project-resources` | Legacy `mikka_projects*` tables (`lib/db/project-schema.ts`), `projects.*` and `project-resources.*` RPC actions (`app/actions/projects.ts`, `app/actions/project-resources.ts`), `lib/project-map/*` decisions, and `/api/.../projects/[projectId]/...` routes. | **Environment** (`workspace_environments`) for sole runtime resource config; legacy Project retired completely ([2026-12-06-1325](decisions/2026-12-06-1325-product-architecture-subtraction.md)). | Frozen for new work; compatibility shims stay until Stages 3 & 7 complete. |
| `run-chain` / `rootRunId` | Runtime recursive `Run Chain` inference (`lib/run-chain.ts`, `retryOf` / `continuesRunId` / `questionContinuation`). | First-class `Thread` entity owning `Run`s via `run.thread_id` ([2026-12-06-1325](decisions/2026-12-06-1325-product-architecture-subtraction.md)). | Retired in Stages 4 & 6 after backfill and reader cutover. |
