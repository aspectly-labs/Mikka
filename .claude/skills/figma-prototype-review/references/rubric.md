# Figma Prototype Review Rubric (5 Gates)

Consult all 5 gates in order during Step 2. Classify every defect by its root cause — never prescribe visual polish to mask an API-feasibility, policy, or mental-model defect.

---

## Gate 1 — API & Implementation Reality (Zero Vaporware)

Cross-check every data-bearing element on screen against real Mikka routes/schemas and live upstream APIs.

| Check | Automatic P0 Failure Examples |
| --- | --- |
| **Upstream API field existence** | Drawing a rich failure diagnosis sentence on a CI Check row when real GitHub CheckRuns commonly return `output.title: null` and `output.summary: ""`. |
| **Write-endpoint existence** | Drawing an `Auto-fix` switch, `Rerun check` button, or `+` edit controls on Reviewers/Labels when no Mikka API route or DB column supports them. |
| **List/detail query parity** | Drawing per-commit file-level `+N −M` breakdowns when the query only returns commit headlines and SHAs. |
| **AI-generated copy honesty** | Drawing an "AI Summary" card without a real summarization endpoint, or showing interpreted prose where the app renders raw upstream Markdown. |
| **Mikka policy & invariant honesty** | Offering `Squash` / `Rebase` merge options when Mikka merges via normal Mergify commits only (`2026-11-29-1700`); drawing permission-approval or consent cards (`2026-11-27-1615`, `2026-11-27-1720`); offering a "Share personal MCP to workspace" toggle (`2026-11-27-1700`); moving personal API keys into workspace connections (`2026-11-27-1740`). |

**Rule:** Keep future-scoped capabilities off shippable screens — either omit them or isolate them on a clearly labeled `Future / Out-of-Scope` frame.

---

## Gate 2 — User Mental Model, Nielsen's 10 Heuristics & Cognitive Load ≤4

### A. Mental Model & First-2-Second Trunk Test
For every screen, answer without author narration:
- **Where am I?** (Current object, workspace scope, parent path)
- **What is the ONE primary action here?** (Zero competing primary buttons)
- **Where does this action go?** (Specifically for Mikka: does sending a message continue an *existing* `线程` or create a *new* `线程`? What happens when no `线程` or Task is linked? Never nest an ambiguous mini-chat inside a detail view that competes with the live split workspace.)

### B. Jakob Nielsen's 10 Usability Heuristics
1. **Visibility of system status:** Running, Needs you, Waiting, passed, failed, and blocked states use distinct honest cues (never success-green for running; disabled CTAs state why).
2. **Match between system and real world:** Verbs describe the concrete outcome in user language (e.g., `提交审阅` instead of vague `审阅`); Mikka glossary holds (`线程`, never `会话` or "Conversation"; `群聊`; Environment owns run settings, not Project).
3. **User control and freedom:** Clear expand/collapse, cancel, back-to-list, and non-destructive escapes.
4. **Consistency and standards:** The same surface reused across entry points (standalone list drawer vs live thread rail) behaves predictably; narrow headers stay calm instead of cramming full-width toolbars.
5. **Error prevention:** Blocked or policy-restricted actions visually de-emphasize and prevent accidental triggers while naming the rule.
6. **Recognition rather than recall:** Users never memorize hidden linkage state or guess whether an object is standalone or attached.
7. **Flexibility and efficiency of use:** Accelerators (commit filter, file tree search, keyboard shortcuts, expand full-width) speed power users without cluttering default reading flow.
8. **Aesthetic and minimalist design (R-40):** Remove every word, sheet subtitle, decorative card, and badge whose removal leaves the screen equally clear.
9. **Help users recognize, diagnose, and recover from errors:** Error states explain what failed in plain language, preserve local drafts, and offer direct Retry or fallback links.
10. **Help and documentation:** Inline one-line clarification only when policy or irreversible consequences require it.

### C. Cognitive Load & Working Memory (Cowan ≤4 Rule)
- **≤4 simultaneous choices** at any toolbar cluster or decision point (1 primary CTA, 1–2 secondary, overflow in `⋯`).
- **Zero extraneous load:** Flag jargon walls, competing colored badge clusters, and multi-task cramming inside narrow `≤500px` drawers/rails.

---

## Gate 3 — Majority-Benchmark Feature Restraint

Compare every non-trivial control, tab, and panel against Mikka's pinned top-product authority (`2026-11-27-1409`: ChatGPT/Codex, Claude/Claude Code, Capy, Cursor, Linear) and ≥3 top-tier domain benchmarks verified via Mobbin or public product docs.

- **Keep:** Capabilities adopted by the **majority** of top benchmarks, or explicitly requested by Alex.
- **Cut / Challenge:**
  - Single-vendor gimmicks requiring heavy proprietary infrastructure (e.g., an inline CI terminal log stream, a per-PR autonomous daemon toggle).
  - Controls placed in viewports where benchmarks omit them (e.g., a multi-action Review dropdown inside a `500px` split drawer where benchmarks keep one primary CTA).
  - Decorative summary cards or redundant metadata pills inflating headers.

---

## Gate 4 — Missing-Data & Edge-Case Reality

Never pass a prototype that works only on curated demo data. Verify:
1. **Nullable links & sparse payloads:** Prototype shows honest degradation when optional objects are absent — no linked Task, no linked `线程`, no Labels, no Reviewers, empty Check `output.title`, or empty PR body.
2. **Core states covered:** Height-matched loading skeleton, first-run/unconnected empty state, filtered empty state (preserving active filter chips + Reset), and load/mutation error state (preserving local draft).
3. **Realistic text & arithmetic:** Long titles, file paths, and localized (`zh-CN` / `en`) labels truncate cleanly without pushing buttons off-screen; visible badges match rendered item counts; file/diff totals add up identically across header, tree, and commit views.

---

## Gate 5 — Design System, Visual Hierarchy & Geometry

- **Design-system unity:** Honors `mikka-hosted-ui/docs/design/` (`design-system.md`, `rules.md`, `components.md`, `copy.md`), authentic shell layout (R-35), Light & Dark token parity, radii, control heights, and readable typography floor (`≥11px`).
- **Shape & layout precision:** Fixed dimensions for avatars, icons, and checkboxes (no squashed ovals/slivers); aligned columns across cards; single-row tab strips with zero clipping; popovers/menus anchored flush to their exact trigger.
- **Clean typography & copy hygiene:** Zero clipped characters, zero dropped CJK glyphs, zero single-character widow wraps, and zero internal rule IDs (e.g., `R-40`, `P-14`) or competitor names leaked into visible copy or layer labels.
