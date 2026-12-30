import { sql } from 'drizzle-orm'
import { agentRuns, bots, factoryAttempts, factoryTasks, issues, threads } from '../db/schema'
import { currentForemanAttempt, foremanSnapshot } from '../factory/foreman'
import { taskDeletedAt } from '../task-deletion'
import { pgStatement } from '../tenant-data/pg-statement'
import { threadExecutionScope } from '../tenant-data/work-thread-state'
import { isThreadRootSql } from './history-sql'

// The private Foreman task is always issue-less, even after a Worker has
// delivered on a linked issue. Read the actual thread and its frozen predecessor.
// Callers bind the owner and authorized workspace and choose whether to show hidden rows.
export const [currentWorkForeman] = pgStatement(sql`SELECT t.id,t.title,t.bot_id,t.pinned_at,t.restored_at,
     t.owner_id,t.workspace_id,t.issue_id,f.attempt_id,f.outcome,
     CASE WHEN f.outcome='question' THEN f.response END AS response,
     fm_t.id AS task_id,fm_t.revision,fm_t.stage,fm_t.status,
     previous.id AS previous_run_id,previous.id IS NULL AS unassigned,
     CASE WHEN previous.id IS NULL THEN t.hidden_at ELSE previous.hidden_at END AS hidden_at,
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
     AND f.outcome IS NOT DISTINCT FROM fm_a.output->>'foremanOutcome'
   JOIN ${factoryAttempts} entry ON entry.id=f.attempt_id AND entry."taskId"=fm_t.id
   LEFT JOIN LATERAL (
     SELECT r.id,r."botId",r."issueId",r."finishedAt",
       max(r."conversationArchivedAt") OVER () AS hidden_at,
       bool_and(r."deletedAt" IS NULL AND r."threadReplacedBy" IS NULL) OVER () AS visible
     FROM ${agentRuns} r WHERE ${threadExecutionScope}
     ORDER BY ${sql.raw(isThreadRootSql('r'))},r."createdAt" DESC,r.id DESC LIMIT 1
   ) previous ON true
   WHERE t.kind='work' AND t.archived_at IS NULL
     AND ((previous.id IS NULL AND t.issue_id IS NULL AND entry.output->'continuation' IS NULL)
       OR (previous.id::text=entry.output#>>'{continuation,runId}' AND previous."botId"=t.bot_id
         AND previous."issueId" IS NOT DISTINCT FROM t.issue_id AND previous."finishedAt" IS NOT NULL AND previous.visible))
     AND (t.issue_id IS NULL OR EXISTS (
       SELECT 1 FROM ${issues} i WHERE i.id=t.issue_id AND i."workspaceId"=t.workspace_id
         AND i."ownershipState"='bound' AND ${taskDeletedAt(sql`i.content`)} IS NULL
         AND mikka_resource_acl_allowed('account',t.owner_id,t.workspace_id,'task',i.id,'canReadContent')))`.inlineParams())

// Task readers use issueFactorySubject to locate the actual Worker thread
// when the issue task has no explicit threadId. A sibling cannot claim its question.
export const workForemanForTask = `LEFT JOIN (${currentWorkForeman}) fm
  ON fm.id=coalesce(t."threadId",subject.thread_id) AND fm.owner_id=t."userId"
    AND fm.workspace_id=t."workspaceId" AND fm.bot_id=t."botId"`

// These are bind slots from the parent directory query, shared by its other CTEs.
export function foremanDirectorySql(owner: string, workspace: string) {
  return `${currentWorkForeman} AND t.owner_id=${owner} AND t.workspace_id=${workspace}`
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
