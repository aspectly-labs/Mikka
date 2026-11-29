# Coding Workspace Task review API

Use this reference to connect the Web, hosted and iOS review surfaces to the
Task adapters. See [Run review API](coding-workspace-review-api.md) for the
underlying source, local board and native GitHub thread endpoints.

Backend ownership: #1721 / #1722. UI ownership: #1731–#1735. These adapters
reuse the Run workspace source, review board, GitHub operation ledger and
Factory merge ledger. They do not introduce another execution or merge state
machine. The approved layout is decision `2026-11-08-1230-coding-workspace`.

## Identity and permissions

All Task endpoints use `/api/tasks/:taskId/review`. A session may select
`workspaceId`; a personal access token remains pinned to its own Workspace.
Task visibility, active membership and the frozen Run/Repo/Workspace binding
are checked independently. The persisted Task owner selects the newest task
thread; the viewer's thread, group chats, Factory review/verify/monitor runs
and a Bot's current repository never select the source.

Sending to the Agent and merging require the Task owner's real session.
Native iOS sessions use the existing mobile origin policy. Cross-site browser
writes are refused. A PAT cannot become a human GitHub writer. Native GitHub
reads and writes use the viewing/writing person's connection, never the Task
owner's credential on behalf of a teammate or an installation token posing as
a human. A teammate can keep independent local Reviewed marks.

`permissions` describes an action, not a machine lease. Terminal/preview
eligibility and revocation are owned by #1723/#1724. Every action still
revalidates its actual authority; a previous summary is not an authorization.

## References and reads

```ts
type ReviewRef = { snapshotId: string; sourceVersion: string }
```

`sourceVersion` is the complete immutable source fingerprint, not HEAD. Dirty
working trees can have the same HEAD and different versions. Clients must keep
both reference fields through opening a file, adding comments, attaching
checks, pagination and retry. Never silently re-anchor comments after refresh.

| Method and suffix | Input | Result |
| --- | --- | --- |
| `GET /` | Optional `workspaceId`, reference pair, `cursor`, `limit` 1–100, `unreviewed=true/false`, or `commit` | `{summary, diff}` or `null` when the Task has no coding Run |
| `GET /summary` | Optional `workspaceId` | Whole-Task summary or `null` |
| `GET /file` | `snapshotId`, `sourceVersion`, `path`, optional comments `cursor` | `{reviewRef, file, comments, nextCommentsCursor?}` |
| `GET /checks` | `snapshotId`, `sourceVersion` | Complete native observation, or explicit `not_applicable` |
| `GET /checks` | `nativeRef` (JSON-encoded `summary.nativeChecksRef`), optional `workspaceId` | Read-only complete current PR checks without a snapshot |
| `GET /reviewed` | JSON-encoded `nativeRef` and `paths`, optional `workspaceId` | Verified file versions, `boardRevision` and the current viewer's marks |
| `POST /reviewed` | `reviewRef`, `expectedRevision`, `idempotencyKey`, `files: [{path,fileVersion,reviewed}]` | Original board mutation receipt and `reviewRef` |
| `POST /reviewed` | `nativeRef`, `expectedRevision`, `idempotencyKey`, `files: [{path,fileVersion,reviewed}]` | Original board mutation receipt and `nativeRef`, without a snapshot |

The file cursor is opaque and carries its exact reference and unread filter.
Do not combine a cursor with a commit filter. A commit filter requires a
reference with a known base and a full commit SHA; its range is the selected
review's base through that commit. It changes the displayed diff, not the
whole-Task summary or merge target. `diff.boardRevision` is the optimistic
concurrency value for Reviewed mutations. A stale board revision returns
`workspace_review_conflict`; reread before creating a new intent.

Summary counts and checks are nullable. `countsKnown=false` does not mean zero
changes. `reviewRef=null` means there is no available source to comment on.
File `format` distinguishes `unloaded`, `text`, `binary`, `too_large` and
`unavailable`; file `status` can also be `unavailable`. Base/HEAD may be null.
Source records its actual kind, observation time, staleness and reclamation.
Only a fresh, available working-tree read from a running machine is `live`.
A retained working snapshot shared with a teammate is historical evidence.

For a PR, the full-page response reads its summary state, counts and checks
from GitHub using the current viewer's connection. A failed live read returns
an error instead of archived metadata. The diff and its reference keep their
original source; a changed native HEAD or base makes that diff stale and
withdraws the old summary reference and write capabilities. This read does
not update the old pull-state cache. Default pages recheck the current Task
Run after network I/O. Explicit references and cursors may still read their
authorized historical Run, with its publication association rechecked before
rendering. Commit filters continue to show that Run's whole-review summary.

