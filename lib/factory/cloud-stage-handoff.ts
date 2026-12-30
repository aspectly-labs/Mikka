import 'server-only'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { recordCoordinatorEvent } from '../coordinator-event-store'
import { runFinishedEvent } from '../coordinator-events'
import { wakeCoordinatorAfterCommit } from '../coordinator/wake-after-commit'
import { afterRunEnded } from '../run-completion-effects'
import { serverRunFailure } from '../run-failure-details'
import type { Pool } from 'pg'
import { withDatabaseClient } from '../db'
import { agentRuns, issues } from '../db/schema'
import { pgStatement } from '../tenant-data/pg-statement'
import { factoryAutomaticRuntime } from './automatic-dispatch'
import { lockApprovedHandoff, type PausedPlanner } from './approved-spec-handoff'
import { authorizeBlueprintWorker } from './blueprint-authority'
import { factoryEventId } from './event-id'
import { admittedTaskCompute, allocatedTaskProvider } from '../cloud-computer/task-compute-provider'
import { assertRunProjectResources, isProjectExecutionRefusal, withRunProjectResources } from '../project-resources/run-lease'
import { withPoolTransaction } from '../db/pool-transaction'

type Actor = { userId: string; workspaceId: string }
type HandoffResult = boolean | { retryAt: number; planner?: PausedPlanner }

