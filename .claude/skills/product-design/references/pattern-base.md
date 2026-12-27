# Product-Framing Pattern Base (Mikka)

Consult this catalog during `product-design` before drafting IA or specs. Every pattern governs **product meaning and surface contracts**, never component wiring or styling.

Filter test: *strip out every framework, component, and table name — if no product insight remains, the note belongs in an engineering skill, not here.*

---

## 1. Domain vs Information Architecture

### P-01 — A state's meaning is its obligation, not its code label
Internal status names (`paused`, `waiting`, `queued`) drift from human meaning. For every state shown on screen, answer **"what does this state oblige someone to do?"**
- Obliges the user to act now (e.g., Mikka's derived `Needs you` run state) → surface at the top of an action queue.
- Waiting on an external actor or running autonomously → compact progress indicator, never an urgent blocker.
- Obliges nothing → do not give it primary real estate.

### P-02 — An action's meaning is its business event, not its verb
A label describes the click; business semantics describe what changes next. For every button, complete: *"after this click, the system has now ___."*
- Example in Mikka: creating a task **records it only**; assigning a Bot **wakes execution** (`docs/design/glossary.md`). A button labeled "Create & Run" when the route only creates a task lies to the user.
- Requesting changes on an agent deliverable re-tasks execution rather than leaving an inert comment — design the control as re-tasking, not a passive note box.

### P-03 — Vocabulary drift hides missing or mismatched concepts
Never infer a concept from a legacy label. Check what business event the action actually emits and reconcile against `docs/design/glossary.md` (e.g., run settings live on an **Environment**, not a Project; threads are `线程`, group chats `群聊`).

### P-14 — Domain constrains truth; the user's lookup object organizes IA
Grounding the domain caps what the surface may claim; it never authorizes dumping storage tables, run ledgers, or internal taxonomies as top-level tabs. Before choosing sections, complete three sentences:
1. *"I came here to find every ___."* → Repeated item contract.
2. *"For each one, I need to see ___ without another click."* → Directly attached proof on each item.
3. *"I use ___ only to filter, inspect provenance, or audit history."* → Secondary filter or drill-down.

If the user must jump to another module to verify an item's primary proof, the IA is broken even when every domain fact is accurate.

---

## 2. Surface Truth & Red Lines

### P-04 — Never read the existing screen as proof of what the product models
Surfaces routinely hide existing domain states or channels. Always enumerate **all** variants modeled in the schema/API before assuming a surface's current scope is the product's full capability.

### P-05 — Cut affordances backed by no real business event (Zero Vaporware)
Buttons imported from other products (e.g., "Accept task" when assignment is unilateral, "Squash & Merge" when repo policy permits normal Mergify merges only, "Auto-fix CI" with no backend endpoint) ship as theatre. Every button must map to a real write endpoint and domain event, or be cut / explicitly tagged `NEW` as a domain proposal.

### P-06 — Missing domain concepts are red lines, not layout tweaks
When the domain has no concept of ownership, shareability, or permission granularity, styling around the gap causes security or data-integrity failures. In Mikka, bold and enforce hard red lines up front:
- No permission-approval prompts or consent asks (`2026-11-27-1615`, `2026-11-27-1720`).
- Personal MCP servers never share to workspace members' own runs (`2026-11-27-1700`).
- Personal and workspace model keys never cross boundaries (`2026-11-27-1740`).

---

## 3. Nullable & External Entity Paths

Design every screen for real upstream and relational sparsity before polishing the happy path:

| Entity / Relation | Real Failure Mode | Required Surface Contract |
| --- | --- | --- |
| **Optional link** (PR without Task, Task without Thread, Thread without PR) | Hardcoded parent badges or dead "Open linked thread" buttons | Omit the unlinked chrome silently or offer one explicit link/create action backed by a real route |
| **Sparse external payload** (CI check with `output.title: null`, empty PR description, missing labels/reviewers) | Invented "AI diagnosis" prose or empty box placeholders | Render only guaranteed fields (name, status, conclusion, external link); collapse empty optional sections |
| **Zero items vs filtered empty vs permission denied vs API error** | One generic "No data" card hiding the cause | Distinguish all four: first-run CTA, active filter chips + Reset, honest scope/access notice, Retry preserving local draft |
| **At-scale (50–1,000+ items)** | Flat `<Select>` dumps, checkbox walls, unbounded lists | Searchable comboboxes, grouping, pagination/virtualization, collapsed unchanged counts |

---

## 4. Attention & Primary CTA Discipline

### P-07 — Triage desks answer "what is blocked on me?", not "what happened?"
Inbox and home surfaces drive action. For every block on a triage surface, ask: *"if the user never clicks this, does any work stay stuck?"* If no, move it to a destination users open deliberately.

### P-08 — Visual weight follows decision cost, not producer verbosity
- **Needs human decision now** → Expanded: title, one-line crux, concrete actions.
- **Informational only** → Single scannable line; detail on click.
- **No action needed / unchanged success** → Collapse into a count; expand anomalies only.

### P-09 — Group by required action, not producing entity
Group items by what the user must decide next rather than splitting identical human obligations across artificial source buckets ("agent items" vs "human items"). Sort by active blocking impact, not raw producer priority tags.

### Primary CTA & Choice Ceiling
- **One primary CTA per surface** (and zero competing primary buttons in narrow `≤500px` split drawers/rails).
- **≤4 simultaneous choices** at any toolbar cluster or decision point (1 primary, 1–2 secondary, overflow in `⋯`).
- **Context-scoped controls**: render contextual triggers (e.g., `Add to Chat`) only where the target context actually exists; prefer silent absence over explanatory "unavailable here" banners.

---

## 5. Scope Honesty & Lifecycle Contracts

### P-10 — Ship a coherent `✅ + ⚠️` slice before expanding the domain
Sort capabilities into `✅ Modeled & exposed`, `⚠️ Modeled, not exposed`, and `❌ Not modeled`. Prefer a complete `✅ + ⚠️` user job over a sprawling `❌` vision; invest in a `❌` concept first only when value, safety, or semantic integrity depends on it.

### P-11 — Name every excluded `❌` capability and its cost driver
Silence reads as an oversight. List every intentionally omitted capability by name with why it is absent (e.g., *"Per-run wall-clock breakdown omitted: not stored in execution records; requires schema + telemetry migration"*).

### P-12 — The actor who closes the lifecycle defines the surface
If a human click closes a lifecycle (approving a PR, resolving a review, confirming a release), organize the surface around that decision — machine checks and summaries are decision proof, not the organizing hero.

### P-13 — Execution history is an audit drill-down, not the default view
Default-expand current state, exceptions, and changes that alter today's decision. Keep full attempt matrices and chronological run ledgers one click away for investigation.
