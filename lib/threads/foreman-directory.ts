import { sql } from 'drizzle-orm'
import { agentRuns, bots, factoryAttempts, factoryTasks, issues, threads } from '../db/schema'
import { currentForemanAttempt, foremanSnapshot } from '../factory/foreman'
import { taskDeletedAt } from '../task-deletion'
import { pgStatement } from '../tenant-data/pg-statement'
import { threadExecutionScope } from '../tenant-data/work-thread-state'
import { isThreadRootSql } from './history-sql'

const threadSource = sql`FROM ${threads} t JOIN ${bots} b ON b.id=t.bot_id AND b."ownerId"=t.owner_id AND b."workspaceId"=t.workspace_id
     AND b."environmentId"=t.environment_id AND b."archivedAt" IS NULL
   JOIN ${factoryTasks} fm_t ON fm_t."threadId"=t.id AND fm_t."workspaceId"=t.workspace_id AND fm_t."userId"=t.owner_id
     AND fm_t."botId"=t.bot_id AND fm_t."issueId" IS NULL`
const readable = sql`t.kind='work' AND t.archived_at IS NULL
     AND (t.issue_id IS NULL OR EXISTS (
       SELECT 1 FROM ${issues} i WHERE i.id=t.issue_id AND i."workspaceId"=t.workspace_id
         AND i."ownershipState"='bound' AND ${taskDeletedAt(sql`i.content`)} IS NULL
         AND mikka_resource_acl_allowed('account',t.owner_id,t.workspace_id,'task',i.id,'canReadContent')))`
const workers = sql`LEFT JOIN LATERAL (
     SELECT r.id,r."botId",r."issueId",r."finishedAt",
       max(r."conversationArchivedAt") OVER () AS hidden_at,
       bool_and(r."deletedAt" IS NULL AND r."threadReplacedBy" IS NULL) OVER () AS visible
     FROM ${agentRuns} r WHERE ${threadExecutionScope}
     ORDER BY ${sql.raw(isThreadRootSql('r'))},r."createdAt" DESC,r.id DESC LIMIT 1
   ) previous ON true`

// The private Foreman task is always issue-less, even after a Worker has
// delivered on a linked issue. Read the actual thread and its frozen predecessor.
// Like readFactoryHistory, keep a private answer as recent activity without
// replacing the linked task’s review, approval or delivery with its own status.
// Callers bind the owner and authorized workspace and choose whether to show hidden rows.
export const [currentWorkForeman] = pgStatement(sql`SELECT t.id,t.title,t.bot_id,t.pinned_at,t.restored_at,
     t.owner_id,t.workspace_id,t.issue_id,f.attempt_id,f.outcome,
     (t.issue_id IS NULL OR f.outcome IS DISTINCT FROM 'answer') AS owns_status,
     CASE WHEN f.outcome='question' THEN f.response END AS response,
     fm_t.id AS task_id,fm_t.revision,fm_t.stage,fm_t.status,
     previous.id AS previous_run_id,previous.id IS NULL AS unassigned,
     CASE WHEN previous.id IS NULL THEN t.hidden_at ELSE previous.hidden_at END AS hidden_at,
     coalesce(f.finished_at,f.created_at) AS touched,
     CASE WHEN f.outcome IS NULL THEN 'working' WHEN f.outcome='failed' THEN 'failed'
          WHEN f.outcome='question' THEN 'waiting' ELSE 'idle' END AS state,
     jsonb_build_object('foreman',${foremanSnapshot}) AS meta
   ${threadSource} AND fm_t.reason='foreman'
   ${currentForemanAttempt}
   JOIN factory_thread_turns f ON f.thread_id=t.id AND f.bot_id=t.bot_id AND f.owner_id=t.owner_id
     AND f.workspace_id=t.workspace_id AND f.environment_id=t.environment_id
     AND f.attempt_id::text=fm_a.output->>'foremanEventId' AND f.outcome IS DISTINCT FROM 'execution'
     AND f.outcome IS NOT DISTINCT FROM fm_a.output->>'foremanOutcome'
   JOIN ${factoryAttempts} entry ON entry.id=f.attempt_id AND entry."taskId"=fm_t.id
   ${workers}
   WHERE ${readable}
     AND ((previous.id IS NULL AND t.issue_id IS NULL AND entry.output->'continuation' IS NULL)
       OR (previous.id::text=entry.output#>>'{continuation,runId}' AND previous."botId"=t.bot_id
         AND previous."issueId" IS NOT DISTINCT FROM t.issue_id AND previous."finishedAt" IS NOT NULL AND previous.visible))`.inlineParams())

// The private task can later carry a Worker. Preserve the explicit answer
// under the same thread access rules, independent of today's active attempt.
export const [answeredWorkForeman] = pgStatement(sql`SELECT
     t.id,t.title,t.owner_id,t.workspace_id,t.bot_id,q.attempt_id,q.response,
     a.attempt_id AS reply_id,a.created_at
   ${threadSource} AND fm_t.status<>'revoked'
   JOIN factory_thread_turns q ON q.thread_id=t.id AND q.bot_id=t.bot_id AND q.owner_id=t.owner_id
     AND q.workspace_id=t.workspace_id AND q.environment_id=t.environment_id AND q.outcome='question'
   JOIN ${factoryAttempts} entry ON entry.id=q.attempt_id AND entry."taskId"=fm_t.id
     AND entry.output->>'foremanEventId'=q.attempt_id::text AND entry.output->>'foremanOutcome'='question'
   JOIN ${factoryAttempts} reply ON reply."taskId"=fm_t.id AND reply.position=entry.position+1
     AND reply.output->>'replyToQuestionId'=q.attempt_id::text AND reply.output->>'foremanEventId'=reply.id::text
   JOIN factory_thread_turns a ON a.attempt_id=reply.id AND a.thread_id=q.thread_id AND a.bot_id=q.bot_id
     AND a.owner_id=q.owner_id AND a.workspace_id=q.workspace_id AND a.environment_id=q.environment_id
   ${workers}
   WHERE ${readable} AND ((previous.id IS NULL AND t.issue_id IS NULL AND t.hidden_at IS NULL)
     OR (previous.visible AND previous.hidden_at IS NULL AND previous."botId"=t.bot_id
       AND previous."issueId" IS NOT DISTINCT FROM t.issue_id))`.inlineParams())

// Task readers use issueFactorySubject to locate the actual Worker thread
// when the issue task has no explicit threadId. A sibling cannot claim its question.
export const workForemanForTask = `LEFT JOIN (${currentWorkForeman}) fm
  ON fm.id=coalesce(t."threadId",subject.thread_id) AND fm.owner_id=t."userId"
    AND fm.workspace_id=t."workspaceId" AND fm.bot_id=t."botId" AND fm.owns_status`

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
