import type { AuditActor } from '../audit/events'

/** Application audit composition for a credential caller. The wire contracts stay in @mikka/protocol. */
export type Actor = { userId: string; workspaceId: string; auditActor?: AuditActor }
export type BrowserCaller = Actor & { botId: string; subagentId?: string; runId?: string }
