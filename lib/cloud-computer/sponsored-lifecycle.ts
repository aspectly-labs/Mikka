import 'server-only'
import { stopUnfundedRun } from '../tenant-data/computer-task'
import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool, PoolClient, QueryResultRow } from 'pg'
import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns } from '@/lib/db/schema'
import { lockPendingTaskStartup, type PendingTaskStartup } from '../computer/queued-thread-placeholder'
import { authorizeBlueprintWorker, type BlueprintGrant } from '../factory/blueprint-authority'
import { withPoolTransaction } from '../db/pool-transaction'
import { causeFields } from '@mikka/protocol/coded-error'
import { assertRunProjectResources } from '../project-resources/run-lease'
import { rebindExecutionDevice, revalidateExecutionIdentity } from '../execution-identity'
import { ComputerError, TaskWorkspaceArchiveUnavailable } from '../computer/store'
import { writeTransaction } from '@/lib/operations/write-transaction'
import { armDueTimerAfterCommit } from '../due-timer'
import { runChanged } from '../live/panels'
import { jsonbSafeIntSql } from '../primitives/jsonb-predicates'
import { openOwnedCloudflareTaskMachine, releaseOwnedCloudflareTaskMachine } from '../eve/cloudflare-task-bridge'
import { finishThreadRegistration, prepareThreadRegistration } from './thread-registration'
import { hostedSnapshot, type TaskMachineActor } from './sponsored-task'
import { PaidResourceError } from '../abuse/policy'
import { loadTaskWorkspaceArchive, type TaskWorkspaceArchiveScope } from './task-workspace-archive-store'
import { holdCloudflareCompute, settleCloudflareCompute } from './cloudflare-compute-billing'
import { beginCloudflareEnvironmentBuild, failCloudflareEnvironmentBuild } from '../project-resources/cloudflare-environment-snapshot'
import { MACHINE_CHUNK_MS, type MachineSize } from './machine-pricing'
import { cancelQuietly, isTimestampLive, sha256Hex, validateHttpsWorkerOrigin, type SponsoredLifecycleState } from './machine-types'
import { readEnv } from '@/lib/env/server'
import { drainStream } from '@/lib/primitives/cleanup'
import {
  applySponsoredDeadline,
  rebindSponsoredRepositoryAdmission,
  reconcileSponsoredTaskMachineImpl,
  resolveSponsoredComputeAndArchive,
  sponsoredUnavailable as unavailable,
  waitForSponsoredRegistration,
  type SponsoredReconciliation,
} from './sponsored-reconcile'

const fixedWorker =
  'exec /usr/local/bin/node /opt/mikka/worker/packages/daemon/dist/cloud/cloud-worker.js --cloudflare-task'

type Handoff = {
  blueprint: BlueprintGrant
  /** The size the machine is billed at (decision 2026-11-15-1900): the run's own, else Mikka's default. */
  size: MachineSize
  deviceId: string
  operationId: string
  leaseId: string
  registrationAt: Date
  tokenHash: string
  bootstrap: string
  portableSource?: { scope: TaskWorkspaceArchiveScope; runId: string }
}

const pgDialect = new PgDialect()
const querySql = <T extends QueryResultRow = QueryResultRow>(client: Pick<PoolClient, 'query'>, statement: SQL) => {
  const { sql: text, params } = pgDialect.sqlToQuery(statement)
  return client.query<T>(text, params)
}

