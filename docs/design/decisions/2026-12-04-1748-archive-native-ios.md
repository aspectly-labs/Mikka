# Archive native iOS

- **Status:** Accepted
- **Date:** 2026-12-04
- **Decision owner:** Alex

Native iOS is archived. Frontend development and acceptance focus on Web and Electron, including their narrow layouts. Allocate new UI work to those active clients.

## Source and delivery

- Preserve the native client and prior acceptance evidence for historical reference. Treat native client source and dedicated native release tooling as read-only archived scope.
- The public merge selector reads the archive path check from current `main` and rejects candidate edits, additions, moves and deletions on its listed paths. Hosted UI enforces its owned native paths at its own merge gate.
- Halt new native sign, build and OTA publishing jobs. Retain historical workflows and access to existing released artifacts.
- Continue Web and Electron maintenance of shared backend logic, presentation contracts, locales and tokens. The `/api/mobile` namespace includes active Web and Electron callers. Evaluate those shared changes against the active clients.

## Work intake

Route iOS-only requests to the archive and mark their work items `archived`. Remove native tasks from active acceptance checklists. Keep archived handoffs and earlier decisions as history. An explicit new product decision is required to reopen native iOS development.

See the [native client archive](../mobile.md) and [build source of truth](../../operations/build-source-of-truth.md).
