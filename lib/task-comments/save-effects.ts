import { sql } from 'drizzle-orm'
import { armDueTimerAfterCommit } from '@/lib/due-timer'

type Executor = { execute: (query: ReturnType<typeof sql>) => Promise<{ rows: unknown[]; rowCount?: number | null }> }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Marks which of the task's inline files a saved description and its live
 * comments still name (referencedTaskFileIds). A file no longer named keeps its
 * bytes for TASK_INLINE_FILE_RETAIN_DAYS. Then cleanupTaskInlineFiles removes
 * the file and queues its stored object for retirement.
 * `onlyAdd`: a writer that sees only part of what references files (the
 * description alone) marks files referenced and never unreferences one.
 */
export async function syncTaskInlineFileReferences(tx: Executor, taskId: string, referenced: readonly string[], options: { onlyAdd?: boolean } = {}) {
  const list = [...new Set(referenced.filter(id => UUID.test(id)).map(id => id.toLowerCase()))]
  if (options.onlyAdd && !list.length) return 0
  const ids = sql.param(list)
  const scope = options.onlyAdd ? sql`AND id = ANY(${ids}::uuid[])` : sql``
  const { rows } = await tx.execute(sql`UPDATE task_attachments SET
      "unreferencedAt" = CASE WHEN id = ANY(${ids}::uuid[]) THEN NULL ELSE coalesce("unreferencedAt", now()) END,
      "referencedAt" = CASE WHEN id = ANY(${ids}::uuid[]) THEN coalesce("referencedAt", now()) ELSE "referencedAt" END
    WHERE "taskId"=${taskId} AND placement='inline' ${scope}
      AND CASE WHEN id = ANY(${ids}::uuid[]) THEN "unreferencedAt" IS NOT NULL OR "referencedAt" IS NULL ELSE "unreferencedAt" IS NULL END
    RETURNING id = ANY(${ids}::uuid[]) AS referenced`)
  // A file that lost its last reference is now due for cleanup.
  if ((rows as { referenced: boolean }[]).some(row => !row.referenced)) armDueTimerAfterCommit(tx, 'account-deletions')
  return rows.length
}
