# Design Doc: Frozen PR source evidence on existing review batches

- **Status:** Accepted
- **Owner:** Pro 2
- **Tracking issue:** [#3413](https://github.com/aspectly-labs/Mikka/issues/3413)
- **Target repositories:** `aspectly-labs/Mikka`
- **Related specs:** [Development workflow](../dev-workflow.md), [primitive architecture](../architecture/primitives.md), [hosted compatibility](decisions/2026-11-20-1300-hosted-api-compatibility.md)

## 1. Problem and non-goals

Existing review deliveries freeze their input and receipt, but do not retain a separate bounded proof of the selected PR source. The original batch still references an immutable diff snapshot. This additive step records that source at the existing prepare boundary and checks it at delivery, receipt and Worker feedback readers.

This does not implement an archive-free native submission, switch hosted consumers, remove snapshots, backfill history, create another writer or replace the operation ledger. It stores no comment, path, patch, note or check-log plaintext.

## 2. Current state and ownership

`diff/agent-delivery.ts::prepareAgentReviewInTransaction` and `diff/github-delivery.ts::prepareGitHubReviewInTransaction` share `diff/batch-store.ts::insertReviewBatch`. Task send calls both in its original single transaction. The existing frozen input remains strict version 1; its fingerprint remains SHA-256 of `[snapshotId, destination, frozenInput]`.

The source manifest version already binds the complete ordered file-version sequence, base/head and verified GitHub identity in `diff/store.ts::manifestRevision`. No additional manifest scan or provider request is needed. `sourceAccess.manifestComplete` proves the manifest; `counts.complete` only describes loaded patches and is not an admission condition for this proof.

## 3. Schema and validation

One nullable `coding_workspace_review_batches.sourceEvidence` JSONB column holds a closed version-1 object: snapshot, workspace, Task, Run and repository IDs; a domain-separated scope digest; destination, original fingerprint and source version; GitHub repository/PR identity, head, target-branch base and diff base; optional existing Factory identity; and selected comment IDs with canonical anchor SHA-256 digests.

The scope digest binds the original actor, board and complete repository identity, including its version, owner and repository key. Arbitrarily long labels enter only this digest. Anchors use a versioned fixed array of snapshot/version, path/previous path, side, line range and hunk fingerprint; no JSON object-key ordering is assumed. Proof values are consistency evidence, never authorization or a current-HEAD assertion.

The original public and frozen schemas already limit selections to 50 comments. At those existing maxima, including 64-character SHAs, the largest Factory identity and a 40-digit GitHub ID, this ASCII-only envelope is at most 7,568 compact JSON bytes (7,808 with JSONB text separators), below its separate 16,384-byte storage limit. The original 32,768-byte frozen-input budget is unchanged.

The new column is immutable, including NULL. A new verified PR batch receives proof in the same INSERT as its frozen input. Non-PR batches and old NULL rows remain compatible. Semantic deduplication returns the original row and never fills or replaces its proof. A present malformed or mismatched proof raises the existing `workspace_review_conflict`; it cannot fall back to NULL behavior.

`readReviewBatch` joins the immutable snapshot in its existing query. The receipt page already holds that snapshot. `feedback-brief.ts` joins it in the original Worker-prompt and native-resume queries. These readers recompute the proof against the original input and source without another database round trip. The existing Task `sentCounts` and accepted-comment display projections continue to use their original input contract; this change does not claim every historical projection consumes the new field.

## 4. Security and privacy

No endpoint, route guard, credential or PAT boundary changes. Existing Task/session/workspace authority, GitHub user grants, current-source checks, masks, once-only ledger effects and positive provider reconciliation remain mandatory. The source proof adds no authority and contains no secret values or raw user content. There is no new telemetry field.

## 5. Compatibility, migration and rollback

The migration is generated with `pnpm migration:new workspace_review_source_evidence` and is additive. Existing snapshot foreign keys, immutable inputs, fingerprints, operation IDs, receipts and row lifetimes remain intact. An independent trigger protects only the new column and permits the existing delivery state transitions. There is no history rewrite or backfill.

Deploy schema before the reader/writer artifact. The preceding artifact continues to read strict v1 input and can insert rows using the old column list, producing NULL evidence. Rollback selects that preceding immutable artifact or a normal revert PR; the additive column stays. Accepted external effects and their original receipts are retained. No API version or floor changes are required because requests and responses are unchanged.

## 6. Verification

The existing GitHub delivery PG17 owner upgrades a preceding schema containing a prepared legacy batch, then proves exact and semantic replay with the original ID/fingerprint and one provider POST. Its fresh PR prepare cases cover source identity, distinct target/diff bases, all 50 anchors, immutable proof, bad/transplanted proof rejection and receipt pagination. The Task-send owner checks both durable child proofs before the first external effect; the Factory dispatch owner checks prompt/resume rejection before content can escape. Existing non-PR and NULL receipt behavior stays covered by those owners.

For the negative control, keep the new DDL and final tests while restoring the baseline product readers/writer. It must fail through missing persistence or a bad proof reaching an actual consumer, not through a missing table/module. Restore the frozen candidate, then run the same owners, `pnpm test:coding-workspace-db`, `pnpm test:factory-checks-db`, `pnpm test:api`, `pnpm build:server`, full `pnpm check`, and original Local-first Ready/verify commands. Fresh replay and schema upgrade use isolated PG17 only. No UI changed, so visual gates are inapplicable.

## 7. Alternatives

Adding fields to frozen input would break strict old readers and change semantic fingerprints. A separate ledger would duplicate established idempotency and delivery ownership. Removing the archive FK now would discard proven historical anchors before native-source consumers are ready. The compatible nullable proof column avoids those changes.

## 8. Rollout and observation

The writer and validators ship enabled after the additive migration; there is no runtime flag. Existing request errors expose a failed consistency check through the existing contract. Local validation and merge do not establish a production effect: the release owner must identify the serving artifact and migration, then verify the protected review flow and retained receipts. Archive retirement and native submission remain separate work under #3413.
