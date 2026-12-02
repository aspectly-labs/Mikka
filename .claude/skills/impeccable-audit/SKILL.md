---
name: impeccable-audit
description: >-
  Audit and refine Mikka interface craft, cognitive load (<=4), copy clarity,
  and edge-case resilience via Critique, Craft Floor, Distill, Clarify, and
  Harden lenses. Keeps Mikka's docs/design/ and top-product references supreme;
  forbids re-theming, marketing modes, and upstream scripts.
---

# Impeccable Audit — Mikka Adapter

Stage 4 craft & critique lens in Mikka's 5-stage design & review loop (`product-design` → `mikka-ux` → `mikka-design-prototype` / `figma-prototype-review` → `mikka-ux-audit` + **`impeccable-audit`** → `deep-review`).

Mikka-authored adaptation inspired by `pbakaus/impeccable` — pure markdown checklists with **zero** upstream CLI binaries, setup scripts, or browser-injection overlays.

## Authority & Hard Guardrails

1. **Mikka authority wins always.** `mikka-hosted-ui/docs/design/` (`rules.md`, `design-system.md`, `components.md`, `copy.md`, `brand.md`), `docs/design/glossary.md`, and pinned top-product references (`mikka-hosted-ui/docs/design/decisions/2026-11-27-1409-top-products-over-paid-blocks.md`: ChatGPT/Codex, Claude/Claude Code, Capy, Cursor, Linear) outrank every generic craft heuristic. The operating surface is a dense coding/work SaaS — never restyle shell layout (R-35) or regenerate tokens, palette, fonts, or paid-block themes away from the pinned reference.
2. **Forbidden upstream modes.** Never invoke, emulate, or recommend Impeccable's `bolder`, `colorize`, `delight`, `init`, or upstream CLI/setup scripts (`impeccable detect`, `impeccable live-server`, `impeccable font-fetch`, `.impeccable/` storage). Those modes target marketing/greenfield theming and conflict with Mikka's locked design system and no-scripts skill policy.
3. **Isolated critique (anti self-approval).** Run **Critique** in an isolated subagent that did not author the screen. If the session exposes no subagent tool, lead the report with `⚠️ DEGRADED: single-context (<reason>)` — never degrade silently.
4. **Rendered evidence only.** Inspect actual compiled official-build screenshots (`Light` + `Dark`, desktop + narrow rail / `390×844` mobile) or accessibility trees. If only source code or an old screenshot was read, explicitly label every visual claim `unverified`.

## Five Allowed Lenses

Select only the lens(es) needed for the task and load the matching reference file:

| Lens | Goal | Reference to Load |
| --- | --- | --- |
| **Critique** | Measure Cognitive Load (`≤4` working-memory rule), score Nielsen's 10 Heuristics (`0–4`), and walk Mikka personas | [`references/critique-rubric.md`](references/critique-rubric.md) |
| **Craft Floor** | Verify dense-SaaS fundamentals (contrast, spacing rhythm, type floor, states, browser surfaces) and refuse AI-slop defaults | [`references/craft-distill-clarify-harden.md`](references/craft-distill-clarify-harden.md#1-craft-floor) |
| **Distill** | Strip redundant chrome, flatten nested containers, enforce 1 primary CTA + ≤4 choices, align with R-40 | [`references/craft-distill-clarify-harden.md`](references/craft-distill-clarify-harden.md#2-distill--ruthless-simplification) |
| **Clarify** | Sharpen labels, verbs, errors, and state copy under Mikka's glossary (`线程`/`群聊`) and R-40 | [`references/craft-distill-clarify-harden.md`](references/craft-distill-clarify-harden.md#3-clarify--unambiguous-ux-copy) |
| **Harden** | Stress-test null/missing data, overflow, `zh-CN`/`en` expansion, 50–1,000+ item scale, API failures preserving drafts, and keyboard/touch recovery | [`references/craft-distill-clarify-harden.md`](references/craft-distill-clarify-harden.md#4-harden--edge-case-resilience) |

## Workflow

### Step 1 — Pin Surface, Authority & Evidence
1. Record exact route/surface, viewport(s), theme (`Light` + `Dark`), pinned top-product authority, and source SHAs (`Mikka` + `mikka-hosted-ui`).
2. Inspect rendered screenshots and/or accessibility tree; flag `unverified` wherever rendered output is absent.

### Step 2 — Run Selected Lens(es)
1. For **Critique**, dispatch an isolated subagent reading [`references/critique-rubric.md`](references/critique-rubric.md) to produce Cognitive Load failure count, Nielsen 0–4 table, and persona red flags.
2. For **Craft Floor / Distill / Clarify / Harden**, read [`references/craft-distill-clarify-harden.md`](references/craft-distill-clarify-harden.md) and evaluate every rendered state, copy string, and worst-case data path.
3. Verify business/functional behavior parity before cosmetic refinement; route missing backend actions to [`mikka-action-coverage`](../mikka-action-coverage/SKILL.md) and unproven/hallucinated controls to [`mikka-zero-base-ui-review`](../mikka-zero-base-ui-review/SKILL.md).

### Step 3 — Emit Actionable Findings
Every finding MUST record:
- **Severity**: `P0` (blocks task / broken layout / WCAG A failure), `P1` (major friction / WCAG AA / cognitive overload), `P2` (minor annoyance), `P3` (tight polish; keep few).
- **Surface & Input**: exact route, viewport, theme, state, and screenshot or a11y evidence (or `unverified`).
- **Lens & Rule**: e.g., `Critique · Working Memory >4`, `Clarify · R-40`, `Harden · Null link`.
- **Existing Owner Component**: the canonical component in `mikka-hosted-ui` that implements the fix (never clone a parallel component; never authorize speculative full-screen redesigns).
- **Regression Plan**: concrete unit, Playwright + PG17, or visual check proving the fix holds.

*Done when*: provenance is declared (`isolated subagent` or `⚠️ DEGRADED`), selected lenses are fully scored with concrete evidence, zero forbidden re-theming modes were applied, and every finding names its owning component and regression proof.
