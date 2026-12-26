# Authenticated Work and Factory checks

On 2026-12-26 UTC, each backend tree below was built and exercised twice against Mikka-frontend tree from local revision `14c1e506b6fb97c7740ce767823903c2ee37d749`. The two runs used separate synthetic workspaces and PostgreSQL 17 databases. Git tree IDs identify the tested content independently of commit metadata.

| Backend tree | Stop | Successful retry | Revoke and restore |
| --- | --- | --- | --- |
| `2285f9e5c2c6bfb2311c51bfe3d568fd936d099f` | Passed | Passed | Passed in both runs |
| `510b6131d42ad7bfdf87851dea45c430205eb173` | Passed | Passed | Passed in both runs |

## What was observed

- The signed-in browser opened the work directory, switched workspaces and returned. A separate active group turn never appeared as work.
- The stopped path rendered one cancelled item. A failed first attempt followed by a successful continuation rendered one completed answer. Each fixture had one task, one binding, one work thread and two attempts.
- Replaying the live event caused no duplicate read. Revoking task visibility cleared the history and task controls. Both flow and activity requests returned HTTP 404. Restoring access restored both responses to 200 and one task appeared again.

## Limits

The browser, H3 API, Better Auth, database queries and live gateway ran locally. The model endpoint and execution transitions used scripted fixtures. This did not run a production worker, a paid inference request, a release or a data backfill.

## Persisted work reads on 26 December 2026

Backend tree `532a8adf9a7855307403573c48688c73137b8345` ran against Mikka-frontend tree `52c0bd0c65ba5669ab102cc5bd8fd8b37dcc32be` with isolated PostgreSQL 17.11, H3, Better Auth and the live gateway. All ten Chromium scenarios passed, including a rerun after the probe had waited on a cancelled request during teardown.

- With the live connection already open, an inbox link resolved the run once and read one history page. When the socket opened mid-read, the initial detail request was cancelled and its replacement completed. On an existing page the next read sent the actual cursor and appended a single message.
- During a cold load we held two snapshots and revoked access. A fresh denial reached the browser before either snapshot was released. No observation showed protected history or controls after the denial. Restoring access took one detail read and one flow and activity read each.
- Retrying the failed inbox item retained one standalone work thread and two attempts with no board task. Reply and completion replay left the inbox empty. The stop and continuation scenarios kept the task and thread identities. Group activity stayed out of the work list.
- The Linux Electron 45 client ran locally with a temporary OS keyring. It signed in, switched workspace, reached the canonical thread from run and thread links, opened a second thread from the tray, restarted and signed out. Another member’s run and an out-of-workspace run returned no history. The first run exceeded the harness timeout during workspace selection. A longer local observation window passed without application changes.

Execution outcomes and the model used fixtures. These checks covered neither macOS nor a hosted deployment. They did not cover changing a pending Factory question while typing a draft.

## Queue fixtures and delayed replies on 26 December 2026

Backend tree `fc174146b9166881cb00bdad6a74f2ba6b596e02` keeps the runtime from `fff13d17cf22008d00550ad2385da2a3977482be`. The queue exposed fixtures that inserted attempts without a work identity. The updated fixtures use persisted workspace and thread bindings. Two raw SQL statements were retired from the tenant SQL baseline. No unbound read path or schema change was introduced.

- Both isolated PostgreSQL 17 HTTP and daemon journeys passed 29 checks, including retry and continuation on the original thread. Review and delivery passed 75 cases. Denied reads, tenant boundaries, stale worktrees and replay checks remained in place.
- Usage and secret handling passed 95 checks. Two concurrent runs produced distinct usage thread IDs, and subscription receipt replay produced no duplicate charge. Approval and policy checks passed 18 cases, including device loss. The locally seeded mailbox test exercised the business assertions. The restricted CI identity is verified only by the real queue.
- With admission tree `dc0f37829b23fbc726dce32b3891875e4a971825` and frontend tree `d8ab6dc6fb0a1a6a5a274f723f98723674962d45`, Chromium passed nine timing and navigation scenarios. Natural and early socket connections both performed one link lookup and one completed history read. A new message appended from the recorded cursor.
- Chromium and Linux Electron 45 both held earlier successful responses until after access was revoked. Neither restored history or controls. A fresh authorized read restored the view after regrant. When question B replaced question A before its response arrived, only B was visible with an empty draft and zero submissions. The desktop also exercised restart, tray navigation and sign-out.

These are isolated local checks with scripted execution outcomes. No production records, paid inference or macOS host were used.

## Current questions and one work identity on 26 December 2026

The local pair used backend Git tree `866a5aecd3e585027d23267d3e86b8ca40547bd6` and Mikka-frontend tree `34eb2788daf18370904358d659b55a0be9fc8638`. The backend source tree includes the question and retry changes. Changes to the line-count ledger are reported separately.