Sent inline comments come only from accepted Agent batches with this exact
snapshot and source version. The mutable board, a draft and a separately
accepted GitHub review cannot fabricate an Agent-delivered comment. Comments
are paginated at 100. Full board threads, replies, resolution, outdated state,
audit receipts and native GitHub threads remain available on the existing Run
API at `/api/runs/:runId/workspace/diff/:snapshotId/{review,github-review}` with
the explicit `repoId` and Workspace context.

Task list/detail reads embed `task.review`; citations embed issue `review` or
`source.issue.review`. Working and checkpoint metadata use retained local
evidence. Published PR metadata uses the current viewer's GitHub connection,
with deduplicated, exact PR numbers in documents of at most 20 and at most
four concurrent repository reads. One request shares the provider's deadline
and repository credential cache. A failed or partial provider document leaves
its PR summaries absent; archived PR state is never a fallback. Complete
results from other repositories and local working/checkpoint rows remain
available. No list read contacts a machine, fetches a diff or check log, or
creates a source snapshot. A first coding Run without a published PR can
therefore have an entry with unknown counts.

After provider I/O, bulk reads recheck every returned row's exact owner Run,
publication and candidate in one database query, including local rows in mixed
lists and requests where all provider batches failed. They then recheck Task visibility and membership
across the existing database boundaries. Moving a Task, replacing its source
Run or revoking membership suppresses the affected summary. The bulk adapter
does not grant the archive-independent `nativeMergeTarget`; that intent still
comes from the authoritative `GET /summary` read.
The mobile list and detail readers finish provider I/O before acquiring their
Workspace/Task read leases, then read the final payload under fresh authority.
Task presentations and citation sources likewise read their canonical local
payload after the provider answers; a missing summary alone does not prove
that a Task remains visible. This also applies when GitHub fails. Name-only
thread reads and message-reference delivery explicitly omit review enrichment,
so their existing database-only projections do not gain provider requests.
Bot chat reads and metadata refreshes recheck the same Bot's ownership and
Workspace after citation enrichment, including unchanged responses and failed
provider reads. Dropping a cited Task does not authorize the retained chat.
Mobile task list/detail reads use `review: null` when no summary exists.
Citations keep their existing shape by omitting `review` in that case; readers
should treat an absent property and null as no summary. The source-selection
hint stays private and never authorizes a source or an action.

## Retained native feedback history

The same Task `GET /` supports stored native-v2 feedback through three strict,
mutually exclusive history selectors. These selectors read original local
delivery facts; they do not request a new PR observation or create a source.
Pass the original JSON-encoded six-field `nativeRef` and its `sourceVersion`.
An accepted old Run remains selected even when the Task has a newer Run.

| Query | Additional input | Response |
| --- | --- | --- |
| `history=deliveries` | Optional `batchId` or `cursor` | `{readOnly:true, history, nativeRef, sourceVersion, batch}` or `{..., batches, nextCursor}`; 50 batches per page |
| `history=comments` | `path`, optional `cursor` | `{readOnly:true, history, nativeRef, sourceVersion, comments, revision, nextCursor}`; 100 comments per page |
| `history=send` | Canonical `submissionId` | Original send state/receipt fields with `nativeRef` and `sourceVersion` |

Comment entries retain `{id, anchor, body, author, sentAt}`. A v2 anchor contains
`version:2`, `sourceVersion`, `fileVersion`, `path`, optional `previousPath`,
`side`, `lineStart`, `lineEnd` and `hunkFingerprint`. It has no snapshot ID.
Only accepted Agent batches contribute inline history; duplicate comment IDs
project their first accepted record. Full bodies and anchors are preserved.
Current secret policy can refuse retained content; it never silently rewrites
an accepted anchor or truncates its body.

The native reference is bounded to 2,048 characters and a cursor to 1,024.
Cursors bind the original source, board, viewer and revision; comment cursors
also bind the path. Mixing history selectors with snapshot/default query
fields is invalid. A send read verifies the original `task_send` parent and
both deterministic child receipts and sources. A later semantic alias cannot
be supplied as if it were that original parent.

