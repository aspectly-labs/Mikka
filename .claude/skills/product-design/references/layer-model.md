# Layer Model — Domain Reality to Surface Interaction

Separate four layers during framing so backend mechanism never leaks directly into UI chrome and surface wishes never fabricate backend reality.

## The Four Framing Layers

| Layer | Question It Answers | Authority & Evidence | What Belongs Here |
| --- | --- | --- | --- |
| **1. Domain / API Reality** *(Implementation model)* | What concepts, states, events, permissions, and upstream payloads actually exist? | The system: `docs/design/glossary.md`, `docs/design/decisions/`, `drizzle/`, API routes, upstream API contracts | Guaranteed vs nullable fields, write endpoints, state obligations, red lines (`P-01`..`P-06`) |
| **2. View Model** *(Bridge to mental model)* | What stable objects is the user trying to find, compare, or decide on — and what proof must sit beside each? | User evidence (`observed` / `reported` / `inferred`), JTBD circumstance | Lookup objects, first-scan questions (2–4), attached proof, single unambiguous mental model (`P-14`) |
| **3. Information Architecture** *(Represented structure)* | How are objects grouped, prioritized, disclosed, and bounded across viewports? | Product design + majority-benchmark restraint | Sections, hierarchy, triage vs drill-down (`P-07`..`P-09`, `P-13`), ≤4 choices, scope buckets (`✅`/`⚠️`/`❌`) |
| **4. Surface Interaction** *(Represented behavior)* | How do controls, states, copy, and tokens execute that IA across Web, Desktop, and iOS? | `mikka-hosted-ui/docs/design/` + top-product authority (`2026-11-27-1409`) | Handed off to private `.hosted-ui/.agents/skills/` (`mikka-ux`, `mikka-design-prototype`, `figma-prototype-review`, `mikka-ux-audit`, `impeccable-audit`) |

Cooper's guiding rule holds Layers 1–3 in balance:

> **Keep the represented model (Layers 3–4) as close to the user's mental model (Layer 2) as possible, and as far from the implementation model (Layer 1) as necessary — while never violating Layer 1's truth.**

---

## Four Cross-Model Misjudgments to Catch

1. **Reading Layer 1 from Layer 4** (*"The current screen doesn't show it, so the product doesn't have it"*).
   - **Guard**: Ground Layer 1 directly in routes, schemas, and domain docs every run (`P-04`).
2. **Copying Layer 1 straight into Layer 3** (*"Expose every DB table, run status, and execution attempt as top-level tabs"*).
   - **Guard**: Author Layer 2 from the user's lookup object and decision task (`P-14`), then derive Layer 3 from Layer 2.
3. **Drawing Layer 4 claims unsupported by Layer 1** (*"Add an Auto-fix switch, AI failure summary, or Squash button without checking endpoints or policy"*).
   - **Guard**: Run the Real API Allowed-Claims Checklist; cut vaporware or visibly tag `NEW` / `❌ Not modeled` (`P-05`, `P-06`).
4. **Assuming Layer 2 from Layer 1 or Layer 4** (*"The API returns 6 statuses, so users think in 6 statuses"*).
   - **Guard**: Tag every user-model statement as `observed`, `reported`, or `inferred`. Zero user evidence is an unexamined layer, not validation.

---

## Reality-Check Log Schema

Include a compact log in every `Frame` or `Materialize` deliverable so reviewers see which assumptions met ground truth:

| Assumption | Ground Truth (Domain Language) | Layer | Verdict | Pattern |
| --- | --- | --- | --- | --- |
| e.g., CI rows can show failure cause inline | Upstream check-run payloads frequently return empty `output.title` and `output.summary` | Domain / API | `Cut claim` (render status + link only) | `P-05` |
| e.g., PR drawer needs full review toolbar | Narrow `≤500px` split drawers hold 1 primary CTA in majority benchmarks | IA | `Demote` to full view / overflow | `P-08` |

Rules for the log:
- Write **Ground Truth** in domain/product language; discard pure code facts with no product meaning (e.g., which React hook fetches a query).
- Record **Coverage** below the table: exact routes, schemas, upstream payloads, roles, and states inspected; unavailable evidence; and remaining `inferred` claims. Zero new gaps proves only that none appeared in the inspected scope.
