import type { AuditActor } from '../audit/events'
import type { CredentialCaller } from '@mikka/credential-security/access'

/** Application audit composition for a credential caller. The wire contracts stay in @mikka/protocol. */
export type Actor = { userId: string; workspaceId: string; auditActor?: AuditActor }
export type BrowserCaller = CredentialCaller & { auditActor?: AuditActor }
