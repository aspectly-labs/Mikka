# Workspace release candidate for Mikka #4580

**Scope.** Issue #4545 covers obsolete UI removal, backend simplification and one renderer for desktop and the signed-in site. The public landing site and archived phone clients are outside this switch. The tests used synthetic data, PostgreSQL 17 and local builds. No production request or provider account is part of the acceptance run.

| Component | Immutable input |
| --- | --- |
| API, Web shell, Electron runtime | [dfcdb560b](https://github.com/aspectly-labs/Mikka/commit/dfcdb560bd20f9afa7bd8c36232c02fd1e7683ac) |
| Frontend for both installations | [a7ccaddb9](https://github.com/aspectly-labs/Mikka-frontend/commit/a7ccaddb93fe4081e2ea1f3b29485545165bc94a) |
| PR head with the updated test and acceptance drivers | [55aab3b99](https://github.com/aspectly-labs/Mikka/commit/55aab3b99b349facce44f6b2495b55bd2b72c1e1) |

The delta after the runtime build is confined to CI, test fixtures, the workspace acceptance driver, documentation and the architecture ledger. No application source changed. The final service run loaded the updated acceptance driver. [Build and served versions](versions.json) cover both HTTP servers and the compiled desktop metadata.

## Review plan

The runner (Codex, main session) and the independent evidence checker (review session) reviewed the following scope before the final runs. The checker did not execute the acceptance tests.

| ID | Operation | Required evidence |
| --- | --- | --- |
| A1 | Use real application RPCs for task creation, idempotent replay, updates, owner reads and refusal of peer selection | HTTP traces, matching PostgreSQL rows, unchanged peer selection, cleanup and lease state |
| A2 | Follow task, persistent thread, file and checkout return links from an authenticated browser | 1440 × 900 production frontend, no early reads, correct resource IDs and text, unchanged balances and no foreign selection |
| A3 | Start desktop and Web against the same application build | Installed renderer, PKCE, retained draft, isolated accounts, native actions, offline recovery, process results and cleanup |

The checker requested proof of an existing unauthorized team, explicit credit readbacks, owned fixture cleanup and a UUID-typed residual count. The runner added these checks. The checker accepted the scope and executable plans including the split between an account-pool update and a separate creation fixture. A rejected or uncertain attempt remains documented below.

## Execution

The build ran `pnpm build:server` and `pnpm desktop:build` against the pinned frontend. The runner started `node apps/desktop/test/environment.mjs` on loopback, which runs two local production HTTP servers and the real live Worker. The runner prepared the test pool with `node scripts/test-accounts/cli.mjs prepare --pairs 16` in a disposable PG17 database. The installed application disallows provider credentials in this environment. No model operation was needed in that application.

For the separate UI and creation fixtures the runner built the same frontend with `MIKKA_WEB_BASE=/mikka/ pnpm --filter @mikka/web exec vite build`. The fixture host served those assets, forwarded every application API call to `apps/api/src/index.ts` and used real BetterAuth sign-in and another isolated PG17 database. The repository's scripted LiteLLM fixture listened on loopback. Mail, non-local browser traffic and external providers were disabled. The fixtures use disposable synthetic identities and do not represent account-pool leases.

### A1 · Task persistence and authorization

- `node --import tsx .cache/dev-runtime/service-verify-c.mjs` used the pool's owner and peer. The runner created and selected a temporary team through the real API, reserved a new task ID before seeding it, saved changes through the normal RPC and compared the revision returned by HTTP with PostgreSQL. The peer's switch produced `workspaceAccessDenied`. The runner re-read both identities, restored the owner's workspace, removed the temporary team, verified zero remaining team and task rows and registered the retained audit receipt. [Service observations](service.txt)
- `bash /tmp/w10-ibox-live/start-create9` used a separate authenticated fixture. The runner submitted the same `issues.createTaskOnly` request twice, then compared the task ID, HTTP result, database row count and associated run count. [Creation and replay](creation.txt)

### A2 · User-visible routes

`bash /tmp/w10-ibox-live/start-evidence` exercised Chromium through the production frontend under `/mikka/`. The task opened only after confirmation. A linked run resolved to its persistent thread. A linked file showed the stored markdown. Both hosted payment return values routed to the originating chat without changing the synthetic credit balance. A link to an existing team that excluded the current user produced no new task read or workspace switch. The prior selection remained unchanged. [Browser observations](browser.txt)

![Confirmed task link](task.png)

![Associated file](file.png)

### A3 · Desktop

The runner used Xvfb on isolated Linux to run `node apps/desktop/test/run-acceptance.mjs bundled-smoke` and `node --import tsx .cache/dev-runtime/foreground-lifecycle.mjs`. The second command adapts the daemon launch to the foreground in this container and preserves the repository assertions. [Smoke and lifecycle checks](desktop.json) include the original names, UTC intervals, exit results, six cleanup stages per suite and released leases. A system browser, single-use PKCE, Electron IPC and the local device are real. This exercise does not qualify a signed distribution on macOS or Windows.

## Earlier failures and limits

- The initial deletion driver expected an obsolete response envelope. PostgreSQL showed no remaining team or task. The corrected driver reads the deletion receipt and retains the previous switch-result checks.
- A second attempt using server-generated task IDs in a reusable pool failed account cleanup. The underlying task was gone, while its immutable create and delete audit records remained. Both affected leases stayed quarantined. No audit history was deleted or silently ignored. The final runner split creation into a disposable fixture and used the pool's supported pre-registration for the update.
- The first browser run used a separate HTTP client for the selection readback and failed. The successful run used the same page's same-origin fetch without a workspace override and kept the exact ID comparison.
- Production-only checkout, sign-in providers, external model calls and deployment have separate gates. The browser fixture disabled WebSockets, so its screenshots prove navigation and content. The desktop series used the live Worker. Visual parity is reported separately from these checks.
