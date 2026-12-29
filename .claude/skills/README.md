# Project skills

Core Agent Skills for public `aspectly-labs/Mikka` (**19 skills** in `.claude/skills/`,
plus standalone [`.agents/skills/local-first`](../../.agents/skills/local-first/SKILL.md);
11 skills in `.claude/skills/` are exposed to Codex via `.agents/skills/*` symlinks).

These files are review and implementation checklists — not application runtime code —
and contain zero executable scripts. `AGENTS.md`, Mikka's Tier 1 Living Standards,
and Tier 3 CI gates always win over a skill. Shared Web and Electron UI standards
live in `aspectly-labs/Mikka-frontend` (`DESIGN.md`, `ARCHITECTURE.md`,
`docs/engineering/quality-gates.md`); native mobile is archived (`docs/design/mobile.md`).

## Invocation split (context-load budget)

Per [`writing-for-agents`](writing-for-agents/SKILL-MECHANICS.md), only skills that
agents must discover autonomously remain model-invoked (**15** skills, including
`local-first`). Occasional, manual, or branch-routed skills set
`disable-model-invocation: true` (**5** skills: `improve-codebase-architecture`,
`incident`, `skills-audit`, `stripe-best-practices`, `update-docs`) so they pay
zero permanent context load and are reached via `/<skill>` or the `AGENTS.md`
branch table.

## Vendored upstream skills (11)

