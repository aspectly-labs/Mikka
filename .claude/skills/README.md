# Project skills

Core Agent Skills for public `aspectly-labs/Mikka` (35 skills in `.claude/skills/`,
plus standalone [`.agents/skills/local-first`](../../.agents/skills/local-first/SKILL.md);
16 skills in `.claude/skills/` are exposed to Codex via `.agents/skills/*` symlinks).

These files are review and implementation checklists — not application runtime code —
and contain zero executable scripts. `AGENTS.md` and Mikka's Tier 1 standards and
CI gates always win over a skill. No skill outranks the top-product reference: a
paid block or component (`BoardUI Pro`, `affectUI`, `beUI Pro`) is edited in place in
private `mikka-hosted-ui` to match ChatGPT / Codex, Claude / Claude Code, Capy, or
Linear, and a skill's visual craft advice applies only where that reference is silent
(`mikka-hosted-ui/docs/design/decisions/2026-11-27-1409-top-products-over-paid-blocks.md`).

UI-specific design, Figma, prototype, and craft-critique skills (`mikka-ux`,
`mikka-design-prototype`, `figma-prototype-review`, `mikka-ux-audit`,
`impeccable-audit`, `interface-design`, `kubai-design-tips`) live in private
`mikka-hosted-ui` under `.hosted-ui/.agents/design-loop/`, `.hosted-ui/.agents/skills/`,
and `.hosted-ui/.claude/skills/` alongside `mikka-hosted-ui/docs/design/`.

## Vendored upstream skills (19)

