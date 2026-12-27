# Native feedback writer on the original delivery ledger

- **Status:** In Review
- **Owner:** Pro 2
- **Tracking issue:** #3413
- **Target repositories:** aspectly-labs/Mikka
- **Related specs:** [Compatibility reader](native-feedback-reader.md), [Engineering Handbook](../engineering/HANDBOOK.md), [primitives](../architecture/primitives.md)

## Problem and scope

The snapshot-backed Task feedback sender cannot send feedback selected from a native GitHub PR without first creating an archive. Native feedback now enters the existing Task send API, frozen batch store, GitHub operation ledger and Agent delivery owners. It does not create an archive snapshot or mutable board comments.

Hosted view selection and hooks remain with their existing UI owner. Existing archives, audit receipts, line anchors, accepted feedback and foreign keys remain available. This change does not retire archive storage or enable a second sender, ledger, dispatcher or runtime flag.

## Input and client contract

`POST /api/tasks/:taskId/review/send` accepts two mutually exclusive strict input families:

| Family | Frozen source | Other fields |
| --- | --- | --- |
| Existing | `reviewRef: { snapshotId, sourceVersion }` | Original comments, note, selected checks and idempotency key |
| Native | `nativeRef: { runId, repoId, repositoryId, number, baseSha, headSha }` and `sourceVersion` | The same line-comment, note, selected-check and idempotency-key limits |

The old parser preserves its original properties, defaults, v1 text and fingerprint. Native callers cannot supply a snapshot ID, comment ID, hunk, file version, provider log, replacement credential or Factory candidate. The server derives those facts from the complete source and current host authority.

The shared `sendToAgent` client accepts the explicit native family and validates the corresponding full receipt. Native receipts bind all six reference fields and the source version; both required children must retain the original source and distinct batch identities. A caller's previous receipt checks stable identities, including a canonical parent that predates a new semantic replay key. The client performs no automatic retry and imports only the browser-safe protocol leaves.

## Complete source proof

The sender resolves the selected Run's original publication and, when applicable, its retained Factory candidate. It verifies the connected person's current GitHub credential, exact repository identity, PR/base/head and open state. It reads the complete bounded file pagination and both Git trees, preserves the distinction between the target branch tip and actual diff merge base, and compares the computed manifest version with the supplied source version.

Each selected file reuses the existing full blob SHA, byte length, base64, patch text, EOF and hunk-coordinate validation. Native anchors contain the actual file version, source version, previous path, side, line interval and hunk fingerprint. The old snapshot wrapper and the native wrapper share this validation. Neither generates a synthetic snapshot.

Selected native Checks use the existing complete same-head checks/status reader. IDs bind repository, commit, kind and provider ID. Every selected ID must exist once and be failed in that observation; missing, duplicate, passed, foreign or incomplete evidence is refused. Complete selected evidence is frozen in the original batch budgets, with the existing mask and excerpt rules. No arbitrary log URL is fetched.

## One prepare transaction and original effects

The original board lock, capacity limits, deterministic Task parent ID, child IDs, child request IDs and `sendPlan.version=1` remain. That plan version describes dispatch records; the frozen native batch input is version 2. One transaction persists both native batches and all three receipts before a provider write. The v2 fingerprint and immutable source evidence use the compatibility reader's existing domains and independently retained host scope.

Exact retries read the original plan. Equivalent submissions under another key, including reordered equal comments, point to the original canonical parent and children. The semantic alias never becomes a new parent. SQL errors before a successful commit roll back the parent and both children together.

GitHub delivery reuses the existing reserve, claim, durable invoked marker, one POST, projection and positive reconciliation. New effects recheck current Task authority, credential, publication or Factory identity, mask policy and the frozen source. Original request, provider and transaction budgets stay unchanged. An executing or uncertain operation reconciles its original commit, marker and complete inline multiset; current PR movement cannot block that historical readback or authorize a second POST. Missing, ambiguous or incomplete readback remains unknown.

Agent delivery reuses the original resource lease, Workspace authority, live binding and delivery transaction. A live source runs the actual workspace diff reader and validates its complete path/blob/mode material against the native source without calling the archive capture wrapper. Ended ordinary threads use the existing continuation and Factory queue; exact Factory candidates use their existing repair dispatcher. The new Run or message, complete prompt and accepted batch commit together. Wake follows that commit.

Prepare commit acknowledgement loss does not dispatch an unconfirmed plan. An explicit retry first reads the original IDs and durable plan. Agent acknowledgement loss reads the committed original batch and message; it does not issue another message or queue. These domain transactions remain separate from the operation ledger's own explicit commit-state contract.

If GitHub was accepted but the source, worktree or authority changes before the Agent effect, the receipt retains that fact and reports the original partial or blocked state. It never fabricates delivery of the Agent child.

## Complete feedback within existing limits

Frozen batches retain each full comment and anchor. The native Agent prompt quotes a lossless JSON representation: `anchors` contains unique complete anchor objects and each comment contains its original `id`, `body` and `anchorIndex` into that array. Only byte-identical serialized anchors share an index. Different paths, sides, lines, previous paths or proof hashes remain distinct. A consumer reads the complete immutable text; it does not parse Markdown headings or truncate the last finding.

The existing 50-comment, 10,000-character feedback and 32,768-byte frozen-input limits are unchanged. This representation avoids repeatedly charging the same full anchor against the prompt budget while retaining every original body and reconstructible anchor. An input that still exceeds the original limits is rejected before preparation.

## Reader and production floor

The original native history GET selectors read the writer's actual parent and children. Factory prompt construction and device claim consume the same immutable Agent batch and fingerprint; v2 settlement does not mutate old snapshot comments.

Before the first production v2 row, the release owner must establish that the serving API, Factory dispatcher and device-claim artifacts, and every permitted rollback artifact, contain the compatibility reader. Record their actual artifact identities and allowed rollback set. A reader merge, green CI, local test or staging deployment does not prove that floor. After the first v2 row, disabling new sends does not make a reader older than that floor safe to restore. The native send entry returns `workspace_review_unavailable` before preparation in production while this floor is unverified. The hold also covers a production build without a deployment stage. Explicit preview and local acceptance can still exercise native sends. The existing snapshot sender and retained history readers remain available. Lift this hold in a reviewed release after recording the serving and rollback artifact identities. Also verify compatible readers on every API still reachable through a retained frontend pin.

## Verification

The original `send.db.test.ts` exercises real HTTP, BetterAuth, PG17, source Git objects, worktree receipts and original ledgers. It covers native source refusal, selected Checks, canonical replay and concurrency, SQL rollback, real committed-transaction acknowledgement loss, original-review recovery after PR movement, current authority, complete fifty-comment content and all three retained history selectors. The acknowledgement-loss fixture waits for a real PostgreSQL `COMMIT` result and then loses that result at the existing query seam; independent reads establish durable facts. It is not claimed as a physical network-disconnect test.

The existing Factory profile and API-key run owners additionally call the actual native HTTP writer and consume its generated batch through the real Factory repair, ordinary continuation, worker-definition freeze and device claim. Only provider HTTP, model-list transport and existing machine boundaries are synthetic. The shared upstream fixture creates no batch, receipt, message or dispatcher result.

Run the same final test bytes against the old snapshot-only writer for a business rejection, restore the frozen candidate, then complete its original diff, database, Factory, thread, API, browser-boundary, type, build and full `pnpm check` owners. Keep the old control, corrected candidate and any conditional skips separate. Local readiness and independent review bind the exact final source; protected CI and production acceptance remain subsequent gates.