| Source | Commit | License | Skills |
| --- | --- | --- | --- |
| [AllThingsSmitty/proven-skills](https://github.com/AllThingsSmitty/proven-skills) | `5b74885f7e0568565c04534831cb73eaffd4c0e4` | MIT, (c) 2026 Matt Smith | `incident` *(user-invoked; referenced by `mikka-cloud/docs/operations/observability.md`)* |
| [mattpocock/skills](https://github.com/mattpocock/skills) | `4ae2317ddb22b046e26455e4f9c9b3aaaf62212d` | MIT, (c) 2026 Matt Pocock | `codebase-design`, `diagnosing-bugs`, `domain-modeling`, `improve-codebase-architecture` *(user-invoked)*, `tdd`, `writing-for-agents` (`diagnosing-bugs/scripts/hitl-loop.template.sh` omitted under the no-scripts rule) |
| [obra/superpowers](https://github.com/obra/superpowers) | `2ce8aa15d05bd57213e6f746f953aafb7ded7a8b` | MIT, (c) 2025 Jesse Vincent | `verification-before-completion` |
| [warpdotdev/common-skills](https://github.com/warpdotdev/common-skills) | `8792394ff1b655e0af451b8fabb68ef0cfcbd208` | MIT, (c) 2026 Denver Technologies, Inc. | `merge-risk` |
| [gannonh/skills](https://github.com/gannonh/skills) | `2ef000341d4e60af00e8934ba1d4cfef82b63b13` | MIT, (c) 2026 Gannon Hall | `update-docs` *(user-invoked)* |
| [openclaw/openclaw](https://github.com/openclaw/openclaw) | `4947e40db109a28c1fbdcf692eb431db19d46720` | MIT, (c) 2026 OpenClaw Foundation | `test-audit` (with Mikka entry-point note in `SKILL.md` and companion [`test-audit/README.md`](test-audit/README.md)) |

Full license texts live in [`../skill-licenses/`](../skill-licenses/). The
`update-docs` and `test-audit` licenses are also retained in their directories:
[`update-docs/LICENSE.md`](update-docs/LICENSE.md) and
[`test-audit/LICENSE.md`](test-audit/LICENSE.md).

## Stack-pinned skills (4)

Pinned to upstream commits for Mikka's active backend/infra stack (Cloudflare
Workers + Durable Objects + Wrangler, Stripe billing):

| Source repository | Commit | Skills |
| --- | --- | --- |
| [cloudflare/skills](https://github.com/cloudflare/skills) | `c430dd965cea3a8faf0ef035e3b3d73b38518081` | `cloudflare-durable-objects`, `cloudflare-workers-best-practices`, `wrangler` |
| [stripe/ai](https://github.com/stripe/ai) | `e9deec62821ca59aa6ca18b4d243c9ced389cd54` | `stripe-best-practices` *(user-invoked)* |

## Mikka-authored skills & procedural adapters (4 + standalone `local-first`)

Pure-Markdown Mikka-authored skills with zero scripts. `AGENTS.md`, domain,
permission, and public/private boundary rules always take precedence.

| Mikka skill | Function | Upstream / provenance |
| --- | --- | --- |
| [`acceptance`](acceptance/SKILL.md) | Separate runner/checker acceptance plan reviews and final evidence verdicts (canonical rules in `.agents/acceptance/PROCESS.md` & `PROJECT.md`); linked from `.agents/skills/acceptance` | Mikka-owned |
| [`product-design`](product-design/SKILL.md) | Stage 1 pre-design framing (`Discover`/`Frame`/`Materialize`, `P-14`, Real API Allowed-Claims, majority-benchmark intersection, early Distill/Clarify); linked from `.agents/skills/product-design` | Inspired by `lobehub/lobehub` `product-design` (`061f4d9`) & Mikka framing methodology (original Markdown adaptation, zero scripts) |
| [`deep-review`](deep-review/SKILL.md) | Independent multi-agent diff/PR review (Light default + explicit Deep parallel wave, Subtraction-First gate, adversarial verification, 9 Mikka-calibrated dimensions); linked from `.agents/skills/deep-review` | Inspired by `lobehub/lobehub` `deep-review` (`061f4d9`, original Mikka adaptation, zero scripts) |
| [`skills-audit`](skills-audit/SKILL.md) | Inventory, symlink integrity, overlap routing, safe pruning, and living-log `since`/`holds-while` freshness audit *(user-invoked)*; linked from `.agents/skills/skills-audit` | Mikka-owned |
| [`local-first`](../../.agents/skills/local-first/SKILL.md) | Nx-affected test selection, isolated local verification, and exact-source CI handoff | Mikka-owned (standalone in `.agents/skills/`) |

## Which skill to use

| Domain / job | Canonical entry point (start here) | Subordinate references (load when routed or scoped) | Authority rule |
| --- | --- | --- | --- |
| **Product framing** | `product-design` | `domain-modeling`, `codebase-design` | Real API Allowed-Claims (`P-14`), `docs/design/glossary.md`, and `Mikka-frontend/DESIGN.md` win |
| **Architecture subtraction & deep modules** | `improve-codebase-architecture` + `codebase-design` | `domain-modeling`, `tdd` | Standing Rule #9, `docs/architecture/anti-bloat-and-boundaries.md#7-architecture-subtraction-playbook`, and `HANDBOOK.md#module-replacement-and-retirement` win |
| **Testing & local-first CI** | `.agents/skills/local-first` + `test-audit` | `tdd`, `acceptance` | Pin exact SHAs; verify locally in cloud Linux before Ready |
| **PR & code review** | `deep-review` + `merge-risk` | `verification-before-completion` | Merge only through `@Mergifyio queue` (`2026-11-29-1700`); verify claims against live diff and test output |
| **Debugging & incidents** | `diagnosing-bugs` (active outages: `incident` → `diagnosing-bugs`) | `verification-before-completion` | Reproduce red→green first; convert outages into Stage 1–5 gates per `HANDBOOK.md` Stage 6 |
| **Cloudflare & Stripe billing** | `cloudflare-workers-best-practices`, `stripe-best-practices` | `cloudflare-durable-objects`, `wrangler` | `AGENTS.md` cloud boundaries, `scripts/cloud-boundary-policy.mjs`, and `pnpm check:stripe-api-contract` win |
| **Docs & harness governance** | `update-docs` + `writing-for-agents` + `skills-audit` | — | `HANDBOOK.md` Three-Tier architecture + Escalation Ladder (`structure > lint > rule > style`) win |

## Pruning history

### 2026-12-29 — Full harness ablation (45 → 20 skills; -83% always-loaded description load)

Ablated every skill, living log entry, and harness scaffold added across 2026 against current frontier model baselines, Tier 3 CI gates, and Mikka's active repo split (`Mikka` backend/daemon + `Mikka-frontend` Web/Electron UI + archived native iOS + retired `mikka-hosted-ui` / `MikkaUI`):

- **Retired native iOS & `mikka-hosted-ui` UI/browser skills (9 + 3 orphaned licenses):** `expo-overview`, `swiftui-expert-skill`, `frontend-design`, `mikka-competitor-redteam-gate`, `mikka-ux-quality-audit`, `mikka-zero-base-ui-review`, `mikka-action-coverage`, `mikka-browser-qa`, `agent-browser`.
- **Unused Spec Kit ceremony (9 duplicated skills × 2 roots = 18 dirs + `.specify/`):** `speckit-analyze`, `speckit-checklist`, `speckit-clarify`, `speckit-constitution`, `speckit-converge`, `speckit-implement`, `speckit-plan`, `speckit-specify`, `speckit-tasks` (0 specs ever committed across 1,200+ PRs; Adopt/Reuse Over Hand-Rolling and the Architecture Approval Gate remain enforced directly in `AGENTS.md`, `HANDBOOK.md`, `CODEOWNERS`, and `scripts/ci/architecture-approval-gate.mjs`).
- **Baseline no-ops, dead upstream pointers, and competing entry points (7 + 1 orphaned license):** `technical-documentation` (987c generic style guide + unvendored sibling refs), `neon-postgres` (unvendored parent `neon`/`neon-auth` + unpinned CLI install command), `postgresql-table-design` + `db-review` + `perf` + `security` (generic 101 checklists superseded by frontier baselines + Mikka's Tier 3 mechanical policies and `deep-review`), `code-review` (competing entry point with dead `/setup-matt-pocock-skills` ref, subsumed by `deep-review`).
- **Invocation tightening:** set `disable-model-invocation: true` on `incident`, `skills-audit`, `stripe-best-practices`, and `update-docs` (joining `improve-codebase-architecture`).

### 2026-12-02 — Initial catalog prune (150 → 35 skills)

Removed 115 redundant, off-stack, or UI-only skills, 7 orphaned `.claude/skill-licenses/` entries, and `.claude/commands/interface-design/` (see git commit `8d1e439767`).

## Updating

Replace a whole skill directory from a new pinned upstream commit, update the
tables above, and keep the upstream license in `../skill-licenses/` (or in the
skill directory). Mikka-authored skills in public `aspectly-labs/Mikka` remain
pure Markdown with zero scripts. Do not add a skill that tells the agent to
invoke skills unconditionally, and run `skills-audit` before adding or pruning
skills to prevent competing entry points or dead links.
