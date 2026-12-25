import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { Sandbox } from 'e2b'
import { drizzle } from 'drizzle-orm/node-postgres'
import { sql } from 'drizzle-orm'
import { agentRuns } from '../db/schema'
import type { cloudStartupPhases } from '@/lib/computer/startup-tracing'
import { previousTaskComputeSource, taskWorkspaceArchiveSource } from './task-compute-provider'
import { settleE2BAwakeInterval, e2bSnapshotFallbackSafe } from './e2b-compute-billing'
import { botWorkspacePath, initializeBotWorkspace } from '@/lib/computer/bot-workspace'
import { ComputerError, TaskWorkspaceArchiveUnavailable } from '@/lib/computer/store'
import { cloudTemplateOrigin, threadMachineTemplateKind } from '@/lib/cloud-template-models'
import { withE2BErrors } from '@/lib/secrets/e2b-runtime'
import { runtimeRequestOptions, type RuntimeBudget } from '@/lib/computer/official-runtime'
import { afterRunEnded } from '@/lib/run-completion-effects'
import { threadLifecycleProvider, threadSnapshotsEnabled } from './thread-lifecycle-provider'
import type { RuntimeRefreshPhase } from './thread-worker-logs'
import type { WorkerBootstrapBroker } from '@/lib/computer/bootstrap-broker'
import { hostedSnapshot } from './sponsored-task'
import { portableTaskArchiveEnabled, stageE2BTaskWorkspace } from './e2b-task-workspace-archive'
import { loadTaskWorkspaceArchive } from './task-workspace-archive-store'
import { recordCancelledThreadSessionEnd } from './thread-machine-sessions'
import type { Actor } from './subagents'
import { isE2bSnapshotUnusable, type ThreadMachineActionResult, type ThreadMachineRecord } from './machine-types'
import {
  applyTxBudget, budgetUntil, e2bSandboxOptions, sandboxGone,
  type threadDesktop, type threadMachineProvider, type ThreadMachineSql,
} from './thread-machine-shared'
import { replaceGoneSandbox, restoreThreadMachineFromSnapshotImpl } from './thread-machine-snapshots'
import { endStopRequestedRun } from './thread-machine-actions'
import {
  lockQuestionRuntimeUpgradeImpl, lockUnclaimedQuestionRuntimeRecoveryImpl,
  type QuestionRuntimeUpgrade, type UnclaimedQuestionRuntimeRecovery,
} from './thread-machine-bootstrap'

export type EnsureThreadMachineProvider = typeof threadMachineProvider & {
  selectEnvironmentSnapshot?: typeof import('../project-resources/environment-snapshots').readyEnvironmentSnapshot
  state?: (sandboxId: string, ownerId: string, budget?: RuntimeBudget) => Promise<string>
}

export type ProvisionState = {
  pool: Pool; client: PoolClient; actor: Actor; runId: string; leaseId: string
  provider: EnsureThreadMachineProvider; desktop: typeof threadDesktop; refreshRuntime: boolean
  queries: ThreadMachineSql; buildPublish: (handoff: string) => string
  timings: ReturnType<typeof cloudStartupPhases>
  refreshDeadline?: number; refreshBudget?: RuntimeBudget
  refreshPhase: RuntimeRefreshPhase; parallelFailurePhase?: RuntimeRefreshPhase
  exactQuestionMachine: boolean; retainedSandboxId?: string; upgradeRetainedRuntime: boolean
  questionRuntimeUpgrade?: QuestionRuntimeUpgrade
  unclaimedQuestionRecovery: UnclaimedQuestionRuntimeRecovery | null
  unclaimedRuntimeSwitchStarted: boolean; selectEnvironmentSnapshot: boolean
  reservedStartLease: boolean; preparingEnvironment: boolean
  runtimeRollback?: () => Promise<void>; verifyRefreshedRuntime?: () => Promise<unknown>
  workerBroker?: WorkerBootstrapBroker
  portableTransfer: { archive: Awaited<ReturnType<typeof loadTaskWorkspaceArchive>> }
  recordSandbox: (sandboxId: string, leaseId: string, stagePortableWorkspace?: boolean) => Promise<boolean>
  recordCancelled: (sandboxId: string, operationId: string) => Promise<boolean>
}

