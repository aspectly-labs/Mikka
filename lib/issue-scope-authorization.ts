import { sql } from 'drizzle-orm'
import { resourceAccessPredicate } from './resource-access/predicate'
import { ActionFailureError } from './action-error'
import type { IssueReader } from './issue-visibility'
import type { TaskWorkspace } from './task-workspace'
import type { ResourceAction } from './resource-access/contract'

/** Ordinary reads reserve WS capacity before APP, but take no membership
 * lock: revocation committed while the APP lock waits must still be visible.
 * Composed writers keep their existing WS lease and ambient APP transaction. */
export async function withIssueReadTransaction<T>(work: (tx: Parameters<Parameters<typeof import('./db').db.transaction>[0]>[0]) => Promise<T>): Promise<T> {
  const { withWorkspaceConnection } = await import('./workspace-db')
  const { db, pool, withDatabaseClient, withDatabaseTransaction } = await import('./db')
  const { inDatabaseTransaction } = await import('./db/request-scope')
  return withWorkspaceConnection(async () => {
    if (inDatabaseTransaction()) return db.transaction(tx => withDatabaseTransaction(tx, () => work(tx)))
    const client = await pool.connect()
    try {
      return await withDatabaseClient(client, () => db.transaction(tx => withDatabaseTransaction(tx, () => work(tx))))
    } finally { client.release() }
  })
}

/** Recheck the exact authorized tenant and publication generation after locking.
 * Pair reads with requireCurrentIssueWorkspace and writes with an outer
 * withIssueWorkspace lease. This structural check alone is not a fresh ACL. */
export function requireLockedIssueScope<T extends { workspaceId: string | null; scopeVersion: number }>(row: T | undefined, _userId: string, observedScopeVersion: number, observedWorkspaceId: string | null): asserts row is T {
  if (!row || !observedWorkspaceId || row.workspaceId !== observedWorkspaceId || row.scopeVersion !== observedScopeVersion) throw new ActionFailureError('issueNotFound')
}

/** An APP row lock may have waited while membership was revoked. Read the WS
 * authority again without locking: taking a member lock here reverses the
 * WS -> APP write order. Carry the authenticated principal for Org/PAT gates. */
export async function requireCurrentIssueWorkspace(reader: IssueReader, workspaceId: string | null, issueId: string, projection?: 'detail') {
  const { activeTaskWorkspaces, taskReaderScope } = await import('./task-workspace')
  const { db } = await import('./db')
  const { captureDatabaseQuery } = await import('./db/commit-effects')
  if (!workspaceId || !(await activeTaskWorkspaces(reader, workspaceId, captureDatabaseQuery(db))).some(workspace => workspace.id === workspaceId)) throw new ActionFailureError('issueNotFound')
  // A SELECT FOR SHARE can use an ACL snapshot from before the lock wait.
  // Read both capabilities together here so a downgrade reaches the editor.
  const { userId } = taskReaderScope(reader)
  const { rows: [access] } = await db.execute<{ allowed: boolean; canSteer?: boolean }>(sql`
    SELECT ${resourceAccessPredicate(userId, workspaceId, 'task', issueId, 'canReadContent')} AS allowed
    ${projection === 'detail' ? sql`, ${resourceAccessPredicate(userId, workspaceId, 'task', issueId, 'canSteer')} AS "canSteer"` : sql``}`)
  if (access?.allowed !== true) throw new ActionFailureError('issueNotFound')
  return access
}

/** Hold membership before entering the APP transaction and through its commit.
 * An existing task's authorization failure has the same unavailable response
 * as its entry ACL, including for the creator. New-task admission stays separate. */
export async function withIssueWorkspace<T>(reader: IssueReader, workspaceId: string | null,
  access: { issueId: string; action: ResourceAction; relatedIssueIds?: readonly string[] },
  work: (workspace: TaskWorkspace, tx: Parameters<Parameters<typeof import('./db').db.transaction>[0]>[0]) => Promise<T>): Promise<T> {
  if (!workspaceId) throw new ActionFailureError('issueNotFound')
  const { withTaskWorkspace, taskReaderScope } = await import('./task-workspace')
  const { db, withDatabaseTransaction } = await import('./db')
  const { lockResourcesAccess } = await import('./resource-access/store')
  try { return await withTaskWorkspace(reader, workspaceId, workspace => db.transaction(tx => withDatabaseTransaction(tx, async () => {
    await lockResourcesAccess(tx, taskReaderScope(reader).userId,
      [...new Set([access.issueId, ...access.relatedIssueIds ?? []])].map(id => ({ reference: { kind: 'task' as const, id, workspaceId }, action: access.action })), false, false)
    return work(workspace, tx)
  }))) }
  catch (error) {
    if (error instanceof ActionFailureError && error.code === 'workspaceAccessDenied') throw new ActionFailureError('issueNotFound', undefined, undefined, { cause: error })
    throw error
  }
}
