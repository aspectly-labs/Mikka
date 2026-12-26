# Group Chat Isolation & Desktop 401/403 Live Revocation Acceptance

Commit `68e3263207afd920ef090f4f3ed56d7599b5ebe8` (branch `refactor/group-isolation-check-retry-and-desktop-revocation`) was verified locally on Linux with Node.js 24.24.0, isolated PostgreSQL 17.11 (`mikka_group_e2e`, `REQUIRE_DB=1`), and merged `Mikka-frontend` `main` (`42849a0`):

- **Group chat stays in group chat:** `lib/coordinator/group-turns.ts` no longer inserts `kind='group_chat'` rows into `agent_runs` or emits Work `runListChanged`/`runChanged` invalidations; `lib/active-agents.ts` reads group activity from a single `group_turns` query while preserving read-side legacy-row filtering.
  - `pnpm test:group-turns` (`REQUIRE_DB=1`): **134/134 PASS**
  - `pnpm test:groups` (`REQUIRE_DB=1`): **8/8 PASS**
  - `pnpm test:conversation-reads` (`REQUIRE_DB=1`): **25/25 PASS**
  - `pnpm test:active-agents` (`REQUIRE_DB=1`): **16/16 PASS**
  - `pnpm test:bot-chats-db` (`REQUIRE_DB=1`): **134/134 PASS**
  - `pnpm test:mobile`: **75/75 PASS**
- **Desktop live ticket 401/403 revocation parity:** `apps/desktop/src/main/bundled-live.ts` `prepare()` returns structured `{ status: 401 | 403 }` on HTTP 401/403 (and `null` on 5xx/offline), aligned with `Mikka-frontend` `packages/client/src/live.ts` (`42849a0`).
  - `apps/desktop/src/main/workspace-live.test.mjs` paired with `Mikka-frontend`: **4/4 PASS (0 skips)** plus `@mikka/desktop` unit suite **PASS**.
- **Static & governance checks:** `pnpm typecheck`, `pnpm check:anti-bloat` (shrink-only `-21` prod LOC), `pnpm test:knip`, and `pnpm lint:code`: **ALL PASS**.

Limits: isolated local PG17 and desktop bridge tests on Linux; no hosted DB, account migration, paid inference, deployment, or physical macOS host. Full paired Chromium + Linux Electron 45 end-to-end verification follows on merged `main`.