- The client passed type checks, lint, package boundaries, anti-bloat, the build and budget checks, 424 unit tests and 131 Chromium tests. A 4,000-character label was sent once as text, with the current reference and answer ID. The request no longer repeats the label in a field capped at 500 characters. With 1,440 by 900 and 390 by 780 viewports, a wheel reached the last option and a keyboard could reach the composer. After an HTTP 503 the next submission retained its answer ID.
- Nine Chromium scenarios used loopback PostgreSQL 17, H3, Better Auth and the live gateway. A deep link resolved once with an early or naturally timed connection. The latter superseded one in-flight read. A populated history used the exact cursor. A denied read cleared the page before two delayed snapshots arrived. Regrant restored the thread. A replacement question could be answered before the stale response returned, with no accidental submission. Admission, replay and stop kept the original work identity. The aggregate shell returned a nonzero status after recording nine successes. Independent verification of all nine child exits, raw results, build checksums and revision records passed.
- Three Linux Electron 45 sessions used the same client revision. Question replacement cleared the draft. Revocation and recovery passed. Direct links, workspace and member denials, the tray, restart, sign-out and process exit passed. The local desktop source copy matched all 7,647 tracked files.
- The search fixture used production thread admission. Eight compiled HTTP checks passed with application data and membership on separate PostgreSQL 17 services. Five subscription tests used locally compiled Go workers and synthetic accounts. Lint passed without either of the two former search SQL exceptions.
- The queue and placement implementation was tested with 27 admission cases, 29 quota cases, one usage check, 28 local and 22 simulated cloud provider cases, and 59 handoff, machine and recovery cases. A loopback Eve receiver acknowledged two distinct coordinator events. The terminal session send was a test double.

No hosted account or data, deployment, paid inference, external provider traffic or physical Mac was part of these acceptance scenarios. Models, device outcomes and external integrations used fixtures.

## Final paired verification on 26 December 2026

The last nine Chromium journeys used backend tree `4a7d5efc6a34f512ca8d21c71c4b763b11de4edf` and frontend tree `34eb2788daf18370904358d659b55a0be9fc8638`. All nine processes exited successfully. The report collector initially matched an older report as well. Repeating with exact revision labels verified all nine individual reports, their checksums and exit codes.

Final backend tree `5ef65d0ff2a1fd9e85af17bf24f6ec8ace897263` changes only the compatibility ledger descriptions from that browser run. The only other difference from the preceding compiled HTTP run is a lower anti-bloat baseline.

- The 551 desktop checks passed without skips with the official frontend required. Temporary dependency links were corrected to resolve the paired checkout before rerunning the full suite.
- All 7,647 backend files matched the final source when building Electron. Three more Linux Electron 45 sessions passed using the same frontend. They verified question replacement, the two pending reads at revocation, regrant, deep links, workspace and member denials, restart and sign-out.
- The Factory suite passed 415 checks. The seven database groups requiring explicit opt-in passed in separate local PostgreSQL runs. Routing passed 24 checks plus 23 database checks. All 94 database suite entries were accounted for once, including the 27 queue cases under the existing dispatch suite.
- Type checks, lint, architecture checks, tenant SQL lint, documentation checks, Knip, anti-bloat and the 14 compatibility checks passed. No workflow change was needed.

These checks used isolated data, loopback services and scripted provider responses. No deployment, data migration, paid model or physical Mac was used.

## Sibling retry isolation, thread_id reads, and 94-suite parity on 26 December 2026

Commit `6e2e75c3e0f2070ba6d6424203557c775e0cb3b7` (branch `refactor/one-work-queue-and-current-questions`, PR `#4617`) was verified locally against isolated PostgreSQL 17.11 (`mikka_4617_e2e`, `REQUIRE_DB=1`) and paired `Mikka-frontend` `main` (`42849a0`):

- Both `origin/main` and PR branch `scripts/run-db-tests.mjs` `inventory()` return exact `94` enrolled DB scripts (`test:run-dispatch` 7/7 + `test:factory-routing-db` 322/322, 0 skips).
- Rewrote `enrichSideNoteEvents` (`lib/thread-commands.ts`) and `listThreadChildren` (`lib/thread-lifecycle.ts`) onto direct `thread_id` LATERAL joins (zero `WITH RECURSIVE` / `legacy_chain`), clearing stale `'pending'` errors and preserving sibling `retryOf` / `continuesRunId` tracking; verified `tests/thread-lifecycle.db.test.ts` (14/14), `lib/thread-link-and-subagents.test.ts` (8/8), `lib/factory/thread-task-read.test.ts` (6/6), `lib/cloud-computer/thread-machine-task.db.test.ts` (126/126), `lib/live/panels.db.test.ts` (0 fail), `pnpm test:inbox-db` (16/16), `pnpm test:factory` (416/416), `lib/factory/questions/postgres.test.ts` (91/91), and `tests/artifact-delete.db.test.ts` (10/10).
- Restored `bindFactoryQuestionsWorkspace.settle` workspace resolution so raw existing-transaction callers (`thread-machine-task.db.test.ts`, `live/panels.db.test.ts`) pass without losing tenant isolation on deleted continuations.
- Static & governance checks passed: `pnpm typecheck`, `@mikka/protocol typecheck`, `pnpm check:anti-bloat` (11/11, delta `-100` LOC, 0 exemptions), `pnpm test:knip` (3/3, 0 new findings), `pnpm lint:code`, `pnpm docs:check`, `scripts/ci/architecture-approval-gate.mjs`, and `rule-as-code-audit`.

Limits: isolated local PG17 and fixtures; no hosted DB, account migration, paid inference, deployment, or macOS host. Full paired Chromium + Linux Electron 45 end-to-end verification follows on merged `main` across `Mikka` and `Mikka-frontend`.