History remains subject to current local Task/Workspace and session/PAT
authority, including a final recheck. Accepted local facts do not require a
current GitHub token. Missing retained bindings or boards fail closed;
history creates no binding, board, archive, comment, batch, receipt or queue
entry. These compatibility readers do not add a native sender. Existing
snapshot send inputs, fingerprints and historical receipts are unchanged.
The [reader rollout contract](design/native-feedback-reader.md) defines the
production reader and rollback floor required before a separate writer can
persist its first native-v2 batch.

## Native PR Reviewed marks

For a PR without a diff archive, use the same six-field source locator as
`summary.nativeChecksRef`: `runId`, `repoId`, immutable GitHub `repositoryId`,
PR `number`, `baseSha` and `headSha`. It is independent of merge permission.
The locator is untrusted input; the server checks the current Task source,
publication/Factory association and the viewer's own GitHub connection.

Call `GET /reviewed` with `nativeRef=JSON.stringify(reference)` and
`paths=JSON.stringify(paths)`. Submit 1–100 distinct visible paths. Unknown,
mixed, duplicate and oversized query fields fail. The response is:

```ts
type NativeReviewedRead = {
  nativeRef: NativeChecksRef
  boardRevision: number
  files: Array<{ path: string; fileVersion: string; reviewed: boolean }>
}
```

Submit those exact file versions to `POST /reviewed` with `nativeRef`,
`expectedRevision: boardRevision`, an `idempotencyKey`, and the selected
`files: [{path,fileVersion,reviewed}]`. A request must contain exactly one of
`nativeRef` and `reviewRef`. The native response echoes `nativeRef` with the
existing `requestId`, `action`, `revision` and `changed` receipt fields.
Legacy input, responses and receipt fingerprints remain unchanged.

Both native operations read one bounded complete PR manifest for the whole
selected set. The proof reconciles every native file with both complete
immutable Git trees, including rename, mode and blob identity. The locator's
`baseSha` is the PR target tip; the file-version calculation uses the verified
diff merge-base and HEAD. A changed locator is refused; a changed HEAD, diff
base or file material yields a different file version. A target-tip advance
with identical diff material may preserve the mark after a fresh read.
Fast file-list responses alone do not authorize Reviewed writes.

Provider reads share one 25-second budget and caller cancellation, outside
the final database transaction. The transaction rechecks current source,
session/PAT, membership, viewer credential and both secret policies, then
compares the board revision and writes the current viewer's marks and receipt.
It does not make GitHub HEAD and PostgreSQL atomic: source changes after the
last native read cannot turn a mark for an old file version into a new one.

The original request-ID namespace spans both forms. Same-key changes conflict;
an exact completed request replays its original receipt under the original
Run's current local ACL, even after a new Run/HEAD or GitHub disconnection.
Replays do not update marks, their timestamps or the board revision. An undo
removes only the submitted file version. No snapshot, check observation,
feedback batch, operation ledger or GitHub mutation is created by this path.
This backend contract does not switch existing clients or migrate native
comments, send, attachments or historical evidence.

## Checks and current PR state

The snapshot reference form of `GET /checks` returns the retained evidence object:

```ts
type CheckRead = {
  reviewRef: ReviewRef
  state: 'complete'
  observationId: string
  observedAt: string
  headSha: string
  fingerprint: string
  counts: { total: number; failed: number; passed: number; pending: number; neutral: number }
  checks: Array<{
    id: string; name: string; nameTruncated: boolean
    status: 'failed' | 'passed' | 'pending' | 'neutral'
    conclusion: string | null; logExcerpt: string; logTruncated: boolean
  }>
}
```

Native check runs and latest commit statuses are both read, with complete
bounded pagination. `neutral`/`skipped` is separate from `passed`. Incomplete,
malformed or over-budget provider results are refused. Each check ID is an
opaque server observation reference; attachments submit IDs, never client log
text. Excerpts are masked before truncation and include `logTruncated`.

For display without a diff archive, use `getNativeReviewChecks(taskId,
summary.nativeChecksRef)`. A live PR summary exposes this locator to authorized
readers independently of merge permission, Factory eligibility or a retained
snapshot. It is null when no current native PR was read. The complete locator is:

```ts
type NativeChecksRef = {
  runId: string; repoId: string; repositoryId: string; number: number
  baseSha: string; headSha: string
}
```

Send its JSON as the single `nativeRef` query parameter. Do not combine it with
`snapshotId` or `sourceVersion`; unknown, duplicate, oversized and mixed query
fields are rejected. The server independently checks the current Task Run and
its publication, immutable repository identity, current viewer's native GitHub
credential, and exact HEAD/base before and after reading complete checks.
All native requests share one 25-second deadline and caller abort signal.
Network I/O holds no database transaction. The final response rechecks session,
membership, Task owner, current Run, publication, credential and mask policy.

