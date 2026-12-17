# Private Threads and named collaboration

- Date: 2026-12-17 19:30 UTC
- **Status:** Accepted
- Source: [#4066](https://github.com/aspectly-labs/Mikka/issues/4066), Thread collaboration decision

## Decision

A verified owner's Bots and agent Threads can exchange ordinary messages within their Workspace, including between Environments. Existing owner access is enough; no per-message approval or steering grant is introduced. Inbox routes keep authenticating the sender and resolving the recipient in the same Workspace.

Threads are private by default. A verified owner may name a current member of
the same Workspace and grant that account read-only or read and comment access
on one Thread. The current named grant is authoritative; legacy workspace
visibility, Bot or steer grants, and public transcript snapshots do not
authorize collaboration. Revoking it prevents further access and notes without
deleting history. A recipient opens the exact shared Thread; there is no cross-owner listing. Bot chats stay private to their owner. Drive, artifact and other resource custody are unchanged. The sharing endpoint never converts an existing independent grant into a named share.

Ordinary messages are peer data. A same-owner active Thread can receive them
without a special steering grant. Named collaborators' comments remain visible
in the authenticated conversation, never in the owner's execution, fork replay,
machine input or personal integration context. They cannot admit work, start or
resume an execution or become owner instructions. Existing explicit controls
remain separate; cross-owner steer/resume are disabled until an existing
actor-scoped execution path can preserve Thread ownership without using the
owner's personal machine or credentials.
