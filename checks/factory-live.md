# Group chat, work ownership and access changes

**Result** — The original pairing retained two stale thread labels after task access was revoked. The corrected pairing passed a fresh two-user browser run without a reload between revocation and regrant.

| Component | Revision | Run on 2026-12-26 UTC |
| --- | --- | --- |
| Mikka backend, both runs | `173bad3078b571b75d4ff20a04f5a932f69bb0bb` | Same code throughout |
| Mikka frontend, original | `6c9a868e1595f24807aef7377cb598610e4e5a5b` | 15:30:33–15:30:58 |
| Mikka frontend, corrected | `4191205f2198929ef54288407193c35108fa57cc` | 15:37:52–15:38:32 |

## Method

An isolated PostgreSQL 17.11 database, Node.js 24.19.0, H3, Better Auth, the live WebSocket gateway and Chromium 154 ran locally. Two synthetic accounts shared a workspace. The task owner controlled access and the viewer owned the work thread. The fixture seeded a running group conversation, a task binding and a failed work run with a successful retry. The browser used the built Web app and real RPC responses. The harness routed the task and changed permission grants through the backend domain operations. It observed browser requests, live events and rendered controls, and checked database cardinalities.

## Findings

- The directory returned one working group conversation and one work thread. The running chat turn had no independent work entry. Direct thread reads returned HTTP 200 for the valid work and HTTP 400 with `runNotFound` for the group turn, including after simulating a historical thread link.
- Opening the unbound work made one thread-detail request. The paired `factory_task` and `factory_issue` notifications caused one further detail read, one flow read and one activity read. The UI showed the server's spec stage. Replaying the same routing command kept one Factory task, one group binding, one issue-linked work thread and two runs. Reopening the bound thread made one detail read. No secondary `agents.findThreadIssue` or `task-domain.getTaskPresentations` requests occurred.
- Before the fix, an independent directory read after revocation returned only the chat. The browser hid the work content but still displayed its title in both navigation and the workspace tab. The new browser regression also failed against the original frontend.
- After the fix, revocation delivered `issue_document`. The browser fetched the directory and detail once each. The directory omitted the work, the detail returned 400 and both Factory endpoints returned 404. The old title disappeared from navigation and the tab. The flow, handoff and inspector were absent. An independent same-workspace directory request confirmed the task ID was absent.
- Restoring read access delivered another `issue_document`. One directory and one detail request restored both labels and the server-backed spec stage. Chromium reported zero page errors. Counts for access changes exclude the independent control request.

## Checks and limits

`pnpm verify` passed on the corrected frontend, including 414 tests across 26 files. The new revocation test passed four consecutive runs with one Playwright worker. A separate selection of 28 browser tests covering threads, Factory, revocation and citations passed with two workers.

The run exercised an open Web thread. It did not run the native desktop shell, autonomous agent execution, or a production deployment. A local model catalog fixture and disabled mail kept external services out of the test. The retry and chat records were seeded, so the database counts establish read behavior and routing replay for those records. They do not measure autonomous retry scheduling.