async function resolveSponsoredRestoreCheckpoint(
  tx: PoolClient,
  actor: TaskMachineActor,
  run: { questionContinuation?: { requireSessionResume?: boolean; requiredSandboxId: string; originRunId: string }; continuesRunId?: string | null; deviceId: string; deviceRepoId: string },
  machine: { deviceId: string | null; repoId: string | null; lifecycle: any },
  wakingQuestion: boolean,
) {
  let requiredCheckpoint = machine.lifecycle.sponsoredRestore ?? (!run.questionContinuation?.requireSessionResume && (run.continuesRunId || machine.lifecycle.sponsoredPreviousRun)
    ? machine.lifecycle.sponsoredPreparedCheckpoint : undefined)
  if (run.questionContinuation?.requireSessionResume) {
    const expected = run.questionContinuation.requiredSandboxId
    if (!wakingQuestion || !/^[0-9a-f]{64}$/.test(expected) || expected !== machine.lifecycle.sponsoredInstanceId ||
        machine.deviceId !== run.deviceId || machine.repoId !== run.deviceRepoId ||
        machine.lifecycle.sponsoredPreviousRun !== (run.continuesRunId ?? run.questionContinuation.originRunId) ||
        !machine.lifecycle.sponsoredPreviousOperation) throw unavailable()
    if (!requiredCheckpoint) requiredCheckpoint = await releaseOwnedCloudflareTaskMachine(tx, actor,
      machine.lifecycle.sponsoredPreviousRun, machine.lifecycle.sponsoredPreviousOperation)
    if (!requiredCheckpoint || requiredCheckpoint.instanceId !== expected) throw unavailable()
  }
  return requiredCheckpoint
}

