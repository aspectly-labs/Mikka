# Human Factory acceptance (#494, #528, #4865)

The product operation depends on the candidate: accept repository code by merging its exact GitHub PR using the person's GitHub identity; accept a deliverable through its own acceptance record; activate a registered skill by approving it from a live human browser or native session. Accepting code never deploys the application. [Cloud delivery has a separate owner](../operations/build-source-of-truth.md).

## Native skill transaction

The local Skill registry is the only activation destination (`mikka-builtin:run-report`, preview or production). The Factory task lock fences the owner, attempt, revision and candidate. The registry owns immutable source bytes, and the evaluation service owns the latest completed assessment and its current lineage. Neither approval nor replay starts a model run or an external provider request.

The approval, stage history, activation, verified receipt and final task result commit in one PostgreSQL transaction. New requests do not produce a committed “reserved” or “uncertain” row. A failed registry write, mismatched receipt or unique conflict leaves no partial grant or effect. A repeated identical click returns the recorded result; using the same event for a different action does not. A refusal due to missing required visual/public evidence still records the existing blocked state.

## Prior releases and rollback

The older UI sends `publish` after `approve`, and may send `reconcile` for a pending record. For a completed operation these return the stored result under the same ownership, candidate and revision fences. If an older binary actually committed an unfinished skill, explicit publish can finish that same ID. Reconcile may complete a receipt from an existing activation but never creates the activation. A revoked grant, stopped task, or superseded candidate is not revived. An old remote deployment whose outcome is unknown is never retried or relabelled as successful. Failure and legacy provider receipts remain visible in the ledger.

Desktop 2513 only offered **Check status** for its reserved/uncertain rows. If no native effect exists, this read-only action cannot finish them. Rollout order: deploy the additive backend contract first, then publish a reviewed Mikka-frontend build in the official web and signed Desktop. The task owner opens that same task from the updated web client (or upgrades Desktop), selects **继续启用技能**, and receives the original publication ID. The old Desktop still displays the ledger; never make its status check create an activation. New **启用技能** applies the selected version to this task/repository scope and records the real activation as `production`; it does not deploy code or isolate a second preview registry. A previous operation never changes its recorded environment. Web/desktop may roll back independently while the schema and pending-row reader stay intact; if no working new client is available, pause retirement, do not relabel uncompleted users as migrated.

Keep the legacy *unfinished-row* continuation until (1) all writers run the atomic version and (2) authorized inventory confirms no `factory_publications` rows with `action='activate_skill'` and `status IN ('reserved','uncertain')`. Keep idempotent readback for released clients still sending the second request. No subscriber or historical receipt is removed by this change. Old binaries can still read successful rows and the same tables; rollback may produce new legacy unfinished rows, so do not retire the continuation during a rollback window.

## Verification

Use `pnpm test:factory-approval-db`, `pnpm test:factory-activity-http-db`, and the self-improvement registry/evaluation suites against an explicit disposable PostgreSQL 17 target. Tests verify concurrent click replay, transaction rollback after a local effect, scoped continuation of old rows, verified model evidence, ordinary browser credentials and unchanged code acceptance. No test performs a GitHub merge or cloud deployment.
