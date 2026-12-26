# Live task citations after access changes

**Passed in two browser sessions on 2026-12-26, 15:00:35–15:01:05 UTC.** A private task that the member had never been allowed to read generated one document notification for its owner and none for the member. Neither chat refreshed. Before the fix, the same operation sent the task ID to both sessions.

- Backend under test `a63a635fa2ccac5e799ffa52346ca5a806674162`, compared with `711464d128a09184f5924055ade1cc9fe49bc85d`.
- Web build from frontend `6eb10a41f913d93cb1607b31ee5a41f5beb0327d`.
- Local PostgreSQL 17.11, Node.js 24.19.0, Chromium 154.0.8037.57, Better Auth and the built-in WebSocket gateway.

Two independently authenticated users kept separate Bot chats open. Both chats referenced the same task through a scheduled snapshot. The fixture changed access through the backend service. The owner deleted and restored the task through browser RPC. The table counts cumulative completed chat reads and visible links to that task.

| UTC | Operation | Owner reads | Owner links | Member reads | Member links |
| --- | --- | ---: | ---: | ---: | ---: |
| 15:00:51.053 | Initial access | 1 | 1 | 1 | 1 |
| 15:00:53.694 | Edit access to an unrelated private task | 1 | 1 | 1 | 1 |
| 15:00:56.459 | Revoke access | 2 | 1 | 2 | 0 |
| 15:00:59.342 | Grant access again | 3 | 1 | 3 | 1 |
| 15:01:02.151 | Soft delete | 4 | 0 | 4 | 0 |
| 15:01:04.911 | Restore | 5 | 1 | 5 | 1 |

Each session received exactly one `issue_document` event per change to the referenced task. Restoration also generated `issue_relations` but triggered only one read per session. All ten `coordinator.syncCoordinatorChat` requests returned HTTP 200. The eight incremental requests each selected only the referenced task and received `unchanged: true` with refreshed source metadata. The revoked member lost the title and link without a reload. No historical snapshot title appeared and no uncaught browser errors were recorded.

All 35 tests in the PostgreSQL issue-detail, panel notification, split-database ACL and personal resource privacy suites passed with no skips. The PostgreSQL regression reproduced the extra recipient before the fix. Afterward it covered private and shared visibility, explicit grants, expired grants, revocation, grant expiry before dispatch and suspension before dispatch.

**Limits.** This exercise covered task access changes and citation refresh with synthetic data. It did not test all possible event producers. The local model catalog and workflow timers logged failures outside the citation checks. No external delivery or timer execution is claimed.
