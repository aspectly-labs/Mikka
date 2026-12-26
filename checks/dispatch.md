# Local dispatch verification

Each run used an isolated, synthetic PG17.11 database cloned from validation_e2e on loopback with the built-in gateway enabled. No real provider calls. Factory tests use the repository's GitHub App stub. No deployment.

Command for the comparison, with the environment pointing exclusively to each disposable clone:

    node --experimental-test-module-mocks --test-force-exit --import ./tests/support/server-only.mjs --import tsx --test --test-concurrency=1 tests/factory-all-dispatch.db.test.ts

| Commit | Result |
| --- | --- |
| 454233df1038630eacd54b74bb56597edd50dadc (local origin/main) | exit 1, line 162, stopRequestedAt null |
| 9a5900059a0f71511fce8b9fb1347c0e118a7a2e (requested base) | exit 1, same assertion |
| 7275c693921ad45ce42445c5bb26ac71e32feb88 (after consolidation) | exit 1, same assertion |
| dd5b323a59a6204763d731243cacd2b2c25d8411 (watchdog fix) | exit 0, 2 passed |

The running execute attempt had a 2000-01-01 update and creation time and no later progress. The execute threshold is 45 minutes. The attempted transaction reached the blocked state write. Re-throwing the swallowed error only in a disposable diagnostic run identified an unobserved node-postgres executor in databaseCommitScope via live/panels.changed and factory/stage-progress.syncFactoryPresentation. Rollback removed the stop request. The application pool already observes commits. The standalone raw Pool needs the same observation that Factory store and merge use. The existing Factory transaction owner remains responsible for savepoints, authorization and commit. No diagnostic change was retained.

The same command with tests/factory-runtime-freeze.db.test.ts and tests/factory-background-workspace.db.test.ts appended passed 15 tests on a further clean clone with no skips. Original assertions require the stop request, actual worker acknowledgment, verified replacement authorization, independent native session, and one retry on a repeated sweep. Also passed 56 tests in tests/factory-admission.db.test.ts, tests/run-publications.db.test.ts and lib/dispatch-delegate.db.test.ts, 19 interop and runtime-wiring tests, and 3 selected real thread storage/invariant tests. The legacy fixture suite tests/run-dispatch.test.ts ran against a separate disposable postgres:17 container with RUN_DISPATCH_DB_TESTS=1 and passed all 11 tests including same-key contention, conflict and process restart.
