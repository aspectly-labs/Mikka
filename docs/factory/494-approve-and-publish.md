# Approve and activate a Skill (#494)

A live browser or native [human session](../design/decisions/2026-11-09-1155-factory-human-session-authentication.md)
can approve the exact candidate for `activate_skill` on `mikka-builtin:run-report`
in `preview` or `production`. Other publication targets receive HTTP 409
`factoryPublicationUnavailable`. Code candidates use [PR merge acceptance](warp-aligned-factory.md#acceptance-is-the-merge-528).
Reports follow [deliverable acceptance](1276-flow-v2.md).

## Transaction and execution

The request identifies an owned task and its current revision. The server derives
the issue, candidate and attempt under the task lock. Approval, both stage
transitions, the publication key, the Skill lifecycle entry, the verified receipt
and the replay result commit in one PostgreSQL transaction. The server checks the
registered version and latest assessed evaluation under the Skill scope lock,
then checks current access and the session again before activation.

An interruption rolls back all new writes. The client can retry the same approval
event with the original session and payload. Concurrent or later retries return
the same approval and publication IDs after a successful commit. Missing visual
evidence records the blocked task before the server returns a conflict.

## Historical publications

The ledger preserves old receipts and their original authorization fields.
`expiresAt` remains receipt metadata. Existing task STOP and revocation rules apply.

- A pre-cutover Skill reservation without a receipt can finish through a matching
  approval replay or `publish`. The publication key and recorded binding must
  still match. Retire this path once outstanding reservations and rollback writers
  are gone.
- `reconcile` can verify a recorded activation and complete the receipt. An
  uncertain publication without a matching activation stays unresolved.
- A confirmed failure remains terminal. A matching pending task may return to
  approval for a new human decision. A successful result replays unchanged.

## Validation

Run against an isolated migrated PostgreSQL 17 database with the loopback
opt-ins required by the test fixtures.

```sh
node --import ./scripts/server-test.mjs --import tsx --test lib/factory/approval.test.ts
pnpm test:factory-approval-db
pnpm test:skill-semantic-db
```

The HTTP suite signs in with a credential-only Better Auth account, approves a
Skill and checks sign-out. It seeds registration and judgment data. The database
tests exercise rollback after a lifecycle insert, concurrent retry, historical
reservations, access loss, STOP, stale evaluations and withdrawal.