export async function abortStoppedQueuedRun(st: ProvisionState, operationId: string | undefined): Promise<never> {
  const stale = await endStopRequestedRun(st.client, st.actor, st.runId, st.queries)
  await afterRunEnded(st.actor.userId, st.runId)
  if (stale) {
    await st.provider.kill(stale, st.actor.userId)
    await settleE2BAwakeInterval(st.actor.userId, stale)
    if (operationId) await recordCancelledThreadSessionEnd(st.pool, { runId: st.runId, ownerId: st.actor.userId, workspaceId: st.actor.workspaceId, sandboxId: stale, operationId })
  }
  throw new ComputerError(409, 'Thread stopped')
}

export async function lockPolicyAndQuestions(st: ProvisionState, opts: { recovery?: boolean; upgradeQuestionId?: string }) {
  if (!opts.recovery && !opts.upgradeQuestionId) return
  await st.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${st.actor.workspaceId}`])
  if (opts.recovery && st.unclaimedQuestionRecovery)
    await lockUnclaimedQuestionRuntimeRecoveryImpl(st.client, st.actor, st.runId, st.queries, st.unclaimedQuestionRecovery)
  if (opts.upgradeQuestionId && st.questionRuntimeUpgrade)
    await lockQuestionRuntimeUpgradeImpl(st.client, st.actor, st.runId, opts.upgradeQuestionId, st.queries, st.questionRuntimeUpgrade)
}

async function createFromEnvironmentOrTemplate(st: ProvisionState, run: any, machine: ThreadMachineRecord, freshTemplate: () => string): Promise<{ sandbox: Sandbox; machine: ThreadMachineRecord }> {
  const { pool, actor, runId, leaseId, provider } = st
  const metadata = () => ({ application: 'mikka-thread', workspaceId: actor.workspaceId, runId, operationId: machine.operationId })
  let candidate: { id: string; providerId: string } | null = null
  const execution = run.agentDefinition?.projectExecution
  if ((st.selectEnvironmentSnapshot || machine.environmentSnapshotId) && execution?.environment && execution.repositoryClone === 'start') {
    const { readyEnvironmentSnapshot } = await import('../project-resources/environment-snapshots')
    candidate = await (provider.selectEnvironmentSnapshot ?? readyEnvironmentSnapshot)({
      workspaceId: actor.workspaceId, userId: actor.userId, environmentId: execution.environment.id,
      revision: execution.environment.revision, templateId: machine.snapshotId,
    })
  }
  if (machine.environmentSnapshotId && machine.environmentSnapshotId !== candidate?.id) {
    machine = await replaceGoneSandbox(pool, runId, freshTemplate(), leaseId)
    if (!machine) throw new ComputerError(409, 'Thread provisioning cancelled')
    candidate = null
  }
  let started: Sandbox | undefined
  if (candidate) {
    const reserved = await pool.query(`UPDATE thread_machines SET "environmentSnapshotId"=$3 WHERE "runId"=$1
      AND "workerLeaseId"=$2 AND "operationId"=$4 AND state<>'ended' AND "sandboxId" IS NULL RETURNING "runId"`,
    [runId, leaseId, candidate.id, machine.operationId])
    if (!reserved.rowCount) throw new ComputerError(409, 'Thread provisioning cancelled')
    machine.environmentSnapshotId = candidate.id
    try {
      started = await threadLifecycleProvider.createFromSnapshot(candidate.providerId, machine.operationId, metadata(), actor.userId, machine.snapshotId)
    } catch (error) {
      if (!isE2bSnapshotUnusable(error)) throw error
      if (!await e2bSnapshotFallbackSafe(pool, actor.userId, machine.operationId)) throw error
      const cacheKind = cloudTemplateOrigin(machine.snapshotId)?.kind
      if (execution?.environment && (cacheKind === 'claude' || cacheKind === 'codex')) {
        const { rebuildMissingEnvironmentSnapshot } = await import('../project-resources/environment-snapshots')
        // boundary-fallback: scheduling environment snapshot rebuild is advisory and must not block official template fallback
        await rebuildMissingEnvironmentSnapshot(actor.userId, {
          workspaceId: actor.workspaceId, environmentId: execution.environment.id, templateKind: cacheKind,
        }, candidate.id, execution.environment.revision).catch(() => undefined)
      }
      machine = await replaceGoneSandbox(pool, runId, freshTemplate(), leaseId)
      // error-cause: the 409 reports a lost provisioning lease during the template fallback.
      if (!machine) throw new ComputerError(409, 'Thread provisioning cancelled')
    }
  }
  if (!started && execution?.environment) {
    const { beginTaskEnvironmentPreparation } = await import('../project-resources/cloudflare-environment-snapshot')
    st.preparingEnvironment = await beginTaskEnvironmentPreparation(pool, actor, runId, 'e2b')
  }
  started ??= await provider.create(machine.snapshotId, machine.operationId, metadata(), actor.userId)
  return { sandbox: started, machine }
}

export async function acquireAndRecordSandbox(
  st: ProvisionState,
  run: any,
  machine: ThreadMachineRecord,
  repositoryTask: boolean,
  priorSource: Awaited<ReturnType<typeof previousTaskComputeSource>>,
  requiresPortableSource: boolean,
  freshTemplate: () => string,
) {
  const { pool, client, actor, runId, leaseId, provider, queries } = st
  if (st.exactQuestionMachine) {
    st.refreshPhase = st.timings.next('provider_state')
    const state = provider.state ? await provider.state(machine.sandboxId!, actor.userId, st.refreshBudget)
      : (await withE2BErrors(actor.userId, false, async () => Sandbox.getInfo(machine.sandboxId!, { ...await e2bSandboxOptions(actor.userId, machine.sandboxId!), ...runtimeRequestOptions(st.refreshBudget), ...(st.refreshBudget ? { retries: 0 } : {}) }))).state
    if (state !== 'running' && state !== 'paused') throw new ComputerError(409, 'Original question machine unavailable')
    if (state === 'running' && machine.state === 'running' && !st.refreshRuntime) {
      await pool.query('UPDATE thread_machines SET "workerLeaseId"=NULL,"workerLeaseUntil"=NULL WHERE "runId"=$1 AND "workerLeaseId"=$2', [runId, leaseId])
      return { early: { runId, state: 'running' } as ThreadMachineActionResult }
    }
  }
  st.refreshPhase = st.timings.next('connect')
  const connected = machine.sandboxId ? await provider.connect(machine.sandboxId, actor.workspaceId, st.refreshBudget).catch((error: unknown) => {
    if (sandboxGone(error)) return null
    throw error
  }) : null
  if (st.exactQuestionMachine && (!connected || connected.sandboxId !== machine.sandboxId)) throw new ComputerError(409, 'Original question machine unavailable')
  if (st.refreshRuntime && !connected) throw new ComputerError(409, 'Original task machine unavailable')
  if (connected && !st.refreshRuntime && !st.exactQuestionMachine && machine.snapshotState === 'ready')
    await pool.query(`UPDATE thread_machines SET "snapshotState"='failed' WHERE "runId"=$1 AND "sandboxId"=$2 AND "snapshotState"='ready' AND state<>'ended'`, [runId, machine.sandboxId])
  const pendingPortableRestore = machine.lifecycle?.portableWorkspaceRestorePending === true
  if ((!connected || pendingPortableRestore) && !st.refreshRuntime && !st.exactQuestionMachine && !run.retryOf && !run.questionContinuation && repositoryTask && run.issueId
    && (!run.agentDefinition?.readOnly || requiresPortableSource || pendingPortableRestore) && portableTaskArchiveEnabled()) {
    const { rows: [last] } = await drizzle(client).execute<{ state: string; runId: string; epoch: string | null; operationId: string | null }>(sql`
      SELECT m.lifecycle->>'portableWorkspaceCapture' AS state, m."runId",
        m.lifecycle->>'portableWorkspaceSourceEpoch' AS epoch, m.lifecycle->>'portableWorkspaceSourceOperationId' AS "operationId"
      FROM thread_machines m JOIN ${agentRuns} r ON r.id=m."runId" AND r."userId"=m."ownerId"
      JOIN device_repos repo ON repo.id=m."repoId" AND repo."userId"=m."ownerId"
      WHERE m."ownerId"=${actor.userId} AND m."workspaceId"=${actor.workspaceId} AND m."issueId"=${run.issueId} AND repo."repoPath"=${run.repoPath}
        AND ${taskWorkspaceArchiveSource(sql`${run.continuesRunId}`, sql`${run.thread_id}`, sql`${run.threadRelation === 'fork' ? run.parentRunId : null}`)}
        AND m.lifecycle ? 'portableWorkspaceCapture' ORDER BY r."createdAt" DESC, r.id DESC LIMIT 1`)
    if (last?.state === 'pending' || last?.state === 'writing') throw new ComputerError(409, 'Latest task workspace archive is incomplete')
    if (last) st.portableTransfer.archive = await loadTaskWorkspaceArchive(client, { ownerId: actor.userId, workspaceId: actor.workspaceId, issueId: run.issueId, repositoryKey: run.repoPath }, last.runId, AbortSignal.timeout(120_000))
    const source = st.portableTransfer.archive?.source
    if (last?.state === 'ready' && (source ? source.epoch !== Number(last.epoch) || source.operationId !== last.operationId : run.threadRelation !== 'fork'))
      throw new ComputerError(409, 'Latest task workspace archive is unavailable')
  }
  const portableWorkspace = st.portableTransfer.archive
  if (requiresPortableSource && !connected && (portableWorkspace ? portableWorkspace.source.runId !== priorSource!.runId : run.threadRelation !== 'fork'))
    throw new TaskWorkspaceArchiveUnavailable()
  if (pendingPortableRestore && !portableWorkspace) throw new ComputerError(409, 'Pending task workspace restore is unavailable')
  const restoreCandidate = !portableWorkspace && machine.snapshotId !== hostedSnapshot && !st.refreshRuntime && !st.exactQuestionMachine && threadSnapshotsEnabled() &&
    machine.snapshotState === 'ready' && Boolean(machine.filesystemSnapshotId) && (machine.sandboxId ? !connected : ['restore', 'error'].includes(machine.state))
  let restored: Awaited<ReturnType<typeof restoreThreadMachineFromSnapshotImpl>> = null
  if (restoreCandidate) {
    st.refreshDeadline = Date.now() + 240_000; st.refreshBudget = budgetUntil(st.refreshDeadline)
    const restoreTemplate = freshTemplate()
    const restoreKind = cloudTemplateOrigin(restoreTemplate)?.kind ?? (run.remoteUrl ? (run.runHarness === 'claude_code' ? 'claude' : 'codex') : 'desktop')
    restored = await restoreThreadMachineFromSnapshotImpl(pool, actor, runId, leaseId, { sandboxId: machine.sandboxId ?? null, kind: restoreKind }, restoreTemplate, provider, queries)
  }
  if (st.retainedSandboxId && portableWorkspace) st.retainedSandboxId = undefined
  if (st.retainedSandboxId && (!connected || connected.sandboxId !== st.retainedSandboxId) && !restored) throw new ComputerError(409, 'Retained task machine unavailable')
  if (machine.sandboxId && !connected && !restored) {
    machine = await replaceGoneSandbox(pool, runId, freshTemplate(), leaseId)
    if (!machine) throw new ComputerError(409, 'Thread provisioning cancelled')
  }
  if (restored) machine = restored.machine
  const fresh = !connected && !restored && !machine.sandboxId && !machine.deviceId
  let sandbox = restored?.sandbox ?? connected
  if (!sandbox) {
    const created = await createFromEnvironmentOrTemplate(st, run, machine, freshTemplate)
    sandbox = created.sandbox; machine = created.machine
  }
  const anonymousFreshMachine = fresh && !machine.environmentSnapshotId && ['claude', 'codex'].includes(cloudTemplateOrigin(machine.snapshotId)?.kind ?? '')
  st.refreshPhase = st.timings.next('record_sandbox')
  if (!await st.recordSandbox(sandbox.sandboxId, leaseId, Boolean(portableWorkspace))) {
    if (!machine.sandboxId && await st.recordCancelled(sandbox.sandboxId, machine.operationId)) {
      await provider.kill(sandbox.sandboxId, actor.userId)
      await settleE2BAwakeInterval(actor.userId, sandbox.sandboxId)
      await recordCancelledThreadSessionEnd(pool, { runId, ownerId: actor.userId, workspaceId: actor.workspaceId, sandboxId: sandbox.sandboxId, operationId: machine.operationId })
    }
    throw new ComputerError(409, 'Thread provisioning cancelled')
  }
  if (restored) {
    machine.sandboxId = sandbox.sandboxId; st.retainedSandboxId = sandbox.sandboxId
    await pool.query(`UPDATE thread_machines SET "snapshotState"='failed' WHERE "runId"=$1 AND "sandboxId"=$2 AND state<>'ended'`, [runId, sandbox.sandboxId])
  }
  st.refreshPhase = st.timings.next('post_connect_admission')
  await client.query('BEGIN')
  await applyTxBudget(client, st.refreshBudget)
  await lockPolicyAndQuestions(st, { recovery: Boolean(st.unclaimedQuestionRecovery) })
  const again = (await client.query(queries.postConnectRun, [runId, actor.userId])).rows[0]
  if (st.exactQuestionMachine && again?.stopRequestedAt) throw new ComputerError(409, 'Thread stopped')
  if (st.retainedSandboxId && !st.refreshRuntime && (again?.status !== 'queued' || again.stopRequestedAt)) throw new ComputerError(409, 'Retained task runtime is no longer queued')
  if (again?.status === 'queued' && again.stopRequestedAt) await abortStoppedQueuedRun(st, machine.operationId)
  await client.query('COMMIT')
  if (portableWorkspace) {
    const receipt = await stageE2BTaskWorkspace(sandbox, runId, portableWorkspace, AbortSignal.timeout(120_000))
    const staged = await client.query(`UPDATE thread_machines SET lifecycle=(lifecycle-'portableWorkspaceRestorePending')||jsonb_build_object('portableWorkspaceRestore',$5::jsonb)
      WHERE "runId"=$1 AND "workerLeaseId"=$2 AND "operationId"=$3 AND "sandboxId"=$4 AND state<>'ended'`,
    [runId, leaseId, machine.operationId, sandbox.sandboxId, JSON.stringify(receipt)])
    if (!staged.rowCount) throw new ComputerError(409, 'Portable task workspace provisioning changed')
  }
  if (!machine.sandboxId && !repositoryTask && threadMachineTemplateKind(machine) && run.repoPath === botWorkspacePath(run.runtimeBotId))
    await initializeBotWorkspace(sandbox, run.runtimeBotId)
  return { early: undefined, sandbox, machine, anonymousFreshMachine }
}
