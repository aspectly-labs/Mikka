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
