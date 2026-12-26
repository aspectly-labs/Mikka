# Historical run migration rehearsal

We ran the [migration CLI](https://github.com/aspectly-labs/Mikka/blob/c2bb4b9d8e0feb829247ef17ca8ee4b35b750a6d/scripts/migrate.mjs) at `c2bb4b9d8e0feb829247ef17ca8ee4b35b750a6d` on two isolated PostgreSQL 17.11 database pairs. Each pair used separate application and workspace stores with synthetic records, real SQL constraints and a real migration ledger.

## Failure reproduced before the change

A first Bot recorded on an older run could already have an environment. Writing the Bot ID with an empty environment then violated the thread constraint (SQLSTATE 23514, `thread_environment_mismatch`). The new query reads the ID and environment from the same placed Bot in the run's workspace.

## A1 and A2 · Upgrade and replay

We migrated empty databases at the first revision, inserted the fixtures and cloned the pair. The second pair went through the second revision before the candidate ran. For each case we ran `MIGRATE=1 node scripts/migrate.mjs` twice and inspected the stored rows.

| Case | Start | Applied SQL files | Bots placed | Environments created | Bots skipped | Threads created | Runs linked |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A1 | [108afc633](https://github.com/aspectly-labs/Mikka/commit/108afc633d37f3a9a2a5a8bd4f08807f85205917) | 13 | 3 | 1 | 1 | 4 | 5 |
| A2 | [87648957b](https://github.com/aspectly-labs/Mikka/commit/87648957b4398b7c0303b99be167c3585510420c) | 7 | 3 | 1 | 1 | 4 | 5 |
| Both | Second execution on each pair | 0 | 0 | 0 | 1 | 0 | 0 |

Both cases passed. The fixtures included two owners of first Bots in the same workspace, a workspace missing an environment and a former workspace present only in history. The live workspace used the oldest eligible shared environment and ignored an archived one. The historical account with no matching live workspace remained unplaced. Checks on all five runs per pair verified owner, workspace, original Bot identity, first-Bot marker, private visibility and thread placement. A partial migration with an unscoped thread and an unlinked run also converged.

We reran each earlier migration entry point on its upgraded pair. The row checks were unchanged. Switching application revisions does not undo committed database changes.

## Additional verification

All 508 migration files passed the repository check. The thread database suite passed 19 tests and the migration unit suite passed 36. Three CLI and index database tests passed on a separate clean PostgreSQL database with isolated per-test connection strings, including the invalid concurrent index retry. Those tests ran on [613dc4825](https://github.com/aspectly-labs/Mikka/commit/613dc4825e9a28080805e6d75f2dda50a1d0e266) with identical migration code.

This rehearsal used local data. It did not sample production rows, test production role grants, run external providers or simulate concurrent deployments.
