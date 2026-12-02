# Critique Rubric — Cognitive Load, Nielsen 10 & Personas (Mikka)

Consult this rubric during `impeccable-audit` **Critique** mode (ideally inside an isolated reviewer subagent). Score honestly: `4` means genuinely excellent, never "acceptable."

---

## 1. Cognitive Load & Working Memory (Cowan ≤4 Rule)

Separate three load types:
- **Intrinsic load** (inherent task complexity): manage via progressive disclosure, smart defaults, and step sequencing.
- **Extraneous load** (design-inflicted friction): **eliminate ruthlessly** — unclear labels, competing buttons, visual noise floors, hidden navigation, context switching.
- **Germane load** (learning toward mastery): support via consistent patterns across Web, Desktop, and iOS.

### Working Memory Ceiling (≤4 Items)
Count distinct options, actions, or metadata dimensions competing simultaneously at every decision point:
- **≤4 items**: within working memory limits.
- **5–7 items**: strained — group or disclose progressively.
- **8+ items**: overloaded — users hesitate, misclick, or skip.

Apply directly to Mikka chrome:
- **Toolbars & headers**: 1 primary CTA, 1–2 secondary controls, overflow in `⋯`.
- **Narrow split drawers/rails (`≤500px`)**: single primary action; keep multi-control review or filter bars in full-width views.
- **Settings & sidebars**: ≤4–5 sibling choices per group before grouping under clear section headers.

### 8-Item Cognitive Load Checklist
Count failed checks (`0–1` low/good, `2–3` moderate/fix soon, `4+` high/P1–P0 blocker):

- [ ] **Single focus**: user completes primary task without competing banners or decorative cards.
- [ ] **Chunking**: metadata and controls group in chunks of ≤4 items.
- [ ] **Visual grouping**: related controls share proximity or container structure; unrelated controls stay separated.
- [ ] **Clear hierarchy**: one dominant primary element, muted secondary metadata.
- [ ] **One decision at a time**: user does not read, configure, and navigate simultaneously in one cramped pane.
- [ ] **Minimal choices**: ≤4 visible choices at each decision point.
- [ ] **Zero memory bridge**: user never memorizes state from a prior tab/drawer to act here.
- [ ] **Progressive disclosure**: audit logs, raw tool arguments, and secondary history stay one click away.

### 8 Common Cognitive Load Violations
1. **Wall of Options** (10+ flat choices → searchable combobox or grouped categories).
2. **Memory Bridge** (forcing recall across tabs → co-locate decision proof beside the item).
3. **Hidden Navigation** (unclear current workspace/object/mode → visible active state or breadcrumb).
4. **Jargon Barrier** (internal table/protocol nouns → Mikka glossary terms in user language).
5. **Visual Noise Floor** (equal-weight badges/pills everywhere → reserve accent for the primary state/CTA).
6. **Inconsistent Pattern** (same action works differently between drawer and full page → unify behavior).
7. **Multi-Task Demand** (inline mini-chat competing with split workspace → single mental model).
8. **Context Switch** (jumping tabs to verify proof → attach proof directly to each lookup object).

---

## 2. Nielsen's 10 Usability Heuristics (0–4 Scale)

Score each applicable heuristic (`0` broken, `1` major gaps, `2` partial, `3` good with minor gaps, `4` excellent; use `n/a` only when genuinely inapplicable). For every score `< 4`, cite the exact findings whose fixes raise it by +1 (`F2, F5 → 3`).

| # | Heuristic | What to Verify in Mikka |
| --- | --- | --- |
| 1 | **Visibility of System Status** | Distinct honest cues for running, `Needs you`, `Waiting`, passed, failed, blocked; inline mutation feedback; no fake progress. |
| 2 | **Match System & Real World** | Mikka glossary (`线程`, `群聊`, Environment vs Project); concrete outcome verbs; natural scan order. |
| 3 | **User Control & Freedom** | Clean `Esc`/Cancel, back-to-list, clear filters/search, stop running reply, undo/non-destructive escapes. |
| 4 | **Consistency & Standards** | Same component and behavior across Web, Electron, mobile, standalone view, and split rail; top-product alignment (`2026-11-27-1409`). |
| 5 | **Error Prevention** | Policy-blocked actions visually disabled with explanation; destructive confirmations name exact target & consequence; drafts preserved. |
| 6 | **Recognition Rather Than Recall** | Visible linkage state (linked Task/`线程` vs standalone), persistent form labels (never placeholder-only), clear active filters. |
| 7 | **Flexibility & Efficiency** | Keyboard shortcuts, searchable pickers at 50+ items, expand-to-full-width, quick commit/file filters without cluttering novices. |
| 8 | **Aesthetic & Minimalist Design** | R-40 discipline: zero dialog subtitles, zero redundant prefixes/badges, zero decorative chrome. |
| 9 | **Error Recognition & Recovery** | Plain localized `RunErrors.*`, pinpoints cause + next recovery action, never wipes user draft on failure. |
| 10 | **Help & Documentation** | Concise inline policy note only where irreversible behavior or workspace policy requires explanation. |

**Bands (out of 40, scaled if any `n/a`)**: `36–40` Excellent · `28–35` Good · `20–27` Needs work · `<20` Blocking redesign/fix required.

---

## 3. Mikka Persona Walkthroughs

Pick 2–3 relevant personas and walk the primary task end-to-end; report concrete red flags only:

1. **Impatient Power Engineer**: skips hints, drives by keyboard (`Esc`, `Enter`, search), expects instant scan and zero extra modal hops. *Red flags*: forced onboarding, missing keyboard dismiss, slow unskippable transitions, flat unsearchable pickers.
2. **First-Time Team Member**: reads labels literally, unsure how Bots, Environments, Tasks, and `线程` connect. *Red flags*: unlabeled icon-only navigation, ambiguous verbs (`审阅`, `管理`), unclear destination of a composer or CTA.
3. **Keyboard / Screen-Reader User**: tabs linearly, zooms to 200%, relies on focus rings, ARIA names, and non-color state cues. *Red flags*: click-only `div` controls, missing focus rings, color-only status dots, contrast `<4.5:1`.
4. **Edge-Case Stress Tester**: opens unlinked PRs, 100-char titles, `zh-CN` + emoji, 100+ items, triggers 403/500/offline mid-draft, refreshes mid-flow. *Red flags*: broken flex overflow, wiped drafts, silent failures, misleading counts.
5. **On-the-Go Mobile User (`390×844` / iOS)**: one-handed thumb use, frequent app switches, swipe gestures. *Red flags*: primary controls stuck out of reach, `<44×44pt` touch targets, broken swipe-to-close bounds, lost scroll/draft state.