async function reserve(tx: PoolClient, actor: TaskMachineActor, runId: string, pending?: PendingTaskStartup): Promise<Handoff | null> {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['thread-machine:' + runId])
  const parent = (
    await querySql<{
      issueId: string | null
      questionContinuation: { requireSessionResume?: boolean; questionId: string } | null
      status: string
      startedAt: Date | null
    }>(tx, sql`SELECT "issueId","questionContinuation",status,"startedAt" FROM ${agentRuns} WHERE id=${runId} AND "userId"=${actor.userId} AND "workspaceId"=${actor.workspaceId}`)
  ).rows[0]
  if (!parent?.issueId) throw unavailable()
  const blueprint = await authorizeBlueprintWorker(tx, { ...actor, runId })
  if (!blueprint) throw unavailable()
  // The established answer/recovery receipt locks the Factory task before the
  // Run or machine. A Run's claimed native session ID alone cannot authorize a wake.
  const wakingQuestion = parent.questionContinuation?.requireSessionResume && parent.status === 'queued' && !parent.startedAt
    ? parent.questionContinuation : null
  if (wakingQuestion) {
    const { lockQuestionRuntimeUpgrade } = await import('./thread-machines')
    await lockQuestionRuntimeUpgrade(tx, actor, runId, wakingQuestion.questionId)
  }
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    'thread-task-machine:' + actor.userId + ':' + actor.workspaceId + ':' + parent.issueId,
  ])
  if (pending) await lockPendingTaskStartup(tx, actor, runId)
  const run = (
    await querySql<typeof agentRuns.$inferSelect & {
      deviceId: string; deviceRepoId: string; issueId: string
      repoPath: string; remoteUrl: string; verifyCommand: string | null
      questionContinuation?: { requireSessionResume?: boolean; requiredSandboxId: string; originRunId: string }
    }>(tx, sql`SELECT r.*,repo."repoPath",repo."remoteUrl",repo."verifyCommand" FROM ${agentRuns} r
    JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId" AND (r."botId" IS NULL OR b."botId"=r."botId") AND b."workspaceId"=r."workspaceId"
    JOIN device_repos repo ON repo.id=r."deviceRepoId" AND repo."userId"=r."userId" AND repo."deviceId"=r."deviceId"
    WHERE r.id=${runId} AND r."userId"=${actor.userId} AND r."workspaceId"=${actor.workspaceId} AND r."issueId"=${parent.issueId} FOR UPDATE OF r FOR SHARE OF b,repo`)
  ).rows[0]
  const machine = (
    await tx.query(
      `SELECT * FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3
      AND "issueId"=$4 AND "snapshotId"=$5 FOR UPDATE`,
      [runId, actor.userId, actor.workspaceId, parent.issueId, hostedSnapshot],
    )
  ).rows[0]
  if (!run || !machine || machine.state === 'ended' || run.stopRequestedAt || !run.agentDefinition?.taskMachine ||
    run.agentDefinition.taskMachine.repositoryKey !== run.repoPath || run.agentDefinition.taskMachine.taskId !== run.issueId)
    throw unavailable()
  await assertRunProjectResources(tx, run)
  await revalidateExecutionIdentity(tx, run)
  if (machine.state === 'running' && machine.sandboxId && isTimestampLive(machine.lifecycle.sponsoredUntil)) return null
  if (run.status !== 'queued' || run.startedAt || run.sessionId || run.deviceTokenId || isTimestampLive(machine.workerLeaseUntil))
    throw unavailable()
  const origin = validateHttpsWorkerOrigin(readEnv('MIKKA_CLOUD_WORKER_URL'), true)
  if (!origin) throw unavailable()
  const requiredCheckpoint = await resolveSponsoredRestoreCheckpoint(tx, actor, run, machine, Boolean(wakingQuestion))
  if (machine.lifecycle.sponsoredUntil) await releaseOwnedCloudflareTaskMachine(tx, actor, runId, machine.operationId)
  const leaseId = randomUUID(), operationId = randomUUID(), deviceId = machine.deviceId ?? randomUUID(), repoId = machine.repoId ?? randomUUID()
  const credential = 'orv_' + randomBytes(32).toString('base64url'), tokenHash = sha256Hex(credential), tokenId = randomUUID()
  const definition = structuredClone(run.agentDefinition)
  rebindSponsoredRepositoryAdmission(actor, run, definition, deviceId)
  const { size, portableSource } = await resolveSponsoredComputeAndArchive(tx, actor, runId, run)
  const issued = await prepareThreadRegistration(tx, {
    runId, deviceId, repoId, ownerId: actor.userId, workspaceId: actor.workspaceId,
    repoPath: run.repoPath, remoteUrl: run.remoteUrl, baseBranch: run.baseBranch, verifyCommand: run.verifyCommand, tokenId, tokenSha256: tokenHash,
  })
  const moved = await rebindExecutionDevice(tx, { ...run, agentDefinition: definition }, deviceId)
  await querySql(tx, sql`UPDATE ${agentRuns} SET "deviceId"=${deviceId},"deviceRepoId"=${repoId},"agentDefinition"=${moved} WHERE id=${runId}`)
  await tx.query(
    `UPDATE thread_machines SET state='starting',epoch=epoch+1,"sandboxId"=NULL,"operationId"=$2,"workerLeaseId"=$3,
    "workerLeaseUntil"=clock_timestamp()+interval '90 seconds',"lifecycleAt"=clock_timestamp()+interval '90 seconds',
    lifecycle=(lifecycle-'portableWorkspaceRestore')||jsonb_build_object('phase','create_requested','sponsoredUntil',clock_timestamp()+make_interval(secs=>$6::double precision/1000),
      'sponsoredRepositoryKey',$4::text,'sponsoredChunks',1,'sponsoredSize',$7::text,'portableCompute',true) || CASE WHEN $5::jsonb IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('sponsoredRestore',$5::jsonb) END WHERE "runId"=$1`,
    [runId, operationId, leaseId, run.repoPath, requiredCheckpoint ? JSON.stringify(requiredCheckpoint) : null, MACHINE_CHUNK_MS, size],
  )
  await tx.query(`UPDATE device_tokens SET "expiresAt"=clock_timestamp()+interval '15 minutes' WHERE id=$1`, [tokenId])
  return {
    blueprint, size, deviceId, operationId, leaseId, registrationAt: issued.now, tokenHash, portableSource,
    bootstrap: JSON.stringify({ deviceId, workspaceId: actor.workspaceId, credential, server: origin.toString() }),
  }
}

