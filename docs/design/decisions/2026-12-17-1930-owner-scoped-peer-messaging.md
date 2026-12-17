# Owner-scoped peer messaging for the single-user phase

- Date: 2026-12-17 19:30 UTC
- **Status:** Accepted
- Source: [#4066 clarification](https://github.com/aspectly-labs/Mikka/issues/4066#issuecomment-7817731172)

## Decision

A verified owner's Bots and agent Threads can exchange ordinary messages within their Workspace, including between Environments. Existing owner access is enough; no per-message approval or steering grant is introduced. Inbox routes keep authenticating the sender and resolving the recipient in the same Workspace.

Private Thread and Bot history and execution control remain owner-scoped in this phase. A legacy share or steering grant does not make another person's history or execution available through the peer tools. This does not delete existing grants or decide how a later collaboration feature will work; Drive and artifact access are unchanged.

An ordinary message is peer data, not owner authority. It never admits Factory work, creates a Task, or resumes an ended Thread. An existing Bot can wake to read its inbox; an active Thread gets the message on its existing execution. An old Thread's mailbox may retain peer notes without waking it to execute. Explicit native steer or the owner's existing dispatch and resume controls are separate and leave the Thread's Environment unchanged.
