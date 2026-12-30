import { sql } from 'drizzle-orm'
import { bots, factoryTasks, threads } from '../db/schema'
import { currentForemanAttempt, foremanSnapshot } from '../factory/foreman'
import { pgStatement } from '../tenant-data/pg-statement'
import { threadBeforeExecution } from '../tenant-data/work-thread-state'

// Runs are the directory's work stream. Their stable address is the thread,
// even when the Foreman can answer before a worker execution exists.
const [directory] = pgStatement(sql`SELECT t.id,t.title,t.bot_id,t.pinned_at,t.hidden_at,t.restored_at,
     ${threadBeforeExecution} AS unassigned,
     coalesce(f.finished_at,f.created_at) AS touched,
     CASE WHEN f.outcome IS NULL THEN 'working' WHEN f.outcome='failed' THEN 'failed'
          WHEN f.outcome='question' THEN 'waiting' ELSE 'idle' END AS state,
     jsonb_build_object('foreman',${foremanSnapshot}) AS meta
   FROM ${threads} t JOIN ${bots} b ON b.id=t.bot_id AND b."ownerId"=t.owner_id AND b."workspaceId"=t.workspace_id
     AND b."environmentId"=t.environment_id AND b."archivedAt" IS NULL
   JOIN ${factoryTasks} fm_t ON fm_t."threadId"=t.id AND fm_t."workspaceId"=t.workspace_id AND fm_t."userId"=t.owner_id
     AND fm_t."botId"=t.bot_id AND fm_t."issueId" IS NULL AND fm_t.reason='foreman'
   ${currentForemanAttempt}
   JOIN factory_thread_turns f ON f.thread_id=t.id AND f.bot_id=t.bot_id AND f.owner_id=t.owner_id
     AND f.workspace_id=t.workspace_id AND f.environment_id=t.environment_id
     AND f.attempt_id::text=fm_a.output->>'foremanEventId' AND f.outcome IS DISTINCT FROM 'execution'
   WHERE t.kind='work' AND t.archived_at IS NULL AND t.issue_id IS NULL`.inlineParams())

// These are bind slots from the parent directory query, shared by its other CTEs.
export function foremanDirectorySql(owner: string, workspace: string) {
  return `${directory} AND t.owner_id=${owner} AND t.workspace_id=${workspace}`
}

export const unassignedForemanRoots = `SELECT 'run'::text, '[]'::jsonb, fm.id,false,fm.title,NULL::text,
    NULL::uuid,NULL::text,NULL::text,NULL::text,NULL::uuid,false,fm.pinned_at IS NOT NULL,
    fm.hidden_at,fm.restored_at,fm.touched,NULL::text,NULL::jsonb,''::text,fm.id,fm.bot_id,
    settings.days,settings."keepPins",fm.meta,fm.state
  FROM foreman fm CROSS JOIN thread_settings settings
  WHERE fm.unassigned`

export async function readForemanTitles(database: import('./read').ThreadQueryable,
  reader: import('../conversation-workspace').ConversationReader, workspaceId: string, ids: string[]) {
  const { taskReaderScope } = await import('../task-workspace')
  const { withConversationWorkspace } = await import('../conversation-workspace')
  const { userId } = taskReaderScope(reader)
  return await withConversationWorkspace(reader, workspaceId, async () => {
    const rows = await database.query(`SELECT fm.id AS "threadId",fm.title FROM (${foremanDirectorySql('$1','$2')}) fm
      WHERE fm.id=ANY($3::uuid[]) AND fm.title IS NOT NULL AND fm.unassigned`,
    [userId,workspaceId,ids])
    return rows.rows as {threadId: string; title: string}[]
  }) ?? []
}
