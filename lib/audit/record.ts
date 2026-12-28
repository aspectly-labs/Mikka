// Settings › 审计日志 writer. Usage:
//   await recordAudit(tx, { workspaceId, actor: { type: 'user', id, name }, action: 'token.created', target: { type: 'token', id, label: name }, ...auditRequestContext(headers) })
// Rules:
// - Writes that live in the MIKKA database (secret, token)
//   MUST call recordAudit(tx, …) inside the business transaction, so the audit
//   row commits or rolls back with the change.
// - Cross-database workspace changes MUST enqueueWorkspaceAudit in their workspace
//   transaction; delivery.ts relays that committed intent to this same main sink.
// - Retention defaults to retain; only an explicit admin policy enables expiry (./retention.ts).
import 'server-only'

export { recordAudit } from './write'
export { auditFailureSummary } from './failure'

export * from './events'
