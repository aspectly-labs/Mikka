import type { Pool } from 'pg'

// Shared eligibility for the schedule read and the row-locking pruner.
export const TASK_WORKSPACE_ARCHIVE_DUE_SQL = `o."deletedAt" IS NULL AND (o."expiresAt" <= now() OR o."headRunId" IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM threads t WHERE t.id=o."headThreadId" AND t.owner_id IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM task_workspace_archives a WHERE a."scopeHash"=o."scopeHash" AND a."archiveId"=o.id)`

export async function taskWorkspaceArchivesDue(pool: Pick<Pool, 'query'>): Promise<boolean> {
  const { rows } = await pool.query<{ due: boolean }>(`SELECT EXISTS (
    SELECT 1 FROM task_workspace_archive_objects o WHERE ${TASK_WORKSPACE_ARCHIVE_DUE_SQL}
  ) AS due`)
  return rows[0]?.due === true
}
