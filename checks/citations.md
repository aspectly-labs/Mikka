# Live task citations across two signed-in accounts

Passed on 2026-12-26 from 13:30:15 to 13:30:55 UTC (local test host clock).

- Backend `4bc3feda33a5751a639b5d18fac44c852dfae41e`
- Frontend `e2d13e131fa24c2ec98092b0e0ba45768ad2c372`. The only diff against `6eb10a4` is an unrelated test assertion in `e2e/workspace.spec.ts`.
- PostgreSQL 17.11, Node 24.19.0, Chromium 154.0.8037.57. Two synthetic users signed in via Better Auth in separate browser contexts on the same team workspace. The browser used the local community backend and built-in WebSocket gateway. Email was disabled. The model provider was a local fixture.
- The task owner changed ACLs through the backend's `changeResourceAccess` function. The test checked the member's effective permission in PostgreSQL. The owner then sent two authenticated `issue-operations.setIssueDeleted` RPCs from their browser to delete and restore the task. The member kept the same chat open without manually refreshing or navigating away.

The counters show the member's cumulative `coordinator.syncCoordinatorChat` requests and HTTP 200 responses. Link counts refer to the task snapshot in that chat. Times are UTC observations after each operation, not latency estimates.

| Time | Operation | Citation events observed | Requests / responses | Visible task links |
| --- | --- | --- | --- | --- |
| 13:30:39.355 | Initial read | live_ready | 1 / 1 | 1 |
| 13:30:43.010 | Private task never granted to this member | issue_document for another task | 1 / 1 | 1 |
| 13:30:45.940 | Revoke access | issue_document | 2 / 2 | 0 |
| 13:30:48.906 | Restore access | issue_document | 3 / 3 | 1 |
| 13:30:51.708 | Soft delete | issue_document | 4 / 4 | 0 |
| 13:30:54.568 | Restore task | issue_document, issue_relations | 5 / 5 | 1 |

All four incremental requests sent exactly the previously authorized task ID in `sourceIds`. Each response had `unchanged: true` and refreshed citation metadata. The member saw neither the private task's title nor a withdrawn title. Restoring a task triggered a single chat read even with both events. Both pages reported zero uncaught errors. The temporary database was removed after the run.

This is a local integration check. It does not exercise an external gateway, a provider, deployment, or a first-ever grant for a previously unknown citation.