/** Record a provider-confirmed address under the exact provisioning lease. */
async function recordSponsoredTaskAllocation(pool: Pool, actor: TaskMachineActor, runId: string,
  fence: Pick<Handoff, 'operationId' | 'leaseId'>, instanceId: string,
  portableWorkspace?: Awaited<ReturnType<typeof openOwnedCloudflareTaskMachine>>['portableWorkspace'],
) {
  await withPoolTransaction(pool, async allocation => {
    const { rows: [current] } = await allocation.query<{ issueId: string }>(`SELECT "issueId" FROM thread_machines
      WHERE "runId"=$1 AND "operationId"=$2 AND "workerLeaseId"=$3 AND state='starting'
      AND "ownerId"=$4 AND "workspaceId"=$5 AND "snapshotId"=$6 FOR UPDATE`,
    [runId, fence.operationId, fence.leaseId, actor.userId, actor.workspaceId, hostedSnapshot])
    if (!current) throw unavailable()
    // A Cloudflare DO instance is stable for the task/repository. The
    // provider has already fenced the old writer before opening this one.
    // Transfer its address while preserving the old operation/checkpoint.
    await querySql(allocation, sql`UPDATE thread_machines old SET "sandboxId"=NULL
      WHERE old."sandboxId"=${instanceId} AND old."runId"<>${runId} AND old."ownerId"=${actor.userId} AND old."workspaceId"=${actor.workspaceId}
        AND old."issueId"=${current.issueId} AND old."snapshotId"=${hostedSnapshot} AND old.state IN ('paused','ended')
        AND EXISTS (SELECT 1 FROM ${agentRuns} previous WHERE previous.id=old."runId" AND previous."userId"=old."ownerId"
          AND previous.status IN ('succeeded','failed','stopped','cancelled'))
        AND NOT EXISTS (SELECT 1 FROM coding_review_sessions review WHERE review."runId"=old."runId"
          AND review."ownerId"=old."ownerId" AND review."workspaceId"=old."workspaceId"
          AND review."machineOperationId"=old."operationId" AND review."revokedAt" IS NULL AND review."expiresAt">now())`)
    const registered = await allocation.query(`UPDATE thread_machines SET "sandboxId"=$2,"runningSince"=clock_timestamp(),
      lifecycle=lifecycle||jsonb_build_object('sponsoredInstanceId',$2::text,'sponsoredAppliedChunks',1)
        ||CASE WHEN $3::jsonb IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('portableWorkspaceRestore',$3::jsonb) END
      WHERE "runId"=$1 AND NOT EXISTS (SELECT 1 FROM thread_machines owner WHERE owner."sandboxId"=$2 AND owner."runId"<>$1)`,
    [runId, instanceId, portableWorkspace ? JSON.stringify(portableWorkspace) : null])
    if (!registered.rowCount) throw new ComputerError(409, 'Thread provisioning in progress')
  })
}

