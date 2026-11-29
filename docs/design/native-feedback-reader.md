# Native feedback compatibility reader

- **Status:** In Review
- **Owner:** Pro 2
- **Tracking issue:** #3413
- **Target repositories:** aspectly-labs/Mikka
- **Related specs:** [Engineering Handbook](../engineering/HANDBOOK.md), [primitives](../architecture/primitives.md), [separate native writer](native-feedback-writer.md)

## 1. Problem and non-goals

Task review feedback currently freezes an archive snapshot into each delivery batch. A future native GitHub sender cannot safely persist snapshot-free feedback until API history, Factory prompt construction, and device resumption can read it. This change introduces those compatibility readers on the existing batch and receipt records.

Native submission, provider writes, mutable native comment storage, hosted client changes, and archive retirement are outside this change. There is no production native writer entry point.

## 2. Current state and failure modes

`diff/batch-store.ts` owns the immutable batch input and settlement. Its v1 parser, old fingerprint, and snapshot-backed writers remain unchanged. `diff/feedback-brief.ts` reads prepared feedback into a real Factory run and accepted feedback into native session resumption. `task-review/send.ts` reads the canonical task-send parent and its two delivery children. `task-review/read.ts` owns Task review GET; the new history branches reuse that authenticated endpoint.

The existing nullable v1 `sourceEvidence` proves a snapshot-backed prepare; it cannot establish a snapshot-free v2 source or serve as its rollback reader.

## 3. Architecture and contracts

The change reuses `withWorkspaceAuthority`, retained review bindings and boards, the original double-batch delivery ledger, `MikkaErrorContract`, and the shared JSONB SQL predicates. It introduces no second ledger or provider pipeline.

`storedReviewBatch` accepts strict v1 or v2. V2 freezes a GitHub repository/PR/base/head reference, merge base, source version, complete selected comments, full line anchors, and optional Factory identity. Its bounded proof is checked against independently retained host identity, never solely against identity claimed in the input. `frozenReviewBatch` remains the original strict v1 writer contract.

For an agent v2 batch, a Factory attachment and its source candidate must be present together and name the same original candidate, producer and SHA. Candidate-less Factory execution remains on its existing v1 contract; this reader does not invent missing native candidate evidence.

The existing `GET /api/tasks/:taskId/review` gains mutually exclusive modes:

| Selector | Additional parameters | Result |
| --- | --- | --- |
| `history=deliveries` | JSON `nativeRef`, `sourceVersion`, optional `batchId` or `cursor` | Original receipt projection, 50 batches per page |
| `history=comments` | JSON `nativeRef`, `sourceVersion`, `path`, optional `cursor` | Full accepted comments and anchors, 100 comments per page |
| `history=send` | JSON `nativeRef`, `sourceVersion`, canonical `submissionId` | Original send status projection with an explicit native reference |

Native references are bounded to 2,048 characters and cursors to 1,024. Cursor domains bind the source, board, viewer, revision and, for comments, path. A send read requires the original parent request ID, deterministic child IDs and request IDs, and matching original receipt/source records. Semantic replay aliases cannot invent a parent. Existing default and snapshot GET modes preserve their contracts.

## 4. Security, tenant isolation, and privacy

The existing route remains authenticated, same-origin where required by its original guard, workspace scoped, and read-only. PAT workspace fencing and final local Task/Workspace authority are rechecked in the original transaction. History creates no binding or board and performs no provider lookup, queue wake, dispatch, or business write. Retained old-Run history does not require current GitHub credentials or retarget to a new Run.

Frozen text and anchors remain subject to current owner/viewer secret masks; unsafe complete input is refused rather than truncated. Proofs contain hashes and identifiers, not copied comment bodies. No secrets, telemetry attributes, or new runtime flags are introduced.

## 5. Compatibility, migrations, and rollback

Only the existing batch `snapshotId` becomes nullable, with a fail-closed CHECK requiring v2 input and v2 proof for NULL rows. Missing and JSON-null fields are rejected. Legacy comments remain snapshot-backed with their existing foreign keys. Existing rows are neither rewritten nor deleted; v1 NULL-proof and v1 proof-bearing readers remain supported.

Rollout order is schema expansion, this compatibility reader artifact, then a separate native writer. The writer must not emit its first v2 row until the deployed API, Factory dispatcher, device claim reader and every permitted rollback artifact contain this reader. A merged commit or staging result alone does not establish that production floor. Record the exact deployed artifact and rollback set in the writer release evidence. After the first v2 row, reverting below that floor is unsafe even if native submission is stopped. This reader change does not raise the production floor by itself because it creates no v2 records in production.

## 6. Verification plan

Use isolated PostgreSQL 17 and synthetic loopback HTTP with the real Task GET, retained scope, batch tables, Factory dispatch and device claim paths. Verify legacy NULL-proof, v1 proof and v2 matrices; wrong binding, transplanted proof, unknown version and SQL NULL refusal; bounded pages; canonical parent and aliases; token versus local-ACL revocation; full body/anchor preservation; zero history business writes/provider effects; and v2 settlement leaving snapshot comments untouched. Run the exact new tests against the old reader before restoring the new reader with identical test bytes.

Owning gates: `pnpm test:coding-workspace-db`, `pnpm test:factory-checks-db`, `pnpm test:coding-workspace-diff`, `pnpm test:api`, `pnpm typecheck`, `pnpm build`, then the original complete `pnpm local:ready --test=check --report=...` and readiness verifier on the frozen candidate. UI screenshots are not needed for this backend-only change. Production checks remain with the authorized release owner and must confirm deployed reader/rollback identity before any writer is enabled.

## 7. Alternatives considered

| Option | Trade-off | Decision |
| --- | --- | --- |
| Make mutable comments snapshot-free | Weakens the original composite snapshot foreign-key boundary and changes old board mutations | Keep native comments frozen in existing batches |
| Add a second native ledger | Duplicates receipts, idempotency and delivery state | Reuse original batches and task-send parent |
| Reuse v1 evidence as a native reader | Still depends on a retained snapshot | Introduce an explicit strict stored v2 union |

## 8. Rollout and observation

Readers ship enabled. Existing route and delivery errors expose invalid or unreadable history through their established error codes. No new polling, paid model calls, or kill switch is needed. A separate writer change must establish its real provider/source proof and production rollback floor before producing native batches.
