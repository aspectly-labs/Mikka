import 'server-only'
import { e2bResourceAccount } from '@/lib/secrets/e2b-resource'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { Sandbox } from 'e2b'
import type { Pool, PoolClient } from 'pg'
import { writeTransaction } from '@/lib/operations/write-transaction'
import { computerPermission } from '../computer/permission'
import { agentRuns } from '../db/schema'
import { FactoryError } from '../factory/contract'
import { retainedDeliverableForRecovery, type ObserveRetainedDeliverable, type RetainedDeliverableScope, type RetainedDeliverableSnapshot } from '../factory/deliverable-recovery'
import { snapshotMatchesScope } from '../factory/deliverable-snapshot'
import type { FactoryTask } from '../factory/store'
import { retainedDeliverableProbeCommand } from './retained-deliverable-probe.mjs'
import { recordThreadMaintenanceSession } from './thread-machine-sessions'
import { e2bApiOptions } from './machine-types'

type Budget = (maximumMs: number) => number

const unavailable = () => new FactoryError('factoryDeliverableSnapshotUnavailable')
const requestOptions = (budget: Budget, maximumMs: number) => {
  const requestTimeoutMs = budget(maximumMs)
  return { requestTimeoutMs, signal: AbortSignal.timeout(requestTimeoutMs), retries: 0 }
}
async function loadE2B(scope: RetainedDeliverableScope) {
  const [{ Sandbox }, { withE2BErrors }, account] = await Promise.all([
    import('e2b'), import('../secrets/e2b-runtime'), e2bResourceAccount(scope.ownerId, 'sandbox', scope.sandboxId),
  ])
  return { Sandbox, withE2BErrors, options: { providerScope: account.scope, ...e2bApiOptions(account.apiKey) } }
}

async function providerState(scope: RetainedDeliverableScope, budget: Budget) {
  const { Sandbox, withE2BErrors, options } = await loadE2B(scope)
  const info = await withE2BErrors(scope.ownerId, false, () => Sandbox.getInfo(scope.sandboxId, { ...options, ...requestOptions(budget, 8_000) }))
  if (info.sandboxId !== scope.sandboxId || info.lifecycle?.onTimeout !== 'pause' || info.lifecycle?.autoResume !== false) throw unavailable()
  return info.state
}

async function connectRetained(scope: RetainedDeliverableScope, budget: Budget) {
  const [{ Sandbox, withE2BErrors, options }, { withE2BProviderTime, E2B_TIMEOUT_REQUEST_BUDGET_MS }] = await Promise.all([
    loadE2B(scope), import('./e2b-compute-billing'),
  ])
  return withE2BProviderTime(scope.ownerId, scope.sandboxId, 60_000, { providerScope: options.providerScope,
    inspect: () => withE2BErrors(scope.ownerId, false, () => Sandbox.getInfo(scope.sandboxId, { ...options, ...requestOptions(budget, 8_000) })) },
  timeoutMs => withE2BErrors(scope.ownerId, false, () => Sandbox.connect(scope.sandboxId, {
    ...options, timeoutMs, ...requestOptions(budget, E2B_TIMEOUT_REQUEST_BUDGET_MS),
  })))
}

async function pauseRetained(scope: RetainedDeliverableScope, budget: Budget) {
  const { Sandbox, withE2BErrors, options } = await loadE2B(scope)
  await withE2BErrors(scope.ownerId, false, () => Sandbox.pause(scope.sandboxId, { ...options, ...requestOptions(budget, 10_000) }))
}

const PROBE_CODES = new Set(['scope_mismatch', 'path_mismatch', 'journal_unavailable', 'journal_mismatch', 'active_run',
  'journal_binding_mismatch', 'journal_state_mismatch', 'git_unavailable', 'git_filter', 'dirty', 'index_flags',
  'checkpoint_mismatch', 'changed', 'probe_failed'].map(code => `retained_delivery_${code}`))