export async function ensureSponsoredTaskMachine(pool: Pool, actor: TaskMachineActor, runId: string, pending?: PendingTaskStartup) {
  const handoff = await writeTransaction(pool, async reservation => {
    const reserved = await reserve(reservation, actor, runId, pending)
    if (reserved) armDueTimerAfterCommit(reservation, 'run-recovery')
    return reserved
  })
  if (!handoff) {
    await (await import('../eve/cloudflare-task-bridge')).confirmOwnedTaskMachine(pool, actor, runId)
    return { runId, state: 'running' }
  }
  try {
    // Machine time is paid from Mikka 额度 before the machine opens (decision 2026-11-15-1900).
    const chunk = { provider: 'cloudflare' as const, ownerId: actor.userId, workspaceId: actor.workspaceId, runId, operationId: handoff.operationId, index: 0, size: handoff.size }
    await holdCloudflareCompute(pool, chunk)
    await beginCloudflareEnvironmentBuild(pool, actor, runId)
    const archiveSignal = AbortSignal.timeout(120_000)
    const archive = handoff.portableSource
      ? await loadTaskWorkspaceArchive(pool, handoff.portableSource.scope, handoff.portableSource.runId, archiveSignal) : null
    if (handoff.portableSource && !archive)
      throw new TaskWorkspaceArchiveUnavailable()
    try {
      const { connection, instanceId, portableWorkspace } = await openOwnedCloudflareTaskMachine(pool, actor, runId, archive ?? undefined, archiveSignal, handoff.blueprint)
      await recordSponsoredTaskAllocation(pool, actor, runId, handoff, instanceId, portableWorkspace)
      const signal = AbortSignal.timeout(60_000)
      const proc = await connection.spawn({ command: fixedWorker, workingDirectory: '/workspace', env: {}, stdin: true })
      if (!proc.stdin) throw unavailable()
      void drainStream(proc.stderr, 'cloud-computer.sponsored.stderr', { runId })
      const writer = proc.stdin.getWriter()
      await writer.write(new TextEncoder().encode(JSON.stringify({ runId, bootstrap: handoff.bootstrap })))
      await writer.close()
      await waitForSponsoredRegistration(proc.stdout, signal)
      void drainStream(proc.stdout, 'cloud-computer.sponsored.stdout', { runId })
      const registered = await pool.connect()
      try {
        const result = await finishThreadRegistration(registered, runId, handoff.leaseId, handoff.deviceId, handoff.tokenHash, handoff.registrationAt)
        if (!result.rowCount) throw unavailable()
      } finally { registered.release() }
      await runChanged(pool, runId)
      return { runId, state: 'running' }
    } finally {
      void cancelQuietly(archive?.stream)
    }
  } catch (error) {
    // Revoke before any external release. A lost response leaves the same
    // operation eligible for its durable DO alarm and existing recovery timer.
    const warnCleanup = (label: string) => (cleanupError: unknown) => {
      console.warn(`[sponsored-lifecycle] failed to ${label}`, { runId, causes: causeFields(cleanupError) })
    }
    await pool.query(`UPDATE device_tokens SET "revokedAt"=COALESCE("revokedAt",now()) WHERE "tokenHash"=$1`, [handoff.tokenHash])
    await releaseOwnedCloudflareTaskMachine(pool, actor, runId, handoff.operationId).catch(warnCleanup('release Cloudflare task machine'))
    await pool.query(
      `UPDATE thread_machines SET state='error',"workerLeaseId"=NULL,"workerLeaseUntil"=NULL,"lifecycleAt"=now()
      WHERE "runId"=$1 AND "operationId"=$2 AND "workerLeaseId"=$3 AND state<>'ended'`,
      [runId, handoff.operationId, handoff.leaseId],
    )
    await Promise.all([
      failCloudflareEnvironmentBuild(pool, actor, runId, handoff.operationId).catch(warnCleanup('mark Cloudflare environment build failed')),
      settleCloudflareCompute(pool, { provider: 'cloudflare', ownerId: actor.userId, workspaceId: actor.workspaceId,
        runId, operationId: handoff.operationId, index: 0, size: handoff.size }, false).catch(warnCleanup('settle Cloudflare compute on startup failure')),
    ])
    throw error
  }
}

/** The Factory has authenticated the human answer and will recheck it when it
 * transfers custody. Hosted images are immutable. Prepare that exact failed
 * continuation's checkpoint without starting its VM or issuing credentials. */
export async function prepareSponsoredQuestionRecovery(pool: Pool, actor: TaskMachineActor, runId: string) {
  return withPoolTransaction(pool, async tx => {
    const { rows: [m] } = await querySql<{
      operationId: string
      lifecycle: { sponsoredUntil?: string; sponsoredPreviousRun?: string; sponsoredPreviousOperation?: string; sponsoredInstanceId?: string }
      question: { requiredSandboxId?: string }
    }>(tx, sql`SELECT m."operationId",m.lifecycle,r."questionContinuation" AS question
      FROM thread_machines m JOIN ${agentRuns} r ON r.id=m."runId" AND r."userId"=m."ownerId" AND r."workspaceId"=m."workspaceId" AND r."issueId"=m."issueId"
      JOIN factory_questions q ON q."continuationRunId"=r.id AND q."userId"=r."userId" AND q."issueId"=r."issueId"
        AND q.id::text=r."questionContinuation"->>'questionId' AND q."originSessionId"=r."questionContinuation"->>'originSessionId'
      JOIN factory_tasks t ON t.id=q."taskId" AND t."userId"=q."userId" AND t."issueId"=q."issueId"
      WHERE m."runId"=${runId} AND m."ownerId"=${actor.userId} AND m."workspaceId"=${actor.workspaceId} AND m."snapshotId"=${hostedSnapshot}
        AND r.status='failed' AND r."stopRequestedAt" IS NULL AND q.status='blocked' AND t.status='blocked'
        AND q."answerId" IS NOT NULL AND r."questionContinuation"->>'requireSessionResume'='true'
      FOR UPDATE OF m FOR SHARE OF r`)
    if (!m) return false
    const prior = m.lifecycle.sponsoredUntil
      ? {runId, operationId:m.operationId}
      : {runId:m.lifecycle.sponsoredPreviousRun, operationId:m.lifecycle.sponsoredPreviousOperation}
    if (!prior.runId || !prior.operationId) throw unavailable()
    const checkpoint = await releaseOwnedCloudflareTaskMachine(tx,actor,prior.runId,prior.operationId)
    if (!checkpoint || checkpoint.instanceId !== m.question.requiredSandboxId ||
        checkpoint.instanceId !== m.lifecycle.sponsoredInstanceId) throw unavailable()
    await tx.query(`UPDATE thread_machines SET lifecycle=lifecycle||jsonb_build_object('sponsoredPreparedCheckpoint',$3::jsonb)
      WHERE "runId"=$1 AND "operationId"=$2`, [runId,m.operationId,JSON.stringify(checkpoint)])
    return true
  })
}

