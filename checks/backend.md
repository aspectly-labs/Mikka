# Backend consolidation acceptance

**158 tests passed across 10 files.** Node reported zero failures, skips or cancellations. All three processes exited normally. These results cover the selected application paths in the 169-file change.

- Candidate `e4844dcdf287f5684d84d3ce816c6c87a8b779b2`
- Comparison base `4bfc7a6f22cf69ecd6994ed27455aaa7636ff880` · 1,402 insertions and 3,189 deletions
- 2026-12-26, 13:31:54–13:34:49 UTC · Linux · Node 24.19.0 · PostgreSQL 17.11
- The checkout stayed clean at the same commit. Tests used a disposable local database and fixture-owned child databases. The parent database had no sessions left before removal.

## What ran

| Group | Passed | Observed behavior |
| --- | ---: | --- |
| Factory over loopback HTTP | 9 | Vite and Nitro served the real route manifest. Better Auth sessions and tokens exercised activity, execution, media and posters. The two views agreed on 24 attempts. All 25 captures were present. The server returned a 206 byte range and a JPEG whose cached bytes matched. Eight concurrent poster requests succeeded. |
| Workspace, Bot, device and RPC authorization | 47 | A local HTTP server exercised token storage and route handlers. Cookie selection could not override the token workspace. Split-database tests rejected a mismatched workspace and rechecked suspension after commit. Swapping Bot names preserved permissions. Device repository writes rejected non-owners, including the workspace admin, with 403. An active run blocked removal with 409. |
| Factory dispatch, profiles and read budgets | 102 | The dispatch handler returned 201 on creation and 200 on replay with the same run ID. PostgreSQL contained one run. A changed replay returned 409 and a different owner received 404. The profile tests held a source lock during a concurrent disconnect. Read tests exercised permission changes and conditional updates. |

The Factory HTTP server returned 401 for anonymous access and 404 for a different signed-in member. Wrong-workspace selection could not retrieve the task or its media. Changing the source owner or suspending membership also blocked cached posters. Revoking a token preserved the authorized browser session. The fixture reported zero external transport attempts and zero model runs.

## Measured reads

These figures compare paths exercised on the candidate with the same synthetic data. They do not measure a deployment or a separate checkout of the base.

| Path | Observed result |
| --- | --- |
| Selected Factory profile vs full catalogue | Application queries fell from 7 to 5 for an own subscription, 7 to 5 for an own key and 7 to 4 for a workspace key. These counts exclude workspace membership transactions. Provider calls were zero. |
| Bot summaries for 12 Bots and 9 cited runs | Database result JSON fell from 54,255 to 10,614 bytes. Query count rose from 8 to 10. Preview text and timestamps matched. |
| Task detail and 50 history rows | Full reload used 21 statements and 1,777,211 database result JSON bytes. Cold summaries used 24 and 57,094. An unchanged read used 20 and 3,258. |
| Linked and unlinked task reads | Both direct citation paths used 2 statements, run citations used 5 and connection lists used 10. All six passed their frozen statement and total socket-byte budgets. |

## Reproduction

Use the candidate's installed dependencies and a fresh, migrated loopback PostgreSQL 17 database ending in `_e2e`. Set `DATABASE_URL` to that database. The local test role must be able to create and remove fixture databases. Run from the repository root in a clean environment.

```bash
export MIKKA_DATABASE_URL="$DATABASE_URL" E2E_DATABASE_URL="$DATABASE_URL"
export REQUIRE_DB=1 CI=1 TZ=UTC LANG=C.UTF-8 MIKKA_DEV_SKIP_ENV_FILES=1
run_acceptance() {
  node --experimental-test-module-mocks --import ./scripts/server-test.mjs \
    --import tsx --test --test-concurrency=1 "$@"
}
run_acceptance tests/factory-activity-http.db.test.ts
run_acceptance tests/personal-access-token-api.db.test.ts tests/settings-ws-g.db.test.ts \
  tests/task-workspace-governance.db.test.ts tests/bot-environment-api.db.test.ts \
  tests/desktop-rpc-auth.db.test.ts
run_acceptance tests/read-cache-detail-egress.db.test.ts tests/bot-summary-bytes.db.test.ts \
  lib/factory/agent-profile.db.test.ts lib/factory/dispatch-http.db.test.ts
```

The three groups overlapped in this run and each ran its files serially. The Factory suite used the full local HTTP server. Other suites used combinations of a local HTTP adapter, in-process handlers, RPC, synthetic request contexts and real PostgreSQL. No external provider, production deployment, physical device or desktop UI was exercised.

Two idle database connection warnings appeared after the Factory HTTP assertions during teardown. Some isolated handler tests warned about an unset Better Auth base URL. The HTTP fixture supplied its own local base URL. The warnings did not fail any test.
