import type { PoolClient } from 'pg'
import { factoryEventId } from '../factory/event-id'
import { lockFactoryHostDispatch } from '../factory/task-dispatch'
import { activeDefaultBot } from '../computer/auto-runtime'
import { readableEnvironment, requireProjectResourceLease } from '../project-resources/store'
import { ScheduleError, type Definition } from './contract'

export type ScheduleSource = { ownerId: string; workspaceId: string; scheduleId: string; occurrenceId: string; leaseToken: string }

/** Resolve a scheduler-owned source, not a fabricated human event. Held in the
 * Factory writer's transaction so pause, takeover or lease replacement cannot
 * race admission. Membership and live Environment come from its Workspace lease. */
export async function lockScheduledWorkSource(tx: PoolClient, source: ScheduleSource) {
  const { ownerId, workspaceId, scheduleId, occurrenceId, leaseToken } = source
  requireProjectResourceLease(ownerId, workspaceId)
  // Match the scheduler's lock order. A completed one-shot still has one valid due occurrence.
  const schedule = (await tx.query<{ version: number }>(`SELECT version FROM user_schedules WHERE id=$1 AND workspace_id=$2
    AND coalesce(run_as_user_id,owner_id)=$3 AND status IN ('active','completed') AND status_before_delete IS NULL FOR SHARE`,
    [scheduleId, workspaceId, ownerId])).rows[0]
  if (!schedule) throw new ScheduleError('scheduleReadAuthorityLost',403)
  const occurrence = (await tx.query<{ definition: Definition }>(`SELECT definition FROM schedule_occurrences WHERE id=$1 AND schedule_id=$2
    AND version=$3 AND status='running' AND execution_decision='execute' AND lease_token=$4 AND lease_until>clock_timestamp() FOR UPDATE`,
    [occurrenceId, scheduleId, schedule.version, leaseToken])).rows[0]
  const def = occurrence?.definition
  if (!def || def.task.kind !== 'dispatch_task') throw new ScheduleError('scheduleReadAuthorityLost',403)
  const botId = def.task.botId ?? await activeDefaultBot(tx, { userId: ownerId, workspaceId })
  const bot = botId && (await tx.query<{ id: string; environmentId: string | null }>(`SELECT id,"environmentId" FROM bots WHERE id=$1
    AND "ownerId"=$2 AND "workspaceId"=$3 AND "archivedAt" IS NULL FOR SHARE`, [botId, ownerId, workspaceId])).rows[0]
  if (!bot) throw new ScheduleError('scheduleBotUnavailable',403)
  if (!bot.environmentId || (def.environmentId && bot.environmentId !== def.environmentId)) throw new ScheduleError('scheduleEnvironmentUnavailable',403)
  if (!await readableEnvironment(ownerId, workspaceId, bot.environmentId, {shared:true})) throw new ScheduleError('scheduleEnvironmentUnavailable',403)
  return { userId: ownerId, workspaceId, sourceEventId: occurrenceId, scheduleId, botId: bot.id, environmentId: bot.environmentId, definition: def }
}

type LockedSource = Awaited<ReturnType<typeof lockScheduledWorkSource>>
/** Resolve or open a real Thread. Never substitute an Issue or an execution ID.
 * Stable occurrence and standing identities allow replay even before a report exists. */
export async function scheduledWorkThread(tx: PoolClient, source: LockedSource) {
  const { definition, userId, workspaceId, scheduleId, sourceEventId, botId, environmentId } = source
  const target = definition.eachRun === 'existing_thread'
  const id = target ? definition.singleThreadId : definition.eachRun === 'same_task'
    ? factoryEventId('standing-schedule-thread', JSON.stringify([scheduleId, userId])) : sourceEventId
  if (!id) throw new ScheduleError('scheduleThreadUnavailable',403)
  const inserted = !target && (await tx.query(`INSERT INTO threads (id,workspace_id,owner_id,kind,bot_id,environment_id,title)
    VALUES ($1,$2,$3,'work',$4,$5,$6) ON CONFLICT (id) DO NOTHING`,[id,workspaceId,userId,botId,environmentId,definition.task.kind==='dispatch_task' ? definition.task.title??definition.title : definition.title])).rowCount
  const scope=[id,workspaceId,userId,botId,environmentId]
  const select=`SELECT id,issue_id AS "issueId" FROM threads WHERE id=$1 AND workspace_id=$2
    AND owner_id=$3 AND bot_id=$4 AND environment_id=$5 AND kind='work' AND archived_at IS NULL`
  const initial=inserted ? {id,issueId:null} : (await tx.query<{id:string;issueId:string|null}>(select,scope)).rows[0]
  if (!initial) throw new ScheduleError('scheduleThreadUnavailable',403)
  if (initial.issueId) {
    // A move takes the Task fences before locking the Thread. A Factory writer
    // also takes its host fence before the native admission's dispatch fence.
    const issue=initial.issueId
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[JSON.stringify(['task-thread',userId,issue])])
    await lockFactoryHostDispatch(tx,userId,issue)
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[JSON.stringify(['dispatch-issue',userId,issue])])
  }
  const thread=inserted ? initial : (await tx.query<{id:string;issueId:string|null}>(select+
    ' AND issue_id IS NOT DISTINCT FROM $6::uuid FOR UPDATE',[...scope,initial.issueId])).rows[0]
  if (!thread) throw new ScheduleError('scheduleThreadUnavailable',403)
  // The legacy Task additionally has its own steer policy, including ancestors.
  if (thread.issueId) {
    const [{ withDatabaseClient, db }, { lockResourceAccess }] = await Promise.all([import('../db'),import('../resource-access/store')])
    const {withTaskWorkspace} = await import('../task-workspace')
    const {sql}=await import('drizzle-orm')
    try {
      await withTaskWorkspace(userId,workspaceId,async (_workspace,directory)=>{
        const {rows:[project]}=await directory.execute<{id:string}>(sql`SELECT p.id FROM workspace_project_tasks pt
          JOIN workspace_projects p ON p.id=pt."projectId" AND p."workspaceId"=pt."workspaceId"
          WHERE pt."issueId"=${thread.issueId} AND pt."workspaceId"=${workspaceId} AND p."archivedAt" IS NULL FOR SHARE OF p,pt`)
        const policy=await withDatabaseClient(tx, () => lockResourceAccess(db,userId,{kind:'task',id:thread.issueId!,workspaceId},'canSteer'))
        if((policy.parentKind==='project'?policy.parentId:null)!==(project?.id??null))throw new ScheduleError('scheduleStandingTaskUnavailable',403)
      })
    } catch(error) {
      if(error instanceof Error && error.message==='issueNotFound')throw new ScheduleError('scheduleStandingTaskUnavailable',403,{cause:error})
      throw error
    }
  }
  return thread
}
