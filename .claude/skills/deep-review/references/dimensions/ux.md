---
id_prefix: ux
verify: true
skip_when: no user-facing surface, copy, messages/*.json, or UI-facing view-model contract touched
---

# UX & Surface Quality

Review user-facing flows, copy, view-model contracts, and UI changes against Mikka's documented product standards — never generic landing-page aesthetics. For full rendered UI audits, pair with private `.hosted-ui/.agents/skills/` (`mikka-ux-audit`, `impeccable-audit`) and public `mikka-zero-base-ui-review`.

## Quick checklist

- **Zero public UI in `aspectly-labs/Mikka`**: all Web, Desktop, and iOS UI components, CSS, fonts, hooks, and paid blocks belong in private `mikka-hosted-ui` (`scripts/no-public-ui.test.mjs`). Flag any UI code sneaking into public `Mikka`.
- **Top-product authority (`2026-11-27-1409`)**: UI follows ChatGPT / Codex and Claude / Claude Code (chat, composer, approvals, status and errors), Capy (right rail, tabs, sidebar work tree and task detail), and Linear (issue/board semantics). Paid blocks (`BoardUI Pro`, `affectUI`, `beUI Pro`) are raw material edited to match the reference — never a competing aesthetic.
- **Mikka copy & glossary (`R-40`, `docs/design/glossary.md`)**: cut every removable word, sheet/dialog subtitle, and decorative status phrase; threads are `线程` (never `会话` or "Conversation"; avoid `对话` except `对话框`; group chats `群聊`); mark-only `🔒 Secured by Mikka`; concrete outcome verbs; zero internal rule IDs in visible copy.
- **Cognitive load & CTA discipline**: one primary CTA per surface; ≤4 visible choices per toolbar/decision point; context-scoped controls use silent absence over explanatory "unavailable here" banners.
- **Core states & draft safety**: loading (skeleton/progress, no dead frames), first-run empty, filtered empty (preserving filters), and actionable error states (localized `RunErrors.*`, plain-language cause + Retry, never wiping user drafts).
- **Nullable links & real scale**: honest handling when optional task/thread/metadata links are null; searchable pickers and pagination/virtualization for 50–1,000+ items (no flat checkbox dumps or giant `<Select>`s); state filters (`进行中` / `Active`) exclude terminal states (`failed`, `stopped`, `done`, `canceled`).
- **Accessibility & interaction**: keyboard paths (`Enter`/`Escape`/Tab), visible focus rings, `≥44×44pt` mobile touch targets, Light & Dark contrast parity.

## Rule sources (deep mode)

- `AGENTS.md` (Domain & terminology, UI reuse & copy)
- `docs/design/glossary.md`
- `mikka-hosted-ui/docs/design/rules.md` & `design-system.md` (when reviewing hosted UI)
- Private `.hosted-ui/.agents/skills/` (`mikka-ux-audit`, `impeccable-audit`) when auditing hosted UI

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

- Visual styling choices consistent with `mikka-hosted-ui/docs/design/` and the pinned top-product reference.
- Unreachable states proven impossible by upstream contracts.