const budgetUntil = (deadline: number): Budget => maximumMs => {
  const remaining = Math.min(maximumMs, Math.floor(deadline - Date.now()))
  if (remaining <= 0) throw unavailable()
  return remaining
}

async function bounded<T>(budget: Budget, maximumMs: number, action: (budget: Budget) => Promise<T>): Promise<T> {
  const ms = budget(maximumMs), operationBudget = budgetUntil(Date.now() + ms)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([action(operationBudget), new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(unavailable()), ms)
    })])
  } finally { clearTimeout(timer) }
}

type CustodyContext = {
  pool: Pool
  lockTask: (tx: PoolClient, scope: RetainedDeliverableScope) => Promise<FactoryTask>
  scope: RetainedDeliverableScope
  leaseId: string
  leased: boolean
}

async function verifyCustody(ctx: CustodyContext, budget: Budget, action?: 'acquire' | 'running' | 'paused') {
  const { pool, lockTask, scope, leaseId } = ctx
  const ms = budget(5_000)
  const transactionBudget = budgetUntil(Date.now() + ms)
  await writeTransaction(pool, async tx => {
    await tx.query("SELECT set_config('lock_timeout',$1,true),set_config('statement_timeout',$1,true)", [`${transactionBudget(3_000)}ms`])
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${scope.workspaceId}`])
    const task = await lockTask(tx, scope)
    const policy = (await tx.query('SELECT permission FROM workspace_computer_policies WHERE "workspaceId"=$1', [scope.workspaceId])).rows[0]
    if (computerPermission(policy?.permission) !== 'allow') throw unavailable()
    // Session history's FK checks this run. Keep run→machine order
    // before taking custody, as the normal lifecycle writers do.
    const [run] = await drizzle(tx).select({ id: agentRuns.id }).from(agentRuns).where(and(
      eq(agentRuns.id, scope.machineRunId), eq(agentRuns.userId, task.userId), eq(agentRuns.issueId, task.issueId),
    )).for('key share')
    if (!run) throw unavailable()
    const machine = await tx.query(`SELECT "runId" FROM thread_machines
      WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "issueId"=$4 FOR UPDATE`, [scope.machineRunId, task.userId, scope.workspaceId, task.issueId])
    if (!machine.rowCount) throw unavailable()
    // Rebuild the full scope only once both locks have been acquired. Any
    // question, checkpoint or lease can have changed while waiting for them.
    const eligible = await retainedDeliverableForRecovery(tx, task, action === 'acquire' ? undefined : leaseId)
    if (!eligible || !isDeepStrictEqual(eligible.scope, scope)) throw unavailable()
    transactionBudget(1)
    if (action === 'acquire') {
      const lease = await tx.query(`UPDATE thread_machines SET "workerLeaseId"=$6,"workerLeaseUntil"=clock_timestamp()+interval '3 minutes'
        WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "sandboxId"=$4 AND "operationId"=$5
          AND "deviceId"=$7 AND "repoId"=$8 AND "snapshotId"=$9 AND state='paused'
          AND ("workerLeaseUntil" IS NULL OR "workerLeaseUntil"<=clock_timestamp()) RETURNING "runId"`,
      [scope.machineRunId, scope.ownerId, scope.workspaceId, scope.sandboxId, scope.machineOperationId, leaseId, scope.deviceId, scope.deviceRepoId, scope.machineSnapshotId])
      if (lease.rowCount !== 1) throw unavailable()
      // Also clean up this token if the COMMIT response is uncertain.
      ctx.leased = true
    } else if (action && !await recordThreadMaintenanceSession(tx, {
      runId: scope.machineRunId, ownerId: scope.ownerId, workspaceId: scope.workspaceId,
      sandboxId: scope.sandboxId, operationId: scope.machineOperationId,
    }, leaseId, action)) throw unavailable()
    transactionBudget(1)
  }, { signal: AbortSignal.timeout(ms) })
}

async function runDeliverableProbe(sandbox: Sandbox, source: string, scope: RetainedDeliverableScope,
  started: number, workBudget: Budget): Promise<{ snapshot?: RetainedDeliverableSnapshot; probeCode?: string }> {
  const result = await bounded(workBudget, 25_000, async budget => {
    const requestTimeoutMs = budget(25_000), executionMs = requestTimeoutMs - 3_000
    if (executionMs <= 0) throw unavailable()
    const command = retainedDeliverableProbeCommand(source, {
      producerRunId: scope.producerRunId, producerSessionId: scope.producerSessionId, deviceId: scope.deviceId,
      deviceRepoId: scope.deviceRepoId, issueId: scope.issueId, repoPath: scope.repoPath, worktreePath: scope.worktreePath,
      sourceCommit: scope.sourceCommit, checkpoint: { files: scope.checkpoint.files, patchSha256: scope.checkpoint.patchSha256, patchBytes: scope.checkpoint.patchBytes },
      ...(scope.legacyQuestionSubmission ? { legacyQuestionSubmission: scope.legacyQuestionSubmission } : {}),
    })
    return sandbox.commands.run(`/usr/bin/timeout --signal=TERM --kill-after=2s ${(executionMs / 1000).toFixed(3)}s ${command}`,
      { user: 'user', timeoutMs: requestTimeoutMs, requestTimeoutMs, signal: AbortSignal.timeout(requestTimeoutMs) })
  })
  if (result.exitCode !== 0 || typeof result.stdout !== 'string' || Buffer.byteLength(result.stdout, 'utf8') > 8192) throw unavailable()
  const response = JSON.parse(result.stdout)
  if (response?.ok !== true) return { probeCode: PROBE_CODES.has(response?.code) ? response.code : undefined }
  const value = response.value
  const observed = { head: value?.head, tree: value?.tree, diffSha256: value?.diffSha256, diffBytes: value?.diffBytes,
    clean: value?.clean, observedAt: value?.observedAt, journalUpdatedAt: value?.journalUpdatedAt,
    producerRunId: value?.producerRunId, sessionId: value?.sessionId, worktreePath: value?.worktreePath,
    sandboxId: scope.sandboxId, machineRunId: scope.machineRunId } as RetainedDeliverableSnapshot
  if (!snapshotMatchesScope(scope, observed) || Date.parse(observed.observedAt) < started - 60_000 || Date.parse(observed.observedAt) > Date.now() + 60_000) throw unavailable()
  return { snapshot: observed }
}

async function restorePausedMachine(ctx: CustodyContext, restoreBudget: Budget) {
  const { scope } = ctx
  let restorePhase = 'pause_custody'
  try {
    await verifyCustody(ctx, restoreBudget)
    restorePhase = 'restore_pause'
    await bounded(restoreBudget, 10_000, budget => pauseRetained(scope, budget))
    restorePhase = 'pause_state_custody'
    await verifyCustody(ctx, restoreBudget)
    restorePhase = 'pause_state'
    if (await bounded(restoreBudget, 8_000, budget => providerState(scope, budget)) !== 'paused') throw unavailable()
    restorePhase = 'post_pause_custody'
    await verifyCustody(ctx, restoreBudget, 'paused')
    return { confirmedPaused: true, restorePhase }
  } catch {
    return { confirmedPaused: false, restorePhase }
  }
}

/** The task store supplies its canonical owner/access lock. No caller-provided
 * path, VM id or report becomes authority without the full locked DB reread. */
export function createRetainedDeliverableObserver(pool: Pool,
  lockTask: CustodyContext['lockTask']): ObserveRetainedDeliverable {
  return async input => {
    const scope = structuredClone(input), leaseId = randomUUID(), started = Date.now()
    const workBudget = budgetUntil(started + 35_000), restoreBudget = budgetUntil(started + 55_000)
    const leaseParams = [scope.machineRunId, scope.ownerId, scope.workspaceId, scope.sandboxId, scope.machineOperationId, leaseId]
    const leaseWhere = 'WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "sandboxId"=$4 AND "operationId"=$5 AND "workerLeaseId"=$6'
    const runLeaseUpdate = (sql: string) =>
      bounded(budgetUntil(Date.now() + 2_000), 2_000, () => pool.query(sql, leaseParams))
    const release = async () => {
      await runLeaseUpdate(`UPDATE thread_machines SET "workerLeaseId"=NULL,"workerLeaseUntil"=NULL ${leaseWhere}`)
    }
    let connectAttempted = false, connectConfirmed = false, confirmedPaused = false, initialStateMismatch = false
    let phase = 'script', failure = false, probeCode: string | undefined, snapshot: RetainedDeliverableSnapshot | undefined
    const custody = { pool, lockTask, scope, leaseId, leased: false }
    try {
      const source = await bounded(workBudget, 3_000, () => readFile(join(process.cwd(), 'scripts/e2b/inspect-retained-deliverable.mjs'), 'utf8'))
      if (!source || Buffer.byteLength(source, 'utf8') > 64 * 1024) throw unavailable()
      phase = 'admission'
      await verifyCustody(custody, workBudget, 'acquire')
      phase = 'provider_state'
      const state = await bounded(workBudget, 8_000, budget => providerState(scope, budget))
      if (state !== 'paused') { initialStateMismatch = true; throw unavailable() }
      phase = 'connect_custody'
      // This also closes any earlier uncertain interval at the first proven
      // pause observation, never at a guessed historical provider timestamp.
      await verifyCustody(custody, workBudget, 'paused')
      phase = 'connect'
      connectAttempted = true
      const sandbox = await bounded(workBudget, 10_000, budget => connectRetained(scope, budget))
      if (sandbox.sandboxId !== scope.sandboxId) throw unavailable()
      connectConfirmed = true
      phase = 'running_custody'
      await verifyCustody(custody, workBudget, 'running')
      phase = 'probe'
      const probed = await runDeliverableProbe(sandbox, source, scope, started, workBudget)
      if (!probed.snapshot) { probeCode = probed.probeCode; throw unavailable() }
      snapshot = probed.snapshot
    } catch { failure = true }

    // Only the current custodian may restore this recorded VM. Owner end or a
    // newer operation wins; never pause an unrelated returned sandbox object.
    if (connectAttempted) {
      const restored = await restorePausedMachine(custody, restoreBudget)
      confirmedPaused = restored.confirmedPaused
      if (!confirmedPaused) { failure = true; phase = restored.restorePhase; snapshot = undefined }
    }
    // An aborted client wait does not prove the remote resume was cancelled.
    // A late connect may follow the paused read: retain error + lease, never
    // accept a snapshot or schedule unowned background provider operations.
    const tryCleanup = async (op: () => Promise<unknown>) => {
      // boundary-fallback: retain primary recovery failure if cleanup update fails during observer teardown
      await op().catch(() => undefined)
    }
    if (custody.leased && ((connectAttempted && (!confirmedPaused || !connectConfirmed)) || initialStateMismatch)) {
      await tryCleanup(() => runLeaseUpdate(`UPDATE thread_machines SET state='error' ${leaseWhere} AND state<>'ended'`))
    }
    if (failure && custody.leased && (!connectAttempted || (connectConfirmed && confirmedPaused))) {
      await tryCleanup(release)
    }
    if (confirmedPaused) {
      const { settleE2BAwakeInterval } = await import('./e2b-compute-billing')
      await settleE2BAwakeInterval(scope.ownerId, scope.sandboxId)
    }
    if (failure || !snapshot || !confirmedPaused) {
      try { console.warn(JSON.stringify({ event: 'retained_deliverable_observation_failed', runId: scope.machineRunId, phase, ...(probeCode ? { code: probeCode } : {}) })) }
      catch {
        // boundary-fallback: diagnostic observation log failure cannot change the recovery outcome
      }
      throw unavailable()
    }
    return { snapshot, leaseId, release }
  }
}
