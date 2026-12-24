import 'server-only'
import { DrizzleQueryError, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { recordCoordinatorEvent } from '../coordinator-event-store'
import { runFinishedEvent } from '../coordinator-events'
import { wakeCoordinatorAfterCommit } from '../coordinator/wake-after-commit'
import { afterRunEnded } from '../run-completion-effects'
import { serverRunFailure } from '../run-failure-details'
import { DatabaseError, type Pool } from 'pg'
import { withDatabaseClient } from '../db'
import { factoryAutomaticRuntime } from './automatic-dispatch'
import { admittedTaskCompute, allocatedTaskProvider } from '../cloud-computer/task-compute-provider'
import { assertRunProjectResources, isProjectExecutionRefusal, withRunProjectResources } from '../project-resources/run-lease'
import { lockApprovedQueueAuthority, lockFactoryCloudDestination, lockFactoryCloudRunPair, readApprovedEmptyThreadQueue } from '../tenant-data/thread-bindings'
import { THREAD_RESTORE_DAYS } from '../thread-lifecycle-owner'
import { approvedEmptyCloudQueueSql, currentApprovedCloudQueueSql, hiddenApprovedEmptyCloudQueueSql } from './approved-empty-cloud-queue'
import { ApprovedQueueStartRefused, assertApprovedQueueMayStart } from './approved-cloud-queue-start'

type Actor = { userId: string; workspaceId: string }
type RestoredQueueWindow = { before: number; retryAt?: number }

async function approvedQueueDelay(pool: Pool, actor: Actor, runId: string) {
  const queue = await readApprovedEmptyThreadQueue(pool, { ownerId: actor.userId, workspaceId: actor.workspaceId }, runId)
  if (!queue) return false
  // A restore can win immediately after a blocked reservation. The caller
  // must arm/reuse its hook and re-read without sleeping in that case.
  return { restoreUntil: queue.deletedAt ? queue.deletedAt.getTime() + THREAD_RESTORE_DAYS * 86_400_000 : null }
}

/** Host-only durable work: never called inside the completed worker's request. */
export async function handoffFactoryCloudStage(pool: Pool, actor: Actor, previousRunId: string | null, runId: string, providerContinuation = false, window?: RestoredQueueWindow) {
  const { rows: [handoff] } = await pool.query(`SELECT r.status,to_jsonb(r) AS run,to_jsonb(previous) AS previous,to_jsonb(i) AS issue,
    CASE WHEN r.status='queued' AND NOT $5::boolean AND (${approvedEmptyCloudQueueSql('r', 'original')})
      THEN CASE WHEN ${currentApprovedCloudQueueSql('r')} THEN 'current' ELSE 'revoked' END END AS "approvedQueue"
    FROM agent_runs r
    JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"
    JOIN issues i ON i.id=r."issueId"
    LEFT JOIN agent_runs previous ON previous.id=$4
    WHERE r.id=$1 AND r."userId"=$2 AND b."workspaceId"=$3 AND r."workspaceId"=b."workspaceId"
      AND (EXISTS (SELECT 1 FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId" AND a."taskId"=t.id
        WHERE a."runId"=r.id AND t."userId"=r."userId" AND t."issueId"=r."issueId" AND t.status='running')
        OR ($5::boolean AND NOT EXISTS (SELECT 1 FROM factory_attempts a WHERE a."runId" IN (r.id,$4::uuid))))
      AND r."stopRequestedAt" IS NULL
      AND (r.status='queued' OR (r.status IN ('preparing','running','waiting_input') AND r."leaseExpiresAt">now()
        AND EXISTS(SELECT 1 FROM thread_machines m WHERE m."runId"=r.id AND m."ownerId"=r."userId"
          AND m."workspaceId"=b."workspaceId" AND m."botId"=b."botId" AND m."issueId"=r."issueId"
          AND m."deviceId"=r."deviceId" AND m."repoId"=r."deviceRepoId" AND m.state='running' AND m."sandboxId" IS NOT NULL)))
      AND ($4::uuid IS NULL OR (previous."userId"=r."userId" AND previous."issueId"=r."issueId"
        AND previous.status IN ('succeeded','failed','stopped','cancelled')))`, [runId, actor.userId, actor.workspaceId, previousRunId, providerContinuation])
  if (!handoff || handoff.approvedQueue === 'revoked') return false
  const resumeBy = handoff.approvedQueue ? window?.before : undefined
  if (handoff.approvedQueue && (resumeBy === undefined || Date.now() >= resumeBy)) return false
  if (handoff.status === 'queued' && handoff.run.deletedAt)
    return handoff.approvedQueue ? approvedQueueDelay(pool, actor, runId) : false
  if (providerContinuation) {
    const [{ providerContinuationLaunchMatches }, { mayCompleteIssue }] = await Promise.all([import('../run-provider-fallback'), import('../run-completion')])
    // The same lifecycle can serve a non-Factory provider continuation only
    // with its immutable host receipt. A superseded Factory attempt cannot use
    // this path to escape the current-task binding above.
    if (!handoff.previous || handoff.previous.status !== 'failed' || !await providerContinuationLaunchMatches(pool, handoff.previous, handoff.run) ||
      handoff.run.agentDefinition?.executionIdentity?.workspaceId !== actor.workspaceId ||
      ['done', 'cancelled', 'canceled'].includes(handoff.issue.status) || !await mayCompleteIssue(handoff.issue, actor.userId)) return false
  }
  // A lost step response can replay after the worker claimed. Continue this
  // durable workflow's lifecycle without parking or bootstrapping active work.
  if (handoff.status !== 'queued') return true
  if (handoff.approvedQueue && window?.retryAt !== undefined) return { retryAt: window.retryAt }
  try {
    return await withRunProjectResources(pool, handoff.run, async () => {
      let archiveSource: { epoch: number; sandboxId: string } | undefined
      let retentionEntered = false
      try {
        if (previousRunId) {
          const client = await pool.connect()
          try {
            await client.query('BEGIN')
            const owner = { ownerId: actor.userId, workspaceId: actor.workspaceId }
            if (resumeBy !== undefined && !await lockApprovedQueueAuthority(client, owner, runId))
              throw new ApprovedQueueStartRefused('owner_ended')
            if (!await lockFactoryCloudRunPair(client, owner, previousRunId, runId, handoff.run.issueId)) {
              await client.query('ROLLBACK')
              return false
            }
            const current = await lockFactoryCloudDestination(client, owner, runId, handoff.run.issueId)
            if (current && !providerContinuation) await assertApprovedQueueMayStart(client, current, resumeBy)
            if (!current || current.deletedAt) { await client.query('ROLLBACK'); return false }
            await assertRunProjectResources(client, current)
            const destination = admittedTaskCompute(current.agentDefinition)?.sku
            if (destination && !current.retryOf && !current.questionContinuation) {
              const { rows: [source] } = await client.query<{ epoch: number; sandboxId: string; snapshotId: string; size: string | null; hardwareVerified: boolean }>(`
                SELECT m.epoch,m."sandboxId",m."snapshotId",
                  COALESCE(m.lifecycle->>'sponsoredSize', l.size, r."agentDefinition"#>>'{taskCompute,size}') AS size,
                  (l."operationId" IS NOT NULL OR COALESCE(r."agentDefinition"#>'{taskCompute,requireVerifiedHardware}'='true'::jsonb,false)) AS "hardwareVerified"
                FROM thread_machines m
                JOIN agent_runs r ON r.id=m."runId" AND r."userId"=m."ownerId"
                JOIN device_repos source_repo ON source_repo.id=m."repoId" AND source_repo."userId"=m."ownerId"
                JOIN device_repos target_repo ON target_repo.id=$5 AND target_repo."userId"=m."ownerId"
                LEFT JOIN e2b_compute_leases l ON l."sandboxId"=m."sandboxId" AND l."ownerId"=m."ownerId"
                WHERE m."runId"=$1 AND m."ownerId"=$2 AND m."workspaceId"=$3 AND m."issueId"=$4
                  AND m.state<>'ended' AND m."sandboxId" IS NOT NULL
                  AND source_repo."repoPath"=target_repo."repoPath" AND target_repo."remoteUrl" IS NOT NULL
              `, [previousRunId, actor.userId, actor.workspaceId, current.issueId, current.deviceRepoId])
              const requiresHardware = destination.provider === 'e2b' && current.agentDefinition?.taskCompute?.requireVerifiedHardware === true
              if (source && (allocatedTaskProvider(source) !== destination.provider ||
                (source.size !== null && source.size !== destination.size) || (requiresHardware && !source.hardwareVerified)))
                archiveSource = { epoch: source.epoch, sandboxId: source.sandboxId }
            }
            // Same-runtime retention keeps the original destination lock.
            // Archive capture commits its own source intent before provider I/O.
            retentionEntered = !archiveSource
            if (!archiveSource) await withDatabaseClient(client, () => factoryAutomaticRuntime.park(pool, actor, previousRunId, runId, client))
            await client.query('COMMIT')
          } catch (error) { await client.query('ROLLBACK'); throw error }
          finally { client.release() }
        }
      } catch (error) {
        if (isProjectExecutionRefusal(error) || error instanceof ApprovedQueueStartRefused) throw error
        // A known SQL abort before retention leaves no provider effect; the
        // durable step can retry instead of terminally failing this queue.
        const cause = error instanceof DrizzleQueryError ? error.cause : error
        if (!retentionEntered && cause instanceof DatabaseError && (cause.code === '40P01' || cause.code === '40001')) throw cause
        if (resumeBy !== undefined && Date.now() >= resumeBy) return false
        const ended = await failFactoryCloudStage(pool, actor, runId, 'Previous stage artifacts could not be retained')
        return ended || providerContinuation ? false : approvedQueueDelay(pool, actor, runId)
      }
      if (previousRunId && archiveSource) {
        const { parkThreadMachine } = await import('../cloud-computer/thread-machines')
        const parked = await parkThreadMachine(pool, actor, previousRunId, undefined, undefined, undefined, archiveSource)
        if (parked?.reviewHeldUntil) return { retryAt: parked.reviewHeldUntil }
      }
      const started = await factoryAutomaticRuntime.start(actor, runId, resumeBy)
      if (started?.state === 'unavailable') {
        if (started.reason === 'hidden') return providerContinuation ? false : approvedQueueDelay(pool, actor, runId)
        if (started.reason === 'project_resources' || started.reason === 'owner_ended') return false
      }
      // Native continuations and later stages retain the task's existing VM on
      // wake failure. Retry this durable step instead of discarding its history.
      if (started?.state === 'unavailable') throw new Error(started.reason === 'retained_runtime' ? 'Retained task machine unavailable'
        : started.reason === 'provisioning' ? 'Thread provisioning in progress' : 'Original question machine unavailable')
      return started?.state === 'running'
    })
  } catch (error) {
    if (error instanceof ApprovedQueueStartRefused)
      return error.reason === 'hidden' ? approvedQueueDelay(pool, actor, runId) : false
    if (isProjectExecutionRefusal(error)) return false
    throw error
  }
}

export async function failFactoryCloudStage(pool: Pool, actor: Actor, runId: string, message: string,
  enqueue?: 'not_sent' | 'unconfirmed') {
  const mayFail = enqueue
    ? sql`(r."agentDefinition"#>>'{taskMachine,provider}'='cloudflare' OR
      (${enqueue === 'not_sent'} AND ${sql.raw(approvedEmptyCloudQueueSql('r'))}))`
    : sql`NOT (${sql.raw(hiddenApprovedEmptyCloudQueueSql('r'))})`
  const ended = await drizzle(pool).transaction(async tx => {
    const { rows: [run] } = await tx.execute<Parameters<typeof runFinishedEvent>[0]>(sql`UPDATE agent_runs r
      SET status='failed',"stopReason"='device_lost',error=${message},"failureDetails"=${JSON.stringify(serverRunFailure(runId, new Date()))}::jsonb,
        "finishedAt"=now(),"updatedAt"=now()
      WHERE r.id=${runId} AND r."userId"=${actor.userId} AND r.status='queued'
        AND (${mayFail}) AND EXISTS (
        SELECT 1 FROM computer_run_bindings b WHERE b."runId"=r.id AND b."ownerId"=r."userId" AND b."workspaceId"=${actor.workspaceId}) RETURNING r.*`)
    if (!run) return false
    await recordCoordinatorEvent(tx, runFinishedEvent(run))
    // The terminal transition also wakes an already persisted completion row.
    // Its commit key coalesces with the event writer's when the row is new.
    wakeCoordinatorAfterCommit(tx, actor.userId)
    return true
  })
  if (ended) await afterRunEnded(actor.userId, runId)
  return ended
}
