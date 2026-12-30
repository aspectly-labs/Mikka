import 'server-only'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { ActionFailureError } from '@/lib/action-error'
import { db, pool } from '@/lib/db'
import { threads } from '@/lib/db/schema'
import { factoryEventId } from '@/lib/factory/event-id'
import { projects, projectTasks } from '@/lib/db/projects'
import { lockResourceAccess } from '@/lib/resource-access/store'
import { withTaskWorkspace } from '@/lib/task-workspace'
import { factoryReplyTarget } from '@/lib/tenant-data/standalone-replies'
import { readOwnedThread } from '@/lib/thread-lifecycle-owner'
import { threadReplyTarget } from '@/lib/thread-submission'
import { queueThreadReply, readQueuedReplyReceipt, threadRequestIds } from '@/lib/thread-delivery-queue'
import { replyFactoryThread, startFactoryThread } from '@/lib/threads/foreman-intake'
import { threadTitle } from '@/lib/threads/foreman-home'
import { ScheduleError } from './contract'
import type { DispatchInput } from './store-types'

/** Reusing a private thread must retain the original Task and Project ACL
 * through admission, even if it was moved after the schedule was saved. */
function withSteering<T>(ownerId: string, workspaceId: string, taskId: string, send: () => Promise<T>) {
  return withTaskWorkspace(ownerId, workspaceId, async (_workspace, directory) => {
    const relation = async () => (await directory.select({ id: projectTasks.projectId, workspaceId: projectTasks.workspaceId })
      .from(projectTasks).where(eq(projectTasks.issueId, taskId)))[0]
    const before = await relation()
    if (before) {
      if (before.workspaceId !== workspaceId) throw new ScheduleError('scheduleStandingTaskUnavailable', 403)
      const [project] = await directory.select({ id: projects.id }).from(projects)
        .where(and(eq(projects.id, before.id), eq(projects.workspaceId, workspaceId), isNull(projects.archivedAt))).for('share')
      if (!project) throw new ScheduleError('scheduleStandingTaskUnavailable', 403)
    }
    return db.transaction(async app => {
      const policy = await lockResourceAccess(app, ownerId, { kind: 'task', id: taskId, workspaceId }, 'canSteer')
      const current = await relation()
      if (before?.id !== current?.id || current && current.workspaceId !== workspaceId ||
          (policy.parentKind === 'project' ? policy.parentId : null) !== (current?.id ?? null)) {
        throw new ScheduleError('scheduleStandingTaskUnavailable', 403)
      }
      return send()
    })
  })
}

/** No worker, account or execution authority comes from a schedule. Use
 * the same first message, follow-up and guarded queue as the composer. */