export async function reconcileSponsoredTaskMachine(pool: Pool, actor: TaskMachineActor, runId: string, row: SponsoredReconciliation, now: number): Promise<false | number> {
  return reconcileSponsoredTaskMachineImpl(pool, actor, runId, row, now, renewSponsoredMachine)
}

/** Pays the next chunk and extends the lease; returns the (possibly new) paid deadline. */
async function renewSponsoredMachine(pool: Pool, actor: TaskMachineActor, runId: string, epoch: number, operationId: string, state: SponsoredLifecycleState, index: number, deadline: number): Promise<{ until: number; unfunded: boolean }> {
  if (!state.metered || !state.size) throw new ComputerError(503, 'Cloudflare compute measurement unavailable')
  const size = state.size
  const chunk = { provider: 'cloudflare' as const, ownerId: actor.userId, workspaceId: actor.workspaceId, runId, operationId, index, size }
  // Finalize the prior interval before asking the ledger for another hold.
  // Until renewal succeeds the existing provider deadline still applies.
  const sample = index > 0 ? await settleCloudflareCompute(pool, { ...chunk, index: index - 1 }, true) : null
  if (!sample) throw new ComputerError(503, 'Cloudflare compute measurement unavailable')
  try {
    await holdCloudflareCompute(pool, chunk)
  } catch (error) {
    if (!(error instanceof PaidResourceError)) throw error
    // Preserve an earlier stop and the reason this renewal was refused.
    await pool.query(...stopUnfundedRun(actor, runId, error.code))
    await pool.query(
      `UPDATE thread_machines SET lifecycle=lifecycle||jsonb_build_object('sponsoredUnfunded',true)
      WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND epoch=$4 AND "operationId"=$5`,
      [runId, actor.userId, actor.workspaceId, epoch, operationId],
    )
    await runChanged(pool, runId)
    return { until: deadline, unfunded: true }
  }
  const extended = await querySql<{ until: string }>(pool, sql`UPDATE thread_machines SET lifecycle=lifecycle||jsonb_build_object(
        'sponsoredUntil',COALESCE(to_timestamp(${sample.observedAt}::double precision/1000),(lifecycle->>'sponsoredUntil')::timestamptz)
          +make_interval(secs=>${MACHINE_CHUNK_MS}::double precision/1000),
        'sponsoredChunks',${index}::int+1)
      WHERE "runId"=${runId} AND "ownerId"=${actor.userId} AND "workspaceId"=${actor.workspaceId} AND epoch=${epoch} AND "operationId"=${operationId}
        AND state<>'ended' AND COALESCE(${sql.raw(jsonbSafeIntSql('lifecycle', 'sponsoredChunks'))},1)=${index}::int
        AND NOT EXISTS (SELECT 1 FROM ${agentRuns} r WHERE r.id=${runId} AND r."stopRequestedAt" IS NOT NULL)
      RETURNING lifecycle->>'sponsoredUntil' AS until`)
  const next = extended.rows[0] ? Date.parse(extended.rows[0].until) : deadline
  // The DO lease follows the paid deadline (same grant, later expiry).
  if (extended.rows[0]) await applySponsoredDeadline(pool, actor, runId, operationId, index + 1)
  return { until: next, unfunded: false }
}