/** Host-only durable work: never called inside the completed worker's request. */
export async function handoffFactoryCloudStage(pool: Pool, actor: Actor, previousRunId: string | null, runId: string, providerContinuation = false, planner?: PausedPlanner): Promise<HandoffResult> {
  const retry = (retryAt: number) => planner ? { retryAt, planner } : { retryAt }
  const { rows: [handoff] } = await pool.query(...pgStatement(sql`SELECT r.status,to_jsonb(r) AS run,to_jsonb(previous) AS previous,to_jsonb(i) AS issue,
    EXISTS(SELECT 1 FROM factory_attempts current_attempt JOIN factory_attempts prior
      ON prior."taskId"=current_attempt."taskId" AND prior.position=current_attempt.position-1 AND prior.stage=current_attempt.stage
      JOIN factory_events adoption ON adoption."taskId"=current_attempt."taskId" AND adoption."eventId"=${factoryEventId('adopt-retry', runId)}
      WHERE current_attempt."runId"=r.id AND prior.output->>'recovery'='provider_failure') AS "providerRetry"
    FROM ${agentRuns} r
    JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"
    JOIN ${issues} i ON i.id=r."issueId"
    LEFT JOIN ${agentRuns} previous ON previous.id=${previousRunId} AND previous."workspaceId"=r."workspaceId"
    WHERE r.id=${runId} AND r."userId"=${actor.userId} AND b."workspaceId"=${actor.workspaceId} AND r."workspaceId"=b."workspaceId"
      AND r."stopRequestedAt" IS NULL
      AND ((r.status='queued' AND r."deletedAt" IS NULL) OR (r.status IN ('preparing','running','waiting_input') AND r."leaseExpiresAt">now()
        AND EXISTS(SELECT 1 FROM thread_machines m WHERE m."runId"=r.id AND m."ownerId"=r."userId"
          AND m."workspaceId"=b."workspaceId" AND m."botId"=b."botId" AND m."issueId"=r."issueId"
          AND m."deviceId"=r."deviceId" AND m."repoId"=r."deviceRepoId" AND m.state='running' AND m."sandboxId" IS NOT NULL)))
      AND (${previousRunId}::uuid IS NULL OR (previous."userId"=r."userId" AND previous."issueId"=r."issueId"
        AND previous.status IN ('succeeded','failed','stopped','cancelled')))`))
  if (!handoff || handoff.providerRetry !== providerContinuation || !await authorizeBlueprintWorker(pool, { ...actor, runId })) return false
  if (providerContinuation) {
    const [{ providerContinuationLaunchMatches }, { mayCompleteIssue }] = await Promise.all([import('../run-provider-fallback'), import('../run-completion')])
    // A provider continuation needs both the current assignment and its host receipt.
    if (!handoff.previous || handoff.previous.status !== 'failed' || !await providerContinuationLaunchMatches(pool, handoff.previous, handoff.run) ||
      handoff.run.agentDefinition?.executionIdentity?.workspaceId !== actor.workspaceId ||
      ['done', 'cancelled', 'canceled'].includes(handoff.issue.status) || !await mayCompleteIssue(handoff.issue, actor.userId)) return false
  }
  // A lost step response can replay after the worker claimed. Continue this
  // durable workflow's lifecycle without parking or bootstrapping active work.
  if (handoff.status !== 'queued') return true
  try {
    const result = await withRunProjectResources(pool, handoff.run, async () => {
      let archiveSource: { epoch: number; sandboxId: string } | undefined
      try {
        if (previousRunId) {
          const retained = await withPoolTransaction(pool, async client => {
            if (!await authorizeBlueprintWorker(client, { ...actor, runId })) return false
            const approval = handoff.run.kind === 'implement' ? await lockApprovedHandoff(client, actor, runId) : undefined
            if (approval?.closed) return 'closed' as const
            if (approval && approval.previousRunId !== previousRunId) return false
            if (approval?.retryAt) return retry(approval.retryAt)
            const { rows: [current] } = await client.query<typeof agentRuns.$inferSelect>(...pgStatement(sql`SELECT r.* FROM ${agentRuns} r
              JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"
              WHERE r.id=${runId} AND r."userId"=${actor.userId} AND r."workspaceId"=${actor.workspaceId} AND b."workspaceId"=r."workspaceId"
                AND r."issueId"=${handoff.run.issueId} AND r.status='queued' AND r."stopRequestedAt" IS NULL AND r."deletedAt" IS NULL FOR UPDATE OF r`))
            if (!current) return false
            await assertRunProjectResources(client, current)
            if (planner && !approval) return true // Replay after transfer. The allocator checks the destination VM.
            const destination = admittedTaskCompute(current.agentDefinition)?.sku
            if ((destination || approval) && !current.retryOf && !current.questionContinuation) {
              const { rows: [source] } = await drizzle(client).execute<{ epoch: number; sandboxId: string; snapshotId: string; size: string | null; hardwareVerified: boolean; repository: boolean; maintenance: string | null }>(sql`
                SELECT m.epoch,m."sandboxId",m."snapshotId",target_repo."remoteUrl" IS NOT NULL AS repository,
                  CASE WHEN m.state='paused' AND m."workerLeaseId" IS NOT NULL AND r."stopRequestedAt" IS NULL AND r."deletedAt" IS NULL
                    AND source_repo."remoteUrl" IS NOT DISTINCT FROM target_repo."remoteUrl" THEN m."workerLeaseUntil" END AS maintenance,
                  COALESCE(m.lifecycle->>'sponsoredSize', l.size, r."agentDefinition"#>>'{taskCompute,size}') AS size,
                  (l."operationId" IS NOT NULL OR COALESCE(r."agentDefinition"#>'{taskCompute,requireVerifiedHardware}'='true'::jsonb,false)) AS "hardwareVerified"
                FROM thread_machines m
                JOIN ${agentRuns} r ON r.id=m."runId" AND r."userId"=m."ownerId"
                JOIN device_repos source_repo ON source_repo.id=m."repoId" AND source_repo."userId"=m."ownerId"
                JOIN device_repos target_repo ON target_repo.id=${current.deviceRepoId} AND target_repo."userId"=m."ownerId"
                LEFT JOIN e2b_compute_leases l ON l."sandboxId"=m."sandboxId" AND l."ownerId"=m."ownerId"
                WHERE m."runId"=${previousRunId} AND m."ownerId"=${actor.userId} AND m."workspaceId"=${actor.workspaceId} AND m."issueId"=${current.issueId}
                  AND m.state<>'ended' AND m."sandboxId" IS NOT NULL
                  AND source_repo."repoPath"=target_repo."repoPath"
                FOR UPDATE OF r,m
              `)
              if (planner && source?.sandboxId !== planner.sandboxId) return false
              const requiresHardware = destination?.provider === 'e2b' && current.agentDefinition?.taskCompute?.requireVerifiedHardware === true
              if (source?.repository && destination && (allocatedTaskProvider(source) !== destination.provider ||
                (source.size !== null && source.size !== destination.size) || (requiresHardware && !source.hardwareVerified)))
                archiveSource = { epoch: source.epoch, sandboxId: source.sandboxId }
              if (approval && Date.now() >= approval.deadline) return 'closed' as const
              if (approval && !archiveSource && source?.maintenance && allocatedTaskProvider(source) === 'e2b') {
                const retryAt = Math.min(Date.parse(source.maintenance), approval.deadline)
                if (retryAt > Date.now()) return { retryAt, planner: { sandboxId: source.sandboxId } }
              }
            }
            // Same-runtime retention keeps the original destination lock.
            // Archive capture commits its own source intent before provider I/O.
            if (!archiveSource) await withDatabaseClient(client, () => factoryAutomaticRuntime.park(pool, actor, previousRunId, runId, client))
            return true
          })
          if (retained !== true) return retained
        }
      } catch (error) {
        if (isProjectExecutionRefusal(error)) throw error
        await failFactoryCloudStage(pool, actor, runId, 'Previous stage artifacts could not be retained')
        return false
      }
      if (previousRunId && archiveSource) {
        const { parkThreadMachine } = await import('../cloud-computer/thread-machines')
        const parked = await parkThreadMachine(pool, actor, previousRunId, undefined, undefined, archiveSource)
        if (parked?.reviewHeldUntil) return retry(parked.reviewHeldUntil)
      }
      const started = await factoryAutomaticRuntime.start(actor, runId, planner)
      if (started?.state === 'unavailable' && started.reason === 'factory_handoff') return started.retryAt ? retry(started.retryAt) : 'closed' as const
      if (started?.state === 'unavailable' && started.reason === 'project_resources') return false
      // Native continuations and later stages retain the task's existing VM on
      // wake failure. Retry this durable step instead of discarding its history.
      if (started?.state === 'unavailable') throw new Error(started.reason === 'retained_runtime' ? 'Retained task machine unavailable'
        : started.reason === 'provisioning' ? 'Thread provisioning in progress' : 'Original question machine unavailable')
      return started?.state === 'running'
    })
    if (result !== 'closed') return result
    // Release project and machine locks before the watchdog settles the exact queue.
    const { sweepFactoryWatchdog } = await import('./watchdog')
    await sweepFactoryWatchdog(pool, undefined, new Date(), undefined, { userId: actor.userId, runId })
    return false
  } catch (error) {
    if (isProjectExecutionRefusal(error)) return false
    throw error
  }
}