export async function submitAutomation(input: DispatchInput, botId: string) {
  const { ownerId, workspaceId, scheduleId, occurrenceId, task, environmentId } = input
  // Keep the public occurrence out of the interactive request namespace.
  const requestId = factoryEventId('schedule-foreman', occurrenceId)
  if (input.codeReview || input.source)
    throw new ScheduleError('scheduleDispatchUnavailable', 403)
  const owner = { ownerId, workspaceId }
  const request = { expectedOwnerId: ownerId, expectedWorkspaceId: workspaceId, requestId }
  const result = { requestedBy: ownerId, title: task.title ?? threadTitle(task.prompt) }
  const standing = input.single && (await pool.query<{ threadId: string }>(`
    SELECT result->>'threadId' AS "threadId" FROM schedule_occurrences
    WHERE schedule_id=$1 AND id<>$2 AND status='succeeded' AND result->>'requestedBy'=$3
      AND result ? 'threadId' AND NOT result ? 'continued' ORDER BY created_at,id LIMIT 1`, [scheduleId, occurrenceId, ownerId])).rows[0]
  const threadId = input.thread ?? (standing && standing.threadId)
  const unavailable = input.thread ? 'scheduleThreadUnavailable' : 'scheduleStandingTaskUnavailable'
  const accepted = async (threadId: string) => {
    const { rows: [turn] } = await pool.query<{outcome:string|null}>(`
      SELECT outcome FROM factory_thread_turns WHERE request_id=$1 AND owner_id=$2 AND workspace_id=$3 AND bot_id=$4 AND thread_id=$5`,
      [requestId,ownerId,workspaceId,botId,threadId])
    if (!turn || turn.outcome === 'failed' || turn.outcome === 'cancelled')
      throw new ScheduleError('scheduleDispatchUnavailable', 403)
    return { ...result, threadId, turnRequestId: requestId }
  }
  try {
    if (!threadId) {
      const started = await startFactoryThread(owner, { ...request, botId, environmentId, message: task.prompt })
      return accepted(started.threadId)
    }
    const { rows: [target] } = await db.execute<{ issue_id:string|null; attempt_id:string|null; outcome:string|null; replay:boolean; acceptedRunId:string|null }>(sql`
      SELECT t.issue_id, prior.attempt_id, prior.outcome, receipt.attempt_id IS NOT NULL AS replay,
        accepted.output#>>'{continuation,runId}' AS "acceptedRunId"
      FROM ${threads} t LEFT JOIN factory_thread_turns receipt ON receipt.thread_id=t.id
        AND receipt.owner_id=t.owner_id AND receipt.workspace_id=t.workspace_id AND receipt.request_id=${requestId}
      LEFT JOIN factory_attempts accepted ON accepted.id=receipt.attempt_id
      LEFT JOIN LATERAL (
        SELECT f.attempt_id, f.outcome FROM factory_thread_turns f
        WHERE f.thread_id=t.id AND f.owner_id=t.owner_id AND f.workspace_id=t.workspace_id AND f.bot_id=t.bot_id
          AND f.created_at<COALESCE(receipt.created_at,'infinity')
        ORDER BY f.created_at DESC, f.attempt_id DESC LIMIT 1
      ) prior ON true
      WHERE t.id=${threadId} AND t.owner_id=${ownerId} AND t.workspace_id=${workspaceId} AND t.bot_id=${botId}
        AND t.environment_id=COALESCE(${environmentId ?? null}::uuid,t.environment_id)
        AND t.kind='work' AND t.archived_at IS NULL`)
    if (!target) throw new ScheduleError(unavailable, 403)
    const send = async () => {
      const chain = await readOwnedThread(pool, { ...owner, threadId })
      if (chain && !target.replay) {
        const anchor = await threadReplyTarget(pool, ownerId, chain, requestId)
        const saved = await readQueuedReplyReceipt(pool, ownerId, chain, task.prompt, requestId, anchor)
        if (saved) return saved
        const latest = chain.attempts.at(-1)
        const bound = await factoryReplyTarget(pool, ownerId, threadId, anchor)
        if (!bound || bound.question || bound.outcome === 'question' || chain.codexPlanEnabled || latest?.nativeGoal || latest?.stopRequestedAt)
          throw new ScheduleError('threadDeliveryUnavailable', 403)
        if (UNFINISHED_RUN_STATUSES.some(status => status === latest?.status)) {
          const queued = await queueThreadReply(pool, ownerId, chain, task.prompt, requestId, anchor)
          if (!queued) throw new ScheduleError('threadDeliveryUnavailable', 403)
          return queued
        }
        if (latest?.status !== 'succeeded') throw new ScheduleError('threadDeliveryUnavailable', 403)
      }
      // Only a person may answer a clarification or reopen a stopped turn.
      if (!target.replay && target.outcome !== 'answer' && !(chain && (target.outcome === 'execution' || !target.attempt_id)))
        throw new ScheduleError('threadDeliveryUnavailable', 403)
      const expectedLatestRunId = target.replay ? target.acceptedRunId ?? undefined : chain?.latestRunId
      return replyFactoryThread(owner, { ...request, threadId, expectedTurnId: target.attempt_id, expectedLatestRunId, text: task.prompt })
    }
    const receipt = target.issue_id ? await withSteering(ownerId, workspaceId, target.issue_id, send) : await send()
    const admitted = 'threadId' in receipt ? await accepted(threadId) : {
      ...result, threadId, turnRequestId: threadRequestIds(ownerId, requestId).queueId,
    }
    return { ...admitted, continued: true as const }
  } catch (error) {
    if (!(error instanceof ActionFailureError)) throw error
    if (['workspaceAccessDenied', 'issueNotFound', 'runNotFound'].includes(error.code))
      throw new ScheduleError(unavailable, 403, { cause: error })
    throw new ScheduleError(error.code, 403, { cause: error })
  }
}
