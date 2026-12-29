# Review checklist and definition of done

Run this before you show any UI to Alex, in Figma or in code, and before you
approve someone else's UI PR. Each item names the rule it checks. If an item
fails, fix it first; do not show work with known failures.

Every changed surface is checked against its top-product reference (Capy,
ChatGPT / Codex, Claude / Claude Code, or Linear only where no agent product
covers a surface), the accepted Figma frames, and
[`Mikka-frontend/DESIGN.md`](https://github.com/aspectly-labs/Mikka-frontend/blob/main/DESIGN.md):
cite the reference per surface and list every remaining difference with its
reason. Keep paid UI source and proprietary assets out of public repositories.

## Before showing UI

### Reuse & Frontend Design System

- [ ] Every part of the screen reuses the central `@ui-sdk/react` + shadcn
      primitives and shared patterns in `aspectly-labs/Mikka-frontend`
      ([`DESIGN.md`](https://github.com/aspectly-labs/Mikka-frontend/blob/main/DESIGN.md),
      [`ARCHITECTURE.md`](https://github.com/aspectly-labs/Mikka-frontend/blob/main/ARCHITECTURE.md)).
- [ ] Any new shared component or dependency justifies why existing catalog
      primitives do not fit and passes `Mikka-frontend`
      [`quality-gates.md`](https://github.com/aspectly-labs/Mikka-frontend/blob/main/docs/engineering/quality-gates.md).
- [ ] **Viewport budget:** scrollable chat keeps `>= 55%` on desktop
      (`1280×760`) and `>= 50%` on compact (`960×720`); at most one bottom
      takeover card (`<= min(42dvh, 320px)`, narrow `min(40dvh, 260px)`) with
      dismiss/collapse; non-blocking quota/model/offline warnings use a single
      compact status strip without hijacking the composer.
- [ ] **Mandatory 7-state contract:** Loading (shape-matched skeleton), Empty
      (first-use vs 0-match with Clear), Error (inline Retry preserving drafts,
      never behind open modals), Pending (synchronous double-submit lock +
      targeted button spinner + dismiss guard), Dirty & destructive guard (dirty
      forms, one-time secrets, explicit confirmation), Keyboard/Focus/IME/Esc
      isolation (ignoring `[hidden]`/`[inert]` and open modals, no nested
      interactive controls), and Touch/Hover (`@media (hover: hover)`, `44px`
      hit target, `320px` reflow).

### Usability (first, before anything visual)

Looks and rules are not enough: a screen passes only if people can get done
what they came for. A reviewer who did not build the screen runs this.

- [ ] Task list written from the user's side, not from the UI: owner/admin,
      member and first-time user; first use, daily use and trouble (something
      broke, ran away, needs undo, is needed from yesterday, on the phone).
      Each task cites the feature in code or docs.
- [ ] Each task walked: where a person looks first (cite the convention),
      where it actually is, whether the control exists, and whether it can be
      finished — states, feedback, confirmation, undo, error recovery, empty,
      permission, keyboard, touch and narrow width.
- [ ] Each task rated Found / Hard to find / Missing / Present but
      insufficient, with severity 0–4. No task at severity 3 or 4 is left.
- [ ] Every capability the code already ships for this area is reachable;
      the change removes no recovery or safety control.
- [ ] The walk-through table (task | before | after) is in the PR body or the
      review page.

### Settings layout

- [ ] Find each changed setting by its name and common search terms in the official sidebar.
      The page names the applicable account or workspace scope before editing.
- [ ] Keep ordinary settings ahead of advanced and destructive actions. Opening a destructive
      confirmation keeps the rest of the settings page in place. Verify cancel, pending and failure.
- [ ] Use one label and one value or control per row. Align controls on wide screens and stack
      them where the row gets crowded. Test long names and addresses in Chinese and English
      at a narrow width. The Web page reflows at 320 CSS pixels without clipping the controls
      or hiding essential text. See [Google's settings guidance](https://developer.android.com/design/ui/mobile/guides/patterns/settings)
      and [WCAG reflow](https://www.w3.org/WAI/WCAG22/Understanding/reflow.html).

### Action coverage and honest completion (before visual polish)

- [ ] For changed business capabilities, the authoritative `command × permission × business transition × promised UI entry` is traced **both ways**; each authorized user job has a discoverable path and every visible action reaches a real command and durable result.
- [ ] Do not confuse derived Task run/Factory states such as `running` with writable Task business status; a compact/read-only view may link to the canonical editor instead of duplicating every action.
- [ ] A real action has immediate pending/error feedback, an ACK or explicit error, persisted readback/retry and appropriate permission denial. A Toast or callable handler alone is not acceptance.
- [ ] Every audit labels source-only, runtime-verified, not-tested and intentionally-unavailable states and attaches the exact backend and `Mikka-frontend` source pair; follow [Mikka-frontend quality gates](https://github.com/aspectly-labs/Mikka-frontend/blob/main/docs/engineering/quality-gates.md) and do not revive retired browser E2E CI.

### Model

- [ ] Left column lists bots and group chats only; no thread names (R-01).
- [ ] Right 概览 header = the selected bot's avatar and name, then 详情 /
      任务 / PR / 电脑; the 概览 header has no 「<Bot 名> 的屏幕」 (R-02,
      R-17, R-50).
- [ ] Switching bots switches chat, tasks and computer together (R-03).
- [ ] No 新建云端电脑, no per-bot computer list (R-04).
- [ ] Right-panel controls follow R-51, including the existing owner controls
      for an ordinary bot's name, avatar, public role and uploaded files.
- [ ] Every list and tab shows tasks, including 全部任务. Groups are 等待你 →
      进行中 → 待办 → 已完成, with 已完成 collapsed and no 「今天」 group (R-52).
- [ ] Each task row shows its own state's icon. The hand means a task needs
      the person, the octagon means blocked, and the triangle means failed.
      State glyphs use the accepted semantic colours in `Mikka-frontend/DESIGN.md`,
      with no dots or badges.
- [ ] A task opens its one conversation through task detail. Attempts and
      活动 run oldest first. Selecting an attempt scrolls to its section, the
      composer addresses the newest attempt, and attempts never show a hand
      ([conversation decision](design/decisions/2026-11-07-2300-one-conversation-per-task.md)).
- [ ] The Artifact rail item uses Mikka's stacked-cards icon, not lucide Copy
      or Library (R-56).
- [ ] The browser toggle is an icon-only globe with no 「浏览器」 label (R-57).

### Leftovers from old components

Grep the screens and the diff for these. They came back from old components
more than once.

- [ ] No input box in the task list or under a computer screen; an open
      thread ends in the standard composer (R-10).
- [ ] The only model picker is a bot composer's `BotModelPicker` chip (R-11).
- [ ] No starter or suggestion cards in a chat (R-12).
- [ ] No avatar or name on messages in a one-to-one chat (R-13).
- [ ] No shadow controls, competing UI primitive libraries (Base UI / Radix), or
      retired paid UI libraries are imported by the diff.

### Look

- [ ] No harsh white hairlines in dark mode; borders, radii, and semantic tokens
      follow `Mikka-frontend/DESIGN.md`. Check inputs, dialogs, popovers, notice
      strips, and column edges.
- [ ] Greys are pure neutral; primary and secondary text clear WCAG AA
      `>= 4.5:1` in Light and Dark (`Mikka-frontend/DESIGN.md`).
- [ ] Only allowed semantic text styles, radii, and quiet status washes; zero
      card-in-card error nesting.
- [ ] Status colours from the StatusBadge / `state-mark.ts` set (R-34, R-52).
- [ ] Every device, agent, model, app and account name has its icon in
      front of it; brand marks are bare colored logos, not in a white
      circle (R-74).

### Layout against Figma

- [ ] Put the screen next to its accepted Figma frame at the same size and
      compare: widths (dialogs especially), order, grouping, spacing. A
      mismatch is resolved by `docs/design/README.md` § When sources
      disagree, and the losing side is fixed or reported.
- [ ] Groupings and order read exactly as the frame shows (machine picker:
      R-23). When a frame can be read two ways, ask Alex before
      building.

- [ ] Every vertical line between two columns drags to resize them, with a
      `col-resize` cursor on hover, arrow keys, double-click to reset, and a
      remembered width; it is a `ResizablePane` or `ResizeHandle` (R-80).

### Copy

- [ ] No filler or explanatory copy (R-40); empty states follow R-41.
      Read every string aloud and delete it; if the screen still says the
      same thing, it was filler. Sheets have no subtitle; reassurance is a
      mark (🔒 Secured by Mikka), not a sentence. Reviewers fail any frame
      with such a sentence, even when the brief asked for it.
- [ ] The Coordinator looks like every other bot: no badge or special copy; the star is only the 置顶 mark, the same on every pinned bot (R-06).
- [ ] All strings in `messages/*.json`; `pnpm i18n:check` passes (R-42).
- [ ] Glossary words only (R-43).

### Completeness

- [ ] Every state in the spec is built: empty, loading, error, dark, narrow.
- [ ] Everything the accepted design already specifies is built. Do not ask
      Alex to accept half of it.

## Showing it

- One Artifact page with all screenshots (light, dark, each state), the
  Figma frame beside each one, and the branch and commit SHA. Screenshots come
  from a local production build (`pnpm build`, `pnpm start`) in cloud Linux.
  The [runtime guide](operations/web-runtime.md) describes the Vite frontend
  and Nitro API outputs.
  No piles of attachments.
- Say which rules or frames you could not follow and why.

## Definition of done (UI work)

1. The checklist above passes.
2. Alex accepted the review page. Design and accepted-frame requirements
   follow [the source priority](design/README.md#when-sources-disagree).
3. Then the flow passes local API/CLI acceptance (not before acceptance of
   the screens).
4. CI is green as the final gate (`CONTRIBUTING.md` § How changes are
   tested); do not run builds on the Mac.
5. Docs updated in the same PR: `Mikka-frontend/DESIGN.md`, `Mikka-frontend/ARCHITECTURE.md`, a new file in
   `decisions/`, `glossary.md` or the feature spec, whichever the change
   touches.
6. The owning agent merges it once CI is green on the latest head and
   the PR is mergeable, after it has reviewed the screenshots and attached
   them to the PR. It follows the applicable merge strategy in the
   [dev workflow](dev-workflow.md) § 5 and watches the production deployment
   until READY and serving the merge commit. CI and local production-build
   screenshots accept UI, interaction, navigation, refresh, layout and copy.
   Real external services use the production checks in
   [the acceptance guide](acceptance.md#production-acceptance-after-a-merge).

## Common-sense check (every PR)

Every PR review goes through these one by one, UI or not. For each, compare
with what ChatGPT / Codex, Claude Code, Capy, Linear and Slack do.

- [ ] A person can always use, delete and manage their own things:
      subscriptions, keys, computers, bots, files, settings. Switches and
      admin permissions govern only sharing with others
      ([decision 2026-11-01-2240](design/decisions/2026-11-01-2240-own-credentials-always-usable.md)).
- [ ] The value on screen is the value that is stored.
- [ ] No new polling: data changes arrive by live push; the polling allowlist
      grows only for UI timers and external APIs
      ([decision 2026-11-05-0200](design/decisions/2026-11-05-0200-no-new-polling.md)).
- [ ] The default works: no unusable option selected by default, and nothing
      shown online that is not.
- [ ] The same feature behaves the same on the phone and on the web.
- [ ] A refusal or error matches the person's real state: someone with a
      connected subscription is never told to connect one.
- [ ] An idle page does not call the server: reads follow the live channel, not a timer; `pnpm test:idle-budget` passes and `tests/idle-request-budget.json` only goes down (#1212).
- [ ] **"Should changing this require a deploy?"** — prices, promos, trial
      lengths, credit rates, machine SKUs, model IDs, hosts, and plan
      entitlements belong in T2–T4 (`lib/env/`, `lib/billing/catalog.ts`,
      `lib/governance/capabilities.ts`, `lib/runtime-config/`,
      `lib/model-catalog*.ts`) with parameterized `messages/*.json` copy,
      never hardcoded in logic or UI
      ([Five-Tier Truth Model](architecture/five-tier-truth.md)).

## Pull requests

- One topic per PR. Title in the repo's commit style (`feat(scope): …`,
  `fix(scope): …`, `docs(design): …`) with the `MIK-xx` ids.
- The PR body follows `.github/pull_request_template.md`.
- Migrations: idempotent and tested on a real Postgres; see `docs/migration-bootstrap.md` for when they run.
- Small problems a reviewer finds are fixed by the reviewer directly.
