# Factory flow

A person asks for work in a conversation. The Coordinator and the Agent can ask a question, deliver the answer or files in that conversation, or request a decision on a proposed change. One [Blueprint](../../lib/factory/blueprint-spec.ts) defines the ordered exit conditions. The [engine](../../lib/factory/blueprint-engine.ts) applies them and records the definition digest and transition IDs. A graph describes possible paths. A task history includes only the steps the task actually visited.

## Conversation intake

Bot Chat keeps the Bot's shared conversation. New chat starts an isolated work thread under that Bot with the first message. Both use [Eve triage](../../lib/factory/foreman.ts) and preserve the Bot's Environment. Each accepted message starts a new attempt on the thread's Factory task. The attempt records its source ID and Blueprint path. The conversation owns the message text.

| Eve's decision | What happens next |
| --- | --- |
| Answer | The reply goes from triage through handoff to completion. This path needs no execution, candidate, approval or publication. |
| Ask a question | Triage waits for the person. An open Eve interaction can resume its own turn. |
| Delegate work | Bot Chat links the worker's thread. An isolated chat keeps work in its own thread. The execution owns progress after handoff. |

A follow-up can resume the latest finished worker only when the current Foreman handoff authorizes execution in that thread. A late result cannot change a newer attempt. The [database tests](../../tests/foreman.db.test.ts) cover replay, isolation, stale outcomes and repeated worker admission.

## Results

The [public flow](../../lib/factory/public-flow.ts) supplies the same completion facts to task detail, thread activity, lists and Inbox. The public stages are `triage`, `spec`, `implement`, `review`, `handoff`, `completed` and `cancelled`. A task may skip stages. Consumers should show the reason for a wait or transition and link to the question, thread, candidate or review that explains it.

| Completion | Evidence | Person's action |
| --- | --- | --- |
| `answered` | The host recorded a successful answer | Read or ask a follow-up |
| `delivered` | A successful, direct thread turn produced a deliverable | Read the document or open the changed file |
| `accepted` | A current report or deliverable candidate has an acceptance receipt from the task owner | Accept the identified candidate when requested |
| `merged` | GitHub confirmed a merged PR with the candidate's exact head SHA | Merge as the authorized GitHub user, or merge on GitHub |

Direct answers and files finish within their thread. An issue with a candidate under review can require an explicit handoff. A missing PR URL carries no information about the candidate's kind. A closed PR, a passed review and a completed run are each insufficient evidence of a merge. A different or unverified merged head blocks the task with `pullRequest.mergeIssue` set to `different_head` or `unverified_head`. It cannot accept a different revision or trigger another merge.

## Conversation and history

Use the originating thread for continuations. The root retains the original request. Current status, stop requests and failure come from the latest execution. The host binds an attempt to its request epoch. A new request cannot reuse the previous request's completion or a decision on another candidate.

[Thread history](../../lib/thread-history-read.ts) groups output by its producing run. A checkpoint records the turn's patch separately from the cumulative workspace recovery data. A history read returns a bounded summary and references to the exact document versions. A detail read checks access to the same thread and run before returning the patch. Large or unavailable diffs have an explicit state. Never substitute the latest workspace diff for a previous turn. Reopening a document after a later edit should show the version that was delivered then.

## Observations and the single review

Implementation owns validation and reports actual observations, checks, UI evidence and unresolved uncertainty. An unavailable environment, tool or check is `unverified`, with a reason and `passed: false`. Workers cannot manufacture a pass or delegate the choice of a command to the person.

An independent read-only reviewer inspects the fixed candidate and evidence. The verdict is `passed`, `changes_requested` or `needs_judgment`. A clear finding returns to implementation. The implementer records the repair and its checks, then hands the result to the person. An ambiguous finding or unavailable observation goes to handoff. A review of an earlier candidate remains visible as history, with `currentCandidateReviewed: false`. The repaired candidate never inherits a claim of independent review.

The acceptance Artifact combines the producer's observations, separate review evidence and real captures. Its association is scoped to the task, candidate and producing run. A changed report creates a version. A duplicate retry does not. The current projection omits the report while a new candidate is being prepared. Media links require authenticated access. [Task activity](task-activity-v1.md) describes the timeline, workers and evidence.

## Browser operations

The API paths below are relative to the application origin. Use a live human session and the application origin for writes. Reload the current target after a stale request. Repeating a submission uses the original idempotency identifier. A new user decision gets a new identifier.

| Operation | Read or write | Required target |
| --- | --- | --- |
| Follow progress | `GET /api/factory/tasks/:taskId/flow` | Authorized task and current source in one read snapshot |
| Inspect worker evidence | `GET /api/factory/tasks/:taskId/activity` | Same task and visible attempts |
| Answer | `GET /api/factory/questions?taskId=…`, then `POST /api/factory/questions/:questionId` | Current question reference, answer ID and text |
| Confirm the plan | `POST /api/factory/tasks/:taskId/flow` with `approve_spec` | Task ID, revision, completed plan and event ID |
| Inspect a handoff | `GET /api/factory/tasks/:taskId/approval` | Current binding and evidence manifest |
| Accept or merge | `POST /api/factory/tasks/:taskId/approval` with `accept` or `merge` | Exact task, issue, attempt, revision, candidate and event ID |
| Request changes | Same endpoint with `reject` | Current revision and candidate, event ID, optional note or failed evidence |

[Plan approval](../../lib/factory/spec-approval.ts) verifies the successful submitted run, records the human decision and dispatches the executor in the same host transaction. The executor has its own profile and permissions. [Acceptance](../../lib/factory/acceptance.ts) records the owner decision locally. [Merge](../../lib/factory/merge.ts) uses the person's GitHub identity, verifies the live target and records the result. An uncertain provider response stays pending as `merging`. Reconciliation reads the provider state before any retry. The [Skill approval](494-approve-and-publish.md) path is separate and only activates the exact allowed target.

A pending question, plan review, handoff, block or failure can supply `needsYou`. Only a live human decision should generate a prompt. A worker's internal `waiting_input` alone is insufficient. UI selection, message drafts and confirmations belong to the current request.

## Deployment

Apply the [turn patch migration](../../drizzle/20261229214821_add_run_checkpoint_turn_patch.sql) before using the paired service, daemon and web changes. The API response's numeric schema discriminator, task revisions, document versions and candidate receipts have distinct purposes. There is one executable task flow. Retired work does not resume through a compatibility path.

## Historical monitor attempts

Monitoring, separate verification and post-publication incident creation are retired. Historical migration records and audit evidence remain. No active transition, retry action or scheduled job starts a monitor attempt.