export async function failFactoryCloudStage(pool: Pool, actor: Actor, runId: string, message: string) {
  const ended = await drizzle(pool).transaction(async tx => {
    const { rows: [run] } = await tx.execute<Parameters<typeof runFinishedEvent>[0]>(sql`UPDATE ${agentRuns} r
      SET status='failed',"stopReason"='device_lost',error=${message},"failureDetails"=${JSON.stringify(serverRunFailure(runId, new Date()))}::jsonb,
        "finishedAt"=now(),"updatedAt"=now()
      WHERE r.id=${runId} AND r."userId"=${actor.userId} AND r.status='queued' AND r."stopRequestedAt" IS NULL AND r."deletedAt" IS NULL AND EXISTS (
        SELECT 1 FROM computer_run_bindings b WHERE b."runId"=r.id AND b."ownerId"=r."userId" AND b."workspaceId"=${actor.workspaceId}) RETURNING r.*`)
    if (!run) return false
    await recordCoordinatorEvent(tx, runFinishedEvent(run))
    // The terminal transition also wakes an already persisted completion row.
    // Its commit key coalesces with the event writer's when the row is new.
    wakeCoordinatorAfterCommit(tx, actor.userId)
    return true
  })
  if (ended) await afterRunEnded(actor.userId, runId)
}
