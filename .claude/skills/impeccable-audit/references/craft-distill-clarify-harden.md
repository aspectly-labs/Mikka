# Craft Floor, Distill, Clarify & Harden (Mikka Reference)

Executable checklist for the four constructive refinement lenses of `impeccable-audit`. All rules remain subordinate to `mikka-hosted-ui/docs/design/` and Mikka's pinned top-product references (`2026-11-27-1409`).

---

## 1. Craft Floor

Verify fundamentals on the rendered official build in one batched inspection — never as code-only intentions:

### Verify
- **Contrast & theme parity**: body/placeholder text `≥4.5:1`, large text/UI controls `≥3:1` in both Light and Dark themes; use Mikka design tokens exclusively (zero raw hardcoded colors).
- **Spacing & alignment rhythm**: tighter gaps inside groups than between groups; more space above headings than below; flush-left stacked peers align within `≤1px` (`ΔX <= 1px`).
- **Typography floor**: readable hierarchy (`≥11px` floor for metadata; `≥16px` mobile inputs to avoid iOS zoom), crisp weight/size steps, tabular numerals (`tabular-nums`) for counts/diffs/timestamps, zero clipped text or single-character widow wraps.
- **Complete states**: every interactive control defines rest, hover, active, focus-visible, disabled, loading, empty, and error states.
- **Browser & subtle surfaces**: clean focus rings, scrollbars (zero double nested scrollbars), text selection, popovers anchored flush to exact triggers, fixed non-squashing icon/avatar/checkbox geometry.
- **Motion discipline**: fast, purposeful transitions with `prefers-reduced-motion` preserving clear state changes; zero decorative entrances on dense SaaS views.

### Refuse (Dense-SaaS Anti-Slop Bans)
- Nested cards inside cards, or identical icon-heading-paragraph card grids where clean list rows belong.
- Eyebrow / kicker labels above headings, decorative section numbers (`01 / 02`), or sheet/dialog subtitles (R-40).
- One-sided colored accent stripe bars on rounded containers, gradient text, decorative glow halos, glassmorphism outside intentional native iOS Liquid Glass surfaces, or hard neobrutalist offset shadows.
- Decorative sparklines, progress rings, or hero-metric KPI blocks standing in for real decision content.
- Emoji or raw Unicode symbols standing in for the product's icon library, or monospace used as aesthetic costume rather than code/paths/data.
- Modals opened for lightweight edits that belong inline or in an anchored popover.

---

## 2. Distill — Ruthless Simplification

Strip obstacles between the user and their goal without hiding required capabilities or accessibility cues:

- **One primary goal per surface**: identify the single job; demote or delete competing panels, summary boxes, and redundant headers that restate the title.
- **Enforce ≤4 visible choices**: 1 primary CTA, 1–2 secondary actions, overflow into `⋯`. Collapse secondary history/metadata behind deliberate expansion.
- **Flatten structure**: remove wrapper cards, redundant dividers, and excessive borders; rely on alignment, spacing, and subtle surface hierarchy from `design-system.md`.
- **Single-row toolbars & tabs**: prevent wrapping or cramped multi-row headers; drop low-value pills before shrinking text below the typography floor.
- **Cut decorative copy**: remove filler intros, marketing hedging, and explanatory "feature unavailable here" banners (prefer silent absence when context does not apply).
- **Guardrail**: never strip required domain actions, confirmation safety on destructive deletes, or accessible labels (`aria-label`) in the name of minimalism.

---

## 3. Clarify — Unambiguous UX Copy

Read every string across the full user journey, never in isolation:

- **Concrete outcome verbs**: name what happens next (`提交审阅`, `合并 PR`, `停止回复`) instead of vague labels (`审阅`, `操作`, `确定`, `Submit`).
- **Mikka glossary compliance (`docs/design/glossary.md`, `pnpm i18n:check`)**:
  - Threads are `线程` (never `会话` or "Conversation"; avoid `对话` except `对话框`).
  - Group chats are `群聊`; run settings belong to **Environment**, not Project.
  - Keep `🔒 Secured by Mikka` mark-only; keep status lines state-only (R-40).
  - Never leak internal rule IDs, raw enum keys, or competitor names into user-facing copy.
- **Actionable errors**: state (1) what failed, (2) why when known and useful, and (3) exact recovery action — localized via `RunErrors.*`, never raw status codes or stack traces, never blaming the user.
- **Honest states**:
  - *Loading*: name the real operation; show determinate progress only when real.
  - *Empty*: distinguish first-run, zero search/filter matches (keep filter chips + Reset), permission/scope restriction, and load failure.
  - *Destructive confirmations*: name exact object and irreversible consequence on both message and button (never generic `OK` / `Cancel`).
- **Localization hygiene**: complete translatable messages in both `messages/zh-CN.json` and `messages/en.json` (no string concatenation fragments, no hardcoded business literals in `messages/*.json`).

---

## 4. Harden — Edge-Case Resilience

Never ship a surface that works only on idealized fixture data:

- **Nullable & sparse data**: test unlinked Tasks/PRs/`线程`, missing reviewers/labels, empty upstream CI summaries, and zero-byte descriptions — degrade cleanly without broken gaps or invented prose.
- **Text overflow & wrapping**: enforce `min-width: 0` on flex/grid children, clean single-line ellipsis or multi-line clamp with full-text access where needed, `overflow-wrap: break-word` on long URLs/paths/branch names, and zero button push-off at narrow widths (`400px` rail, `390×844` mobile) or 200% zoom.
- **Localization expansion**: allow 30–40% width expansion for English/translated labels (avoid fixed `w-24` buttons); verify CJK glyphs, emoji, and `Intl` number/date formatting.
- **Scale (50–1,000+ items)**: verify searchable comboboxes, grouping, pagination/virtualization, and accurate filter semantics (`进行中` / `Active` excludes `failed`, `stopped`, `done`, `canceled`).
- **Network, API & concurrency failures**:
  - Handle `400`, `401`, `403`, `404`, `409`, `429`, `5xx`, and offline/timeout cleanly with Retry.
  - **Preserve user drafts** on submission errors, refresh, or transient network failure.
  - Prevent double-submission while mutations are in flight; reconcile optimistic updates cleanly on rollback.
- **Keyboard, focus & interrupted touch gestures**: full keyboard path (`Tab`, `Enter`, `Escape`) with restored focus after closing dialogs/popovers; touch targets `≥44×44pt` on mobile; clean gesture recovery on `pointercancel`, `lostpointercapture`, or window `blur` without getting stuck.
