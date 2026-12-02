---
name: figma-prototype-review
description: >-
  Gate a Mikka Figma prototype or UI mockup for implementation readiness before
  coding or stakeholder handoff. Verifies every screen against real backend and
  upstream APIs, mental-model and Nielsen 10 usability (<=4 cognitive load),
  majority-benchmark restraint, edge-case data, and Mikka design-system geometry
  via an isolated PASS/FAIL review loop.
---

# Figma Prototype Review

Stage 3 quality gate in Mikka's 5-stage design & review loop (`product-design` → `mikka-ux` → `mikka-design-prototype` / **`figma-prototype-review`** → `mikka-ux-audit` + `impeccable-audit` → `deep-review`).

Gate every Figma screen or interactive prototype for **implementation readiness** before writing UI code in `mikka-hosted-ui` or handing off to Alex.

## Hard Invariants

1. **Isolated reviewer (anti self-approval).** Delegate the audit to a separate subagent that did not author the Figma screens or prototype. Never rubber-stamp inline in the author's context. If no subagent tool exists in the session, lead the report with `⚠️ DEGRADED: single-context (<reason>)` — never degrade silently.
2. **Primary evidence only (anti-hallucination).** Inspect actual rendered screenshots (Figma `get_screenshot` / exported PNGs) **and** real Mikka backend routes, Drizzle schemas, or live upstream API payloads with surrounding codebase context. Never grade from memory, descriptions, or idealized demo assumptions.
3. **Domain constrains claims; user task organizes IA (`P-14`).** What Mikka's backend and upstream APIs actually model caps what the prototype may claim; the user's retrieval and decision task organizes layout and surface contracts.
4. **Binary gate.** Every review ends with `VERDICT: PASS` or `VERDICT: FAIL`. Any P0 finding forces `VERDICT: FAIL`. Loop fix → re-export PNG → re-audit in an isolated pass until `VERDICT: PASS`.

## Workflow

### Step 1 — Gather Ground Truth (Design + Reality)
1. Collect every screen's Figma node ID (or prototype URL/state) and fresh rendered PNGs (`Light` + `Dark`, desktop + narrow rail/mobile when applicable); inspect every PNG visually.
2. Read the actual Mikka backend routes (`app/api/`, `apps/api/`, `lib/`), Drizzle schemas (`drizzle/`), `docs/design/glossary.md`, applicable `docs/design/decisions/`, and real upstream API payloads (e.g., `gh api`) backing the surface. Record which fields are guaranteed, optional/nullable, or absent.
3. Anchor feature restraint against Mikka's pinned top-product authority (`mikka-hosted-ui/docs/design/decisions/2026-11-27-1409-top-products-over-paid-blocks.md`) and ≥3 top-tier benchmark products (via Mobbin screenshots, public docs, or private `mikka-hosted-ui/docs/research/`). Keep competitor source internals out of public `Mikka`.

*Done when*: every target PNG is visually inspected, real API field availability is tabulated, and ≥3 benchmarks are named.

### Step 2 — Audit All 5 Gates in Order
Read [`references/rubric.md`](references/rubric.md) in full and evaluate every screen and cross-screen flow against all 5 gates — **resolve structural and feasibility failures before polishing aesthetics**:

1. **Gate 1 · API & Implementation Reality (Zero Vaporware)** — Every displayed text block, status subtitle, toggle, counter, and button maps to a real Mikka/upstream API field or write endpoint, or is isolated on an explicit `Future / Out-of-Scope` section.
2. **Gate 2 · Mental Model, Nielsen's 10 Heuristics & Cognitive Load ≤4** — Every control's meaning, scope, and consequence is clear in 2 seconds; Mikka glossary terms match (`线程`, `群聊`); zero ambiguous verbs or competing primary buttons; ≤4 choices per decision point.
3. **Gate 3 · Majority-Benchmark Feature Restraint** — Every non-trivial module is justified by majority adoption across top benchmarks or an explicit Alex decision; single-vendor gimmicks and narrow-pane cramming are cut.
4. **Gate 4 · Missing-Data & Edge-Case Reality** — Every nullable link (unlinked task/thread, empty upstream metadata), core state (loading, first-run empty, filtered empty, error preserving draft), long string, and count totals hold up honestly.
5. **Gate 5 · Design System, Visual Hierarchy & Geometry** — Matches `mikka-hosted-ui/docs/design/` tokens (Light & Dark parity), typography floor, fixed avatar/control geometry, flush popover anchoring, zero clipping/widow wraps, and zero internal rule IDs in visible copy.

*Done when*: every data-bearing element is cross-checked against real API fields and all 5 gates have explicit pass/fail findings.

### Step 3 — Emit Structured Verdict Report
Output a concise report containing:
1. **Reviewer Provenance**: `Method: isolated subagent` or `⚠️ DEGRADED: single-context (<reason>)`.
2. **Audit Scope & Ground Truth Checked**: Figma nodes/screenshots inspected, real Mikka routes/schemas/upstream APIs verified, and ≥3 benchmark products compared.
3. **P0 Blockers (Must Fix Before PASS)**: each item states `Screen / Node`, `Gate`, `Evidence` (visual + API/benchmark), `Why It Fails Users or Engineering`, and `Exact Cut or Fix`.
4. **P1 Polish**: non-blocking refinements worth bundling into the fix pass.
5. **Cut List (Vaporware / Bloat Removed)**: explicit elements to delete rather than polish.
6. **Final Line**: `VERDICT: PASS` (zero P0 blockers) or `VERDICT: FAIL`.

Completion criterion: every screen visually inspected, every data-bearing widget cross-checked against real APIs, all 5 gates explicitly evaluated, and zero P0 blockers remaining before `VERDICT: PASS`.
