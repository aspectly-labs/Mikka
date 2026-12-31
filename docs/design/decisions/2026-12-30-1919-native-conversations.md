# Keep a native conversation across Worker turns

- **Status:** Accepted
- **Date:** 2026-12-30
- **Scope:** Factory, daemon, CLI, web and desktop
- **Decision source:** Product owner direction on native conversations, questions and Factory visibility

## Ownership

A signed-in person opens a Factory on their selected server. Factory membership and the permissions on the Bot and thread determine what they can see. A file or native transcript on their computer grants no access to a Mikka thread. Signing out closes Mikka's views in every window. It leaves the person's own CLI installation, provider login, working files and native history intact. See [sign-in](2026-12-30-0158-sign-in-before-work.md).

## Conversation lifetime

The [Blueprint](2026-12-30-0524-blueprint-worker-authority.md) decides who works. A role can have multiple Workers. The admitted Worker, original device, account and checkout determine where the native session belongs. The daemon [retains the live client](../../../packages/daemon/src/agents/local-sessions.ts) across compatible local turns. A completed turn alone never calls for a shutdown. The daemon can release idle resources. Scoped credentials and hosted leases keep their own lifetimes. If a client is gone, use a supported native continuation of the authorized session. Never search the device for the latest conversation by role.

Forward each Codex App Server request, Claude Agent SDK question or supported ACP request to its native caller. The harness decides which operations can proceed. Keep the original callback, request identity and structured options. Deliver the reply to that callback once. Do not generate a Factory approval, synthetic pause or second dispatch for an interactive request. A Blueprint gate still requires its own explicit decision.

Keep inputs, tool events, file handles and approved criteria separate. Forward available public deltas in order. Coalesce adjacent fragments briefly and flush before a boundary. Render a provisional plan only while it is live. The final item replaces its preview even if they differ. Display a schema-constrained decision only after the provider has produced its validated result. Never stream routing JSON or private reasoning to the conversation.

## What changes

- [One thread per task](2026-11-01-1330-one-thread-per-task.md) continues to identify the work. Independent work after acceptance starts a linked thread. Crossing the boundary between read-only inspection and implementation requires fresh Blueprint admission. Preserve the original result, cost and acceptance.
- [Question continuity](2026-11-04-1720-factory-question-command-continuity.md) still applies to explicit Factory questions. Native questions stay with the harness.
- [Message versions](2026-11-13-1730-conversation-message-versions.md) and [editing](2026-11-22-1700-chat-edit-and-regenerate.md) no longer justify replaying a Worker's history. Bot edits use the selected version. A follow-up in a work thread cannot undo files, commits or external actions. A failed send is visible and a person can resend it.

## Evidence

Orca reuses [Codex servers](https://github.com/stablyai/orca/blob/288575d1dcb8980f90c8e3c4da34c34b796099fc/src/main/codex/app-server/shared-servers/codex-shared-server-pool.ts#L222-L252) and [coalesces deltas](https://github.com/stablyai/orca/blob/288575d1dcb8980f90c8e3c4da34c34b796099fc/src/main/native-chat/agent-session-wire/publication/subscribers/agent-session-delta-coalescer.ts#L4-L7). The [Codex App Server](https://developers.openai.com/codex/app-server/) and [Claude streaming SDK](https://platform.claude.com/docs/en/agent-sdk/streaming-output) define native events. Factory membership, the scope of a Worker and idle resource limits are Mikka decisions.
