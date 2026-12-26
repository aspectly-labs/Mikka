# Factory work and access changes in Chromium

**Result — Both retry scenarios passed.**

- Backend `981c50726cd4bc1de289ca62b537698abc71ceee`
- Web frontend `52706c68232a38ccd693eac419b13d2836bd6c1b`
- PostgreSQL 17.11, Better Auth, H3, live WebSocket and Chromium 154 on loopback. The browser used a fresh production Web build. Two synthetic users represented the task owner and the work-thread owner.

## Scenarios on 2026-12-26 UTC

The fixture seeded one group conversation, a task binding and two work attempts related by retryOf. The browser read the actual directory, opened the work, observed the Factory route, reopened the bound work and then stayed on that page through revocation and regrant. The harness invoked the normal backend routing and authorization domain operations.

- 15:54:02–15:54:30. Failed attempt followed by a stopped retry. Without a Factory binding the flow bar reported stage `cancelled` and outcome `unknown`. It did not claim a completed answer. The real bound workflow then supplied the spec stage.
- 15:52:56–15:53:23. Failed attempt followed by a successful retry. Before binding, the UI reported a completed answer. The bound workflow supplied the spec stage even after reopening the thread.

Both runs checked the original failed root status separately from the continuation ID and status. The continuation matched the latest run and its stored result. The original status is preserved on the wire by design.

## Results

1. One directory chat retained its working indicator alongside one work item. A group-only turn returned HTTP 400 with `runNotFound`, both before and after a historical thread link was seeded. The work opened over the same authenticated transport with HTTP 200.
2. Routing the work emitted `factory_task` and `factory_issue`. The browser made one thread-detail read, one flow read and one activity read for the pair. Replaying the route left one Factory task, one group binding, one work thread and two attempts. Reopening took one detail request. No secondary identity reads through `agents.findThreadIssue` or `task-domain.getTaskPresentations` occurred.
3. On revocation the thread detail returned 400. Independent requests by the same viewer to the real flow and activity endpoints returned 404. The authoritative directory retained only the chat. The thread screen, message history, timeline, thread buttons, handoff and inspector were absent. Neither navigation nor the open tab retained the title.
4. Restoring read access brought back both labels and the server spec stage without a reload. Flow and activity returned 200. Revocation and restoration each generated one unfiltered directory read and one detail read. The page made no Factory mutations and reported no JavaScript errors. Independent controls are excluded from page request counts.

## Limits

Previous exploratory probes assumed the root status followed the newest attempt and relied on observing every in-flight response during navigation or unmount. The final probes verified the stored attempt and matching continuation, separately tested rendered state and rechecked both denied endpoints directly. Chromium can abort a Factory read when the thread closes.

These runs covered an open Web thread. They did not exercise Electron, a live model, autonomous retry scheduling, or production services. A local model catalog fixture and disabled mail kept external services out of the test. The records were seeded, so the counts establish ownership and replay behavior for this stored history.
