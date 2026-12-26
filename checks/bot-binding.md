# Bot environment and work thread recovery on PostgreSQL 17

**Revision** `b92866e89adf818a50af808de4f1f36e08aa0d16`
**Database** PostgreSQL 17.11
**Result** Passed in both consolidated and split database layouts.

## Method

Each layout started with empty local databases. The consolidated layout used one database for the application and workspace stores. The split layout used separate databases. The checkout revision and cleanliness of the migration files were checked before and after the run. The original `node scripts/migrate.mjs` command initialized the schema, then ran twice more on each populated fixture. No source replacement, query interception, trigger disabling or manual ledger changes were used.

Each fixture contained 209 synthetic Bots without a repository or environment binding, spanning three workspaces. Every workspace had an existing shared environment. The first Bot belonged to a workspace under deletion protection. A separate Bot belonged to an account under deletion protection. The remaining 207 were eligible. This exercised two pages at the default batch size of 200.

The same fixture included 217 unbound work runs associated with eligible Bots, comprising 183 roots and 34 continuations. The guards and all historical rows were present before the first recovery pass. No thread rows existed initially. This models a completed schema ledger with unfinished data backfills.

## Observed results

| Layout | Recovery pass | Bots bound | Environments created | Bots skipped | Threads created | Runs linked |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Consolidated | First | 207 | 0 | 2 | 183 | 217 |
| Consolidated | Repeat | 0 | 0 | 2 | 0 | 0 |
| Split | First | 207 | 0 | 2 | 183 | 217 |
| Split | Repeat | 0 | 0 | 2 | 0 | 0 |

All 217 runs in each layout resolved to the expected work thread, owner, workspace, Bot and existing environment. Every continuation shared its original root's thread. Both protected Bots retained their complete original rows, including the empty binding.

Ordered full-row checksums matched the pre-recovery snapshot for access policies, grants, environment records, setup versions, resource events, deletion guards, migration ledgers and the two protected Bots. Checksums for all Bots, runs and threads matched between the first and second passes.

## Guard enforcement

Before recovery, after recovery and after the repeat pass, isolated transactions attempted an account-protected Bot insert and a workspace-protected audit export insert. The consolidated fixture also exercised the original workspace-protected Bot environment update directly. All 15 attempts returned SQLSTATE `55000` with `account_deletion_pending`. Each probe transaction rolled back. The split application database has no local workspace guard trigger on the Bot table, so that layout exercised the workspace guard in its owning database and verified that the migration left the protected Bot unchanged.

## Scope

This is a local synthetic recovery test. It covers existing shared environments, two independent deletion guards and historical runs belonging to eligible Bots. It does not exercise concurrent deletion, a change of ownership during a batch, historical runs belonging to protected Bots, or new environment creation. It does not establish deployment authorization or the state of any external system.
