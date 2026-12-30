---
id_prefix: ux
verify: true
skip_when: no user-facing surface, copy, messages/*.json, or UI-facing view-model contract touched
---

# UX & Surface Quality

Review user-facing flows, copy, view-model contracts, and UI-facing changes against Mikka's documented product standards — never generic landing-page aesthetics. Visual and rendered UI audits live in `aspectly-labs/Mikka-frontend` (`DESIGN.md`, `docs/engineering/quality-gates.md`).

## Quick checklist

- **Zero public UI in `aspectly-labs/Mikka`**: all Web and Electron UI components, CSS, fonts, and hooks belong in `aspectly-labs/Mikka-frontend` (`scripts/no-public-ui.test.mjs`). Flag any UI code sneaking into `Mikka` or any paid/proprietary UI assets leaking into public repos.
- **Top-product authority**: UI follows Capy (workspace layout, right rail, tabs, sidebar work tree, task detail), ChatGPT / Codex and Claude / Claude Code (chat, composer, status, errors), Warp Factory flow, and `Mikka-frontend/DESIGN.md`.
- **Mikka copy & glossary (`R-40`, `docs/design/glossary.md`)**: cut every removable word, sheet/dialog subtitle, and decorative status phrase; threads are `线程` (never `会话` or "Conversation"; avoid `对话` except `对话框`; group chats `群聊`); mark-only `🔒 Secured by Mikka`; concrete outcome verbs; zero internal rule IDs in visible copy.
- **Cognitive load & CTA discipline**: one primary CTA per surface; ≤4 visible choices per toolbar/decision point; context-scoped controls use silent absence over explanatory "unavailable here" banners.
- **Core states & draft safety**: loading (skeleton/progress, no dead frames), first-run empty, filtered empty (preserving filters), and actionable error states (localized `RunErrors.*`, plain-language cause + Retry, never wiping user drafts).
- **Nullable links & real scale**: honest handling when optional task/thread/metadata links are null; searchable pickers and pagination/virtualization for 50–1,000+ items (no flat checkbox dumps or giant `<Select>`s); state filters (`进行中` / `Active`) exclude terminal states (`failed`, `stopped`, `done`, `canceled`).
- **Accessibility & interaction**: keyboard paths (`Enter`/`Escape`/Tab), visible focus rings, `≥44×44pt` mobile touch targets, Light & Dark contrast parity.

## Rule sources (deep mode)

- `AGENTS.md` (Domain & terminology, UI reuse & copy)
- `docs/design/glossary.md`
- `Mikka-frontend/DESIGN.md` & `docs/engineering/quality-gates.md` (when reviewing UI contracts)

## How to check

1. Confirm public-vs-hosted placement first (`no-public-ui`).
2. Enumerate every user-visible state and copy string changed (including `messages/zh-CN.json` and `messages/en.json` and view-model fields): verify empty, loading, error, nullable-link, and 50+ scale paths.
3. Verify Mikka glossary terms, R-40 brevity, single primary CTA, and ≤4 choices.
4. For visual/layout claims, note whether real rendered screenshots were inspected; flag unverified code-only visual claims.

## Violations

- Any UI source/stylesheet/font added to public `Mikka`.
- Unhandled empty/loading/error/nullable state, lost user draft on error, or broken filter semantics.
- Glossary violation (`会话` / "Conversation"), R-40 bloat (dialog subtitles, explanatory banners), or >4 competing choices at a decision cluster.

## Not violations

- Visual styling choices consistent with `Mikka-frontend/DESIGN.md` and the pinned top-product reference.
- Unreachable states proven impossible by upstream contracts.