| Source | Commit | License | Skills |
| --- | --- | --- | --- |
| [AllThingsSmitty/proven-skills](https://github.com/AllThingsSmitty/proven-skills) | `5b74885f7e0568565c04534831cb73eaffd4c0e4` | MIT, (c) 2026 Matt Smith | `db-review`, `incident`, `perf`, `security` |
| [mattpocock/skills](https://github.com/mattpocock/skills) | `4ae2317ddb22b046e26455e4f9c9b3aaaf62212d` | MIT, (c) 2026 Matt Pocock | `code-review` (with Mikka subtraction-first gate in `SKILL.md`), `codebase-design`, `diagnosing-bugs`, `domain-modeling`, `improve-codebase-architecture`, `tdd`, `writing-for-agents` (`diagnosing-bugs/scripts/hitl-loop.template.sh` omitted under the no-scripts rule) |
| [obra/superpowers](https://github.com/obra/superpowers) | `2ce8aa15d05bd57213e6f746f953aafb7ded7a8b` | MIT, (c) 2025 Jesse Vincent | `verification-before-completion` |
| [expo/skills](https://github.com/expo/skills) | `a9e5bd3fa00b4e61f632e43f85da73aee1942582` | MIT, (c) 2025-present 650 Industries, Inc. (Expo) | `expo-overview` |
| [warpdotdev/common-skills](https://github.com/warpdotdev/common-skills) | `8792394ff1b655e0af451b8fabb68ef0cfcbd208` | MIT, (c) 2026 Denver Technologies, Inc. | `merge-risk` |
| [avdlee/swiftui-agent-skill](https://github.com/avdlee/swiftui-agent-skill) | `62bd760f005093d1e2e4de5db156e456a5f96400` | MIT, (c) 2026 Antoine van der Lee | `swiftui-expert-skill` (upstream `scripts/` omitted under the no-scripts rule) |
| [gannonh/skills](https://github.com/gannonh/skills) | `2ef000341d4e60af00e8934ba1d4cfef82b63b13` | MIT, (c) 2026 Gannon Hall | `update-docs` |
| [wondelai/skills](https://github.com/wondelai/skills) | `6621b1f32cca2b9b17d7a18c076bf6e7da83f8a6` | MIT, (c) 2025 Wondel.ai sp. z o.o. (Google guide attribution retained in `SKILL.md`) | `technical-documentation` |
| [openclaw/openclaw](https://github.com/openclaw/openclaw) | `4947e40db109a28c1fbdcf692eb431db19d46720` | MIT, (c) 2026 OpenClaw Foundation | `test-audit` (with Mikka entry-point note in `SKILL.md` and companion [`test-audit/README.md`](test-audit/README.md)) |
| [anthropics/claude-plugins-public](https://github.com/anthropics/claude-plugins-public) (`plugins/frontend-design/skills/frontend-design/`) | `30202c767cfaf325212b3921ab484f83adaec850` (plugin version 1.1.1) | Apache-2.0, Anthropic | `frontend-design` (design judgement and generated-page tell checklist; `mikka-hosted-ui/docs/design/` and top-product references still decide) |

Full license texts are in [`../skill-licenses/`](../skill-licenses/). The
`update-docs`, `test-audit`, and `frontend-design` licenses are also retained in
their skill directories: [`update-docs/LICENSE.md`](update-docs/LICENSE.md),
[`test-audit/LICENSE.md`](test-audit/LICENSE.md), and
[`frontend-design/LICENSE.txt`](frontend-design/LICENSE.txt) (mirrored at
[`../skill-licenses/anthropic-frontend-design/LICENSE`](../skill-licenses/anthropic-frontend-design/LICENSE)).

## Stack-pinned skills from Capy Explore catalog (7)

Pinned to the upstream commits recorded when vendored on 2026-11-19 and pruned on
2026-12-02 to Mikka's active backend/infra stack (PostgreSQL + Neon + Drizzle,
Cloudflare Workers + Durable Objects + Wrangler, Stripe, and browser QA):

| Source repository | Commit | Skills |
| --- | --- | --- |
| [cloudflare/skills](https://github.com/cloudflare/skills) | `c430dd965cea3a8faf0ef035e3b3d73b38518081` | `cloudflare-durable-objects`, `cloudflare-workers-best-practices`, `wrangler` |
| [neondatabase/agent-skills](https://github.com/neondatabase/agent-skills) | `bfd013c352ed31b57a573e4f60263afc5fdd7f7a` | `neon-postgres` |
| [stripe/ai](https://github.com/stripe/ai) | `e9deec62821ca59aa6ca18b4d243c9ced389cd54` | `stripe-best-practices` |
| [vercel-labs/agent-browser](https://github.com/vercel-labs/agent-browser) | `b06e2533ba9b3823b8a96c859d455cb55f4d7893` | `agent-browser` |
| [wshobson/agents](https://github.com/wshobson/agents) | `46891e7e60da0e52baf1050b7b6391b64e84c6d9` | `postgresql-table-design` |

## Mikka-authored skills & procedural adapters (9)

Pure-Markdown Mikka-authored skills with zero scripts. Existing `AGENTS.md`,
domain, permission, and public/private repository split constraints always take
precedence.

| Mikka skill | Function | Upstream / provenance |
| --- | --- | --- |
| [`acceptance`](acceptance/SKILL.md) | Separate runner/checker acceptance plan reviews and final evidence verdicts (canonical rules in `.agents/acceptance/PROCESS.md` & `PROJECT.md`); linked from `.agents/skills/acceptance` | Mikka-owned |
| [`product-design`](product-design/SKILL.md) | Stage 1 pre-design framing (`Discover`/`Frame`/`Materialize`, `P-14`, Real API Allowed-Claims, majority-benchmark intersection, early Distill/Clarify); linked from `.agents/skills/product-design` | Inspired by [lobehub/lobehub `product-design` at 061f4d9](https://github.com/lobehub/lobehub/tree/061f4d9fa334d5555b06bd7d95a0ce6078e9153c/.agents/skills/product-design) & Mikka framing methodology (original Markdown adaptation, zero scripts) |
| [`deep-review`](deep-review/SKILL.md) | Stage 5 independent multi-agent diff/PR review (Light default + explicit Deep parallel wave, adversarial verification, global consolidation, 9 Mikka-calibrated dimensions, mandatory subtraction-first ("删减反证") speculative-defense P1 audit); linked from `.agents/skills/deep-review` | Inspired by [lobehub/lobehub `deep-review` at 061f4d9](https://github.com/lobehub/lobehub/tree/061f4d9fa334d5555b06bd7d95a0ce6078e9153c/.agents/skills/deep-review) (original Mikka adaptation, zero scripts) |
| [`mikka-zero-base-ui-review`](mikka-zero-base-ui-review/SKILL.md) | Zero-base UI provenance, DOM geometry, and fresh-auditor screenshot review; linked from `.agents/skills/mikka-zero-base-ui-review` | Mikka-owned |
| [`mikka-competitor-redteam-gate`](mikka-competitor-redteam-gate/SKILL.md) | Competitor-benchmarked pre-ship UI/UX red-team gate (Mobbin, Apple HIG, rendered visual proof); linked from `.agents/skills/mikka-competitor-redteam-gate` | Mikka-owned |
| [`mikka-ux-quality-audit`](mikka-ux-quality-audit/SKILL.md) | Cross-domain UX/functional quality router, severity, evidence, and issue/PR lifecycle | Mikka-owned |
| [`mikka-action-coverage`](mikka-action-coverage/SKILL.md) | Two-way backend command ↔ authorized UI affordance and durable effect audit | Mikka-owned (#2212/#1979/#1980) |
| [`mikka-browser-qa`](mikka-browser-qa/SKILL.md) | Source-pinned official renderer/browser observations; optional `agent-browser` CLI when already installed | Adapted from [agent-browser at f88c40b](https://github.com/vercel-labs/agent-browser/tree/f88c40b7ed7c2344af54b804b440b11169f98906), Apache-2.0 |
| [`skills-audit`](skills-audit/SKILL.md) | Inventory, symlink integrity, overlap routing, safe pruning, and living-log `since`/`holds-while` freshness audit; linked from `.agents/skills/skills-audit` | Mikka-owned |

## Which skill to use

- **5-stage design & review loop**:
  - **Stage 1 · Frame (public `Mikka`)** — [`product-design`](product-design/SKILL.md): pre-design domain/API grounding (`P-14`), Real API Allowed-Claims Checklist, single unambiguous mental model, majority-benchmark intersection, and early Distill/Clarify cuts before drawing UI or writing code.
  - **Stages 2–4 · UI, Figma, Prototype & Craft Audit (private `mikka-hosted-ui`)** — route UI specification, prototyping, Figma gating, and craft/UX audits to `.hosted-ui/.agents/design-loop/`, `.hosted-ui/.agents/skills/` (`mikka-ux`, `mikka-design-prototype`, `figma-prototype-review`, `mikka-ux-audit`, `impeccable-audit`), and `.hosted-ui/.claude/skills/` (`interface-design`, `kubai-design-tips`). Pair with public [`mikka-zero-base-ui-review`](mikka-zero-base-ui-review/SKILL.md), [`mikka-ux-quality-audit`](mikka-ux-quality-audit/SKILL.md), [`mikka-action-coverage`](mikka-action-coverage/SKILL.md), [`mikka-competitor-redteam-gate`](mikka-competitor-redteam-gate/SKILL.md), and [`frontend-design`](frontend-design/SKILL.md) for cross-repo provenance and action parity.
  - **Stage 5 · Independent Code & PR Review (public `Mikka`)** — [`deep-review`](deep-review/SKILL.md) (Light default; explicit `/deep-review` parallel wave + verification + consolidation before `@Mergifyio queue`), paired with `code-review` and `merge-risk`.
- **Acceptance**: `acceptance` (canonical instructions in `.agents/acceptance/PROCESS.md` and `PROJECT.md`; exposed to Codex via `.agents/skills/acceptance`).
- **Architecture remediation & code design**: For a whole-module rewrite or retirement, start with the pinned [`improve-codebase-architecture`](improve-codebase-architecture/SKILL.md) and [`codebase-design`](codebase-design/SKILL.md). Trace released callers and the owning writer, apply the deletion test, verify the supported behavior at the actual interface, and record which complete old flow will go away. Use `domain-modeling` and `tdd` where they add evidence, and pair `deep-review`, `code-review`, `merge-risk`, and `verification-before-completion` for independent review. Use the existing project skills exposed through `.agents/skills` in Codex; no additional install or automatic invocation. Mikka's approved scope, safety gates, and delivery process override any upstream suggestions.
- **Bug, failing test, or production incident**: `incident` for active outages/degradations, then `diagnosing-bugs` (tight red→green feedback loop, root cause, failing regression before fix).
- **Testing & local-first CI**: [`.agents/skills/local-first`](../../.agents/skills/local-first/SKILL.md) for Nx-affected selection and isolated verification, `tdd` for test-first work, `test-audit` ([Mikka usage](test-audit/README.md), [test-ownership guide](../../docs/ci/test-ownership.md)) for test authoring or deduplication, and `mikka-browser-qa` + `agent-browser` for source-pinned official renderer checks.
- **Completion proof**: `verification-before-completion` before claiming any fix or task done. Read actual command/API output and exit status, verify each requirement, and report remaining gaps.
- **Native iOS** ([paused this phase](../../docs/design/mobile.md)). Resume using the retained Expo and SwiftUI guidance when iOS development resumes.
- **Cloudflare Workers, Durable Objects & Wrangler**: `cloudflare-workers-best-practices`, `cloudflare-durable-objects`, and `wrangler`.
- **PostgreSQL, Neon & performance**: `db-review` for schema, index, query, and zero-downtime migration review; `neon-postgres` for Neon pooled/direct connections, branching, and Drizzle search; `postgresql-table-design` for PG-specific types, constraints, and JSONB indexing; `perf` for latency, N+1, caching, and profiling.
- **Security & billing**: `security` for trust boundaries, auth, injection, and SSRF reviews; `stripe-best-practices` for Stripe billing, checkout, webhooks, and sandbox setup.
- **Documentation & skill governance**: `update-docs` to discover affected docs, `technical-documentation` for factual rigor and structure, `writing-for-agents` for agent instructions, and [`skills-audit`](skills-audit/SKILL.md) for skill catalog and living-log freshness audits. Start from `docs/README.md`.

### Canonical entry points vs subordinate references

| Domain / job | Canonical entry point (start here) | Subordinate references (load when routed or scoped) | Authority rule |
| --- | --- | --- | --- |
| **Product framing** | `product-design` | `domain-modeling`, `codebase-design` | Real API Allowed-Claims (`P-14`) and `docs/design/glossary.md` win |
| **UI provenance, UX & action audit** | `mikka-zero-base-ui-review`, `mikka-ux-quality-audit` | `mikka-action-coverage`, `mikka-competitor-redteam-gate`, `frontend-design` (+ private `.hosted-ui/.agents/skills/*`) | Top-product reference (`2026-11-27-1409`) and `mikka-hosted-ui/docs/design/` win |
| **Native iOS** | [Paused this phase](../../docs/design/mobile.md) | — | See the pause scope |
| **Browser QA & testing** | `mikka-browser-qa` + `test-audit` | `agent-browser`, `tdd`, `.agents/skills/local-first` | Pin exact public + hosted SHAs; no repo-wide browser E2E CI gate (`2026-11-27-1100`) |
| **PR & code review** | `deep-review` + `merge-risk` | `code-review`, `verification-before-completion` | Merge only through `@Mergifyio queue` (`2026-11-29-1700`); verify claims against live diff and test output |
| **Debugging, perf & incidents** | `diagnosing-bugs` (incidents: `incident` → `diagnosing-bugs`) | `perf` | Reproduce red→green first; convert outages into Stage 1–5 gates per `docs/engineering/HANDBOOK.md` Stage 6 |
| **PostgreSQL & Neon** | `db-review` | `neon-postgres`, `postgresql-table-design` | Expand-backfill-contract (`scripts/check-migrations.mjs`) and `lib/primitives/jsonb-predicates.ts` win |
| **Cloudflare runtime** | `cloudflare-workers-best-practices` | `cloudflare-durable-objects`, `wrangler` | `AGENTS.md` cloud boundaries and `scripts/cloud-boundary-policy.mjs` win |
| **Security & billing** | `security`, `stripe-best-practices` | — | `defineRoute`, tenant isolation, and secret hygiene in `AGENTS.md` always win |
| **Docs & skill governance** | `update-docs` + `writing-for-agents` + `skills-audit` | `technical-documentation` | `docs/engineering/HANDBOOK.md` Three-Tier architecture + Escalation Ladder (`structure > lint > rule > style`) win |

## Pruning history (2026-12-02)

On 2026-12-02, `.claude/skills/` was pruned from 150 directories down to the 35 core
skills above (removing 115 redundant, off-stack, or UI-only skills, 7 orphaned
`.claude/skill-licenses/` entries, and `.claude/commands/interface-design/`):

- **UI, animation, and web-design bloat** (moved to or superseded by private `mikka-hosted-ui` UI/design-loop skills): `animate`, `animate-expo`, `animation-performance`, `animation-vocabulary`, `apple-design`, `ask-emil`, `ask-matt`, `ask-sonner`, `break-ui`, `choreograph`, `cognitive-walkthrough`, `emil-design-eng`, `find-animation-opportunities`, `gestures`, `impeccable-audit`, `improve-animations`, `interface-design`, `ios-design`, `learn-taste`, `pick-ui-library`, `remove-animations`, `review-animations`, `settings-pages`, `ui-ux-pro-max`, `unslop`, `ux-heuristics`, `ux-information-architecture-audit`, `ux-navigation`, `vercel-composition-patterns`, `vercel-react-best-practices`, `vercel-react-view-transitions`, `web-design-guidelines`, `webapp-testing`.
- **Extra Expo / RN / SwiftUI skills beyond `swiftui-expert-skill` + `expo-overview`**: `eas-update`, `eas-workflows`, `expo-animation`, `expo-design-system`, `expo-native-ui`, `expo-router`, `expo-ui`, `mobile-native`, `react-native-skills`, `react-navigation`, `swiftui-liquid-glass`, `swiftui-performance-audit`, `swiftui-ui-patterns`, `swiftui-view-refactor`, `upgrading-react-native`, `write-swift`.
- **Off-stack, office-doc, or multi-framework setup bloat**: `bash-defensive-patterns`, `cli-creator`, `cloudflare-agents-sdk`, `cloudflare-email-service`, `cloudflare-web-perf`, `docker-patterns`, `docx`, `mcp-builder`, `node-ops`, `pdf`, `posthog-instrument-error-tracking`, `posthog-instrument-integration`, `posthog-instrument-llm-analytics`, `pptx`, `python-testing-patterns`, `supabase-postgres-best-practices`, `xlsx`.
- **Duplicate workflow, writing, security, and testing overlap**: `agent-tool-design`, `agentic-actions-auditor`, `api-and-interface-design`, `audit-context-building`, `ci-cd-and-automation`, `code-simplification`, `context-compression`, `dependency-upgrade`, `deprecation-and-migration`, `differential-review`, `documentation-and-adrs`, `fp-check`, `git-workflow-and-versioning`, `grill-me`, `grill-with-docs`, `grilling`, `handoff`, `implement`, `implement-spec`, `loop-me`, `mutation-testing`, `pr`, `property-based-testing`, `prototype`, `research`, `retro`, `security-best-practices`, `security-ownership-map`, `security-threat-model`, `sharp-edges`, `skill-creator`, `software-factory`, `sql-optimization-patterns`, `supply-chain-risk-auditor`, `teach`, `to-questionnaire`, `to-spec`, `to-tickets`, `trailofbits-codeql`, `trailofbits-semgrep`, `triage`, `typescript-advanced-types`, `upgrade-stripe`, `variant-analysis`, `wait-what`, `wayfinder`, `writing-beats`, `writing-fragments`, `writing-shape`.

## Updating

Replace a whole skill directory from a new pinned upstream commit, update the
tables above, and keep the upstream license in `../skill-licenses/` (or in the
skill directory). Mikka-authored skills in public `aspectly-labs/Mikka` remain
pure Markdown with zero scripts. Do not add a skill that tells the agent to
invoke skills unconditionally, and run `skills-audit` before adding or pruning
skills to prevent competing entry points or dead links. See
[audit baseline](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/ux-quality-audit.md)
and [#2212](https://github.com/alexj11324/Mikka/issues/2212).
