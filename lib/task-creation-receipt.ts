import 'server-only'
import { sql } from 'drizzle-orm'
import type { db } from './db'
import { ActionFailureError } from './action-error'
import { issueForUser } from './issue-access'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** A retry recovers the original task. Deletion keeps a tombstone so a
 * delayed retry cannot recreate the task. */
export async function withTaskCreationReceipt(tx: Transaction, userId: string, workspaceId: string,
  requestId: string, payload: unknown, create: () => Promise<{ taskId: string; identifier: string }>) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['task-create', userId, requestId])}, 0))`)
  const hashed = await tx.execute<{ fingerprint: string }>(
    sql`select encode(sha256(convert_to(${JSON.stringify(payload)}::jsonb::text, 'UTF8')), 'hex') as fingerprint`)
  const fingerprint = hashed.rows[0]!.fingerprint
  const previous = await tx.execute<{ workspaceId: string; fingerprint: string; taskId: string; identifier: string }>(
    sql`select "workspaceId", fingerprint, "taskId", identifier from task_creation_receipts
      where "userId"=${userId} and "requestId"=${requestId}`)
  const receipt = previous.rows[0]
  if (receipt) {
    if (receipt.workspaceId !== workspaceId || receipt.fingerprint !== fingerprint) throw new ActionFailureError('submissionConflict')
    const issue = await issueForUser(userId, receipt.taskId, false, tx, { withoutBody: true })
    if (!issue || issue.workspaceId !== workspaceId) throw new ActionFailureError('issueNotFound')
    return { taskId: receipt.taskId, identifier: receipt.identifier }
  }
  const created = await create()
  await tx.execute(sql`insert into task_creation_receipts ("userId", "requestId", "workspaceId", fingerprint, "taskId", identifier)
    values (${userId}, ${requestId}, ${workspaceId}, ${fingerprint}, ${created.taskId}, ${created.identifier})`)
  return created
}