The HTTP 200 response has `state: 'complete'`, `readOnly: true`, the exact
`nativeRef`, `headSha`, `observedAt`, `fingerprint`, counts and checks. Each check
also carries its native `kind` and `nativeId`; IDs start with
`github-native-check:`. Safe native log-page links may be present. These IDs
are display locators and cannot be used as `attachedChecks` in the retained
send contract. The read creates no snapshot, observation cache or wake event.
The adapter rejects changed source dimensions, incomplete or inconsistent
counts, duplicate check identities, legacy attachment IDs and any non-200
response. It never changes the requested HEAD or retries automatically.

A moved source returns `workspace_snapshot_outdated`; unavailable or incomplete
native checks remain a failure, not an empty success. The existing snapshot
read and durable failed-check attachment path retain their contracts.

PR state uses GitHub's current `reviewDecision` alongside open/closed/merged,
so an old accepted request-changes batch does not masquerade as current state
after dismissal. The immutable diff is never rewritten to store that state.
Cards with a published PR read current metadata as that viewer and expose its
observation time. A retained PR snapshot cannot supply state or check counts
when that live read fails.

## Send one review

`POST /send` accepts:

```ts
type Submission = {
  reviewRef: ReviewRef
  comments: Array<{ path: string; line: number; side: 'old' | 'new'; body: string }>
  note?: string
  attachedChecks: string[]
  idempotencyKey: string
}
```

Do not send client-only comment IDs. At most 50 line comments, 100 check refs,
4,000 characters per comment/note, and the existing complete Agent/native
batch bounds apply. Oversized feedback is refused before effects, not silently
truncated. One reference binds the whole batch.

Local comments, the Agent batch, the optional GitHub `REQUEST_CHANGES` batch
and their parent request receipt commit atomically before any external write.
GitHub is delivered first for a PR; an unknown or rejected native write does
not dispatch the Agent. Delivery reuses the established ledgers and the
current Factory/ordinary continuation path.

| HTTP | `state` | Meaning |
| --- | --- | --- |
| 200 | `sent` | Both required deliveries accepted; actual `messageId` and one-based `attempt` are present |
| 202 | `pending` | At least one result is not yet known; preserve the exact request |
| 409 | `partial` | GitHub accepted, Agent refused; both durable receipts are returned |
| 409 | `blocked` / `rejected` | The action cannot proceed; inspect the returned receipts/error |
| 403 | Durable child state, including `rejected`, `blocked` or `partial` | `github_permission` takes precedence for HTTP status; preserve the actual child outcome. Owner refusals can return only `error` and `reason` |

An exact retry uses the original key and payload. The same key with a changed
payload is rejected. Equivalent reordered submissions join the existing
accepted/uncertain plan. An unknown GitHub write is reconciled only with a
complete positive native receipt, never another POST. The display message and
accepted delivery share the original queue transaction.

The public `sendToAgent(taskId, submission, previousReceipt?)` adapter requires
the draft's frozen `reviewRef` and original key. It removes only client comment
IDs before validating the wire submission with the server's existing protocol.
It never fetches a replacement reference, changes a key, or retries a POST.
Every durable result retains the full parent and Agent/GitHub receipts;
`kind: 'sent'` alone also exposes the confirmed message and attempt. A durable
permission refusal returns `kind: 'denied'` with its complete `receipt`, while
a bare authority refusal has no receipt. Unknown or contradictory responses
throw `ReviewRequestError`.

`previousReceipt` is an optional, already validated receipt retained by the
caller for the same Task and frozen submission. Its reference is checked before
the request; the response must preserve its parent and child batch IDs and
whether a GitHub child exists. This parameter is not sent to the server and is
not a compare-and-swap precondition or proof of task, key, or payload ownership.
The first valid response establishes opaque server IDs: semantic deduplication
may reuse earlier IDs even for a different key. Board revisions and optional
error details can change on replay, so the adapter does not compare entire
responses or infer ordered delivery transitions from concurrently arriving
responses.

## Approve and merge

`GET /summary` and the PR summary in `GET /` read the associated PR's current
metadata from GitHub. Their
additive `nativeMergeTarget` is null or a native intent that does not require
an archived diff:

```ts
type NativeMergeTarget = {
  pullRef: {
    runId: string; repoId: string; repositoryId: string
    number: number; baseSha: string; producerRunId: string
  }
  binding: {
    taskId: string; issueId: string; attemptId: string
    revision: number; candidateId: string
  }
  expectedHeadSha: string
}
```

Only the owner session receives this target, after the actual host publication
and current Factory candidate match GitHub's HEAD. The PR must be open,
non-draft and known mergeable. The reference freezes the observed target base
and repository identity; it is a locator, never a grant. Before a new claim
the server resolves the authorized Run/Task and publication again. Before the
PUT it rechecks the Factory binding, session, membership, native credential,
complete checks, and GitHub's current HEAD and base under the existing lease.

Native writers submit this target to the same `POST /merge`; responses echo
`pullRef`. Exactly one of `pullRef` and `reviewRef` is accepted. Completed
native receipts remain bound to the original candidate after replacement or
GitHub credential revocation; an altered request with the same key conflicts.

This is the expansion stage of the client migration. Legacy `mergeTarget`,
`reviewRef` and `permissions.canMerge` keep their snapshot-bound meaning and
old request fingerprints remain unchanged. A native writer uses the presence
of `nativeMergeTarget` for eligibility, with the refusal response authoritative.
Hosted readers/writers switch in a separate change before archive retirement;
no old field, route or stored evidence is removed here.

Summary `mergeTarget` is null or:

```ts
type MergeTarget = {
  reviewRef: ReviewRef
  binding: {
    taskId: string; issueId: string; attemptId: string
    revision: number; candidateId: string
  }
  expectedHeadSha: string
}
```

`POST /merge` submits that exact target plus `idempotencyKey` and
`confirmFailedChecks`. With a failed check the 409 `needs_confirm` response
includes `checksFingerprint`; confirmation submits it as
`confirmedChecksFingerprint`. Keep the original target and check evidence.
Confirmation is a new explicit intent; use a new key, then preserve that exact
confirmed request for transport retries. `newIntentRequired=true` explicitly
signals that a previously claimed attempt was refused before its PUT.

Pending checks block merging. A changed candidate, head, base, Factory binding
or check fingerprint invalidates confirmation. The checks and authority are
revalidated immediately before the existing Factory merge invocation, after
its durable claim committed. A lost response remains 202 `pending`; retry
reads the original ledger and never makes another PUT. Only HTTP 200 with
`state=merged` and `reviewedHeadMerged=true` proves the reviewed commit merged.
An external merge of a different HEAD is `merged_elsewhere` with HTTP 409.

The additive `mergeNativeReview(taskId, submission)` client sends the complete
`nativeMergeTarget`, caller-owned idempotency key, confirmation flag and, when
confirmed, check fingerprint. It rejects a mixed archive/native intent and a
target belonging to another Task before HTTP. It neither generates a key nor
refreshes the target, confirms checks, or retries a write automatically.
Transport retries pass the same submission unchanged; a newly approved target
or failed-check confirmation is a new explicit intent with a new key.

Its result preserves `merged`, `pending`, `rejected` and `merged_elsewhere`
receipts, including merge ID, PR reference and expected/actual commit. Check
gates preserve the fingerprint and `newIntentRequired`; a known permission
denial preserves a supplied rejected receipt. Only a matching HTTP status and
internally consistent receipt can become a completion result. A different PR,
approved HEAD or confirmation binding, malformed receipt, or unrecognized
error throws `ReviewRequestError` with its status and original body. The legacy
`mergeReview` adapter remains unchanged for the separate hosted-client cutover.

## Invalidation and lifecycle

Use the existing Task-scoped live keys `issue_threads`, `pull_request_status`
and `factory_issue`, all keyed by the issue UUID in `summary.live.workspaceId`.
After a local action, invalidate that Task's existing review keys. The App's
already subscribed review/review-comment webhooks only invalidate delivered
PR metadata; their bodies never become approval or merge state. This change
does not enable check-run/check-suite/workflow subscriptions or add polling.

Session/PAT/Workspace/task access is checked again at final serialization and
before effects. Physical machine cleanup does not remove retained safe review
evidence. A newly unavailable checkpoint supersedes an older usable one.
Expired or superseded machine authority is never reconstructed from a Task's
newest repository or from a convenient current Bot.

Errors use the existing `workspace_*` / `workspace_review_*` codes, plus the
public owner/GitHub denial reasons and the explicit confirmation response.
Clients must distinguish 202 unknown from 200 accepted and must not clear a
pending review merely because a network request returned.
