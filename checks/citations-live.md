# Live task citations in two browser sessions

**Passed** on 2026-12-26, 14:50:21–14:50:53 UTC. Revoking access removed the member’s link while keeping the owner’s link visible. Deletion removed both links. Restoring the task brought both back, with one chat refresh per session and no page reload.

- Backend commit `98813b12ae2cc8564fad595554c0f1bbd884ad17`.
- Frontend commit `6eb10a41f913d93cb1607b31ee5a41f5beb0327d`. The Web build used a clean source archive of this commit.
- Local test environment with PostgreSQL 17.11, Node.js 24.19.0, Chromium 154.0.8037.57, Better Auth and the built-in WebSocket gateway.

Two independently authenticated sessions kept separate Bot chats open. Both chats contained a scheduled snapshot referencing the same private task. The test used synthetic records, changed access through the backend access service and performed deletion and restoration through the browser RPC.

The read counts are cumulative completed `coordinator.syncCoordinatorChat` requests. All returned HTTP 200. Link counts refer to the shared task.

| UTC | Action | Owner reads | Owner links | Member reads | Member links |
| --- | --- | ---: | ---: | ---: | ---: |
| 14:50:38.352 | Initial access | 1 | 1 | 1 | 1 |
| 14:50:40.989 | Update a different private task | 1 | 1 | 1 | 1 |
| 14:50:43.767 | Revoke member access | 2 | 1 | 2 | 0 |
| 14:50:46.549 | Grant access again | 3 | 1 | 3 | 1 |
| 14:50:49.277 | Soft delete | 4 | 0 | 4 | 0 |
| 14:50:52.018 | Restore | 5 | 1 | 5 | 1 |

All eight incremental reads requested only the previously visible task in `sourceIds`. Each returned `unchanged: true` with refreshed source metadata. Both sessions received `issue_document` and `issue_relations` on restore. Each performed exactly one additional read. Visible links targeted the correct task, and neither chat exposed the historical snapshot title during the checks. No uncaught browser errors were recorded.

**Scope.** The unrelated task update sent an `issue_document` notification to both sessions. Neither chat refreshed, and the member did not see the unrelated title. This test does not establish that every notification excludes unrelated task identifiers. Local model catalog and timer fixtures logged errors outside the citation checks. The isolated database was removed after the run.
