import 'server-only'
import { killSandboxWithRetry } from './sandbox-kill-custody'
import { Sandbox } from 'e2b'
import { drizzle } from 'drizzle-orm/node-postgres'
import { sql } from 'drizzle-orm'
import { agentRuns } from '../db/schema'
import { previousTaskComputeSource, taskMachineContinuationSource } from './task-compute-provider'
import { e2bSnapshotFallbackSafe } from './e2b-compute-billing'
import { botWorkspacePath, initializeBotWorkspace } from '@/lib/computer/bot-workspace'
import { ComputerError, TaskWorkspaceArchiveUnavailable } from '@/lib/computer/store'
import { cloudTemplateOrigin, threadMachineTemplateKind } from '@/lib/cloud-template-models'
import { withE2BErrors } from '@/lib/secrets/e2b-runtime'
import { runtimeRequestOptions, bootstrapOfficialInstance, isOfficialE2BTemplate } from '@/lib/computer/official-runtime'
import { threadLifecycleProvider, threadSnapshotsEnabled } from './thread-lifecycle-provider'
import { hostedSnapshot } from './sponsored-task'
import { loadTaskWorkspaceArchive, portableTaskArchiveEnabled } from './task-workspace-archive-store'
import { recordCancelledThreadSessionEnd } from './thread-machine-sessions'
import { isE2bSnapshotUnusable, type ThreadMachineActionResult, type ThreadMachineRecord } from './machine-types'
import {
  applyTxBudget, budgetUntil, e2bSandboxOptions, recordCancelledSandbox, recordThreadSandbox,
  sandboxGone, THREAD_MACHINE_SQL,
} from './thread-machines'
import { replaceGoneSandbox, restoreThreadMachineFromSnapshot } from './thread-machine-snapshots'
import { abortStoppedQueuedRun, lockPolicyAndQuestions, type ProvisionContext } from './thread-machine-bootstrap'
import { bestEffortCleanup } from '@/lib/primitives/cleanup'

// A late allocation can be a cancelled creation, a superseded operation,
// or the current operation observed by a different worker. Only the first
// two may be retired. The retry queue retains any unsettled provider bill.
async function retireUnclaimedSandbox(st: ProvisionContext, machine: ThreadMachineRecord, sandboxId: string) {
  const { pool, actor, runId, provider } = st
  const { operationId } = machine
  const cancelled = !machine.sandboxId && await recordCancelledSandbox(pool, runId, sandboxId, operationId)
  if (!cancelled) {
    const current = (await pool.query<{ operationId: string }>(`SELECT "operationId" FROM thread_machines
      WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3`, [runId, actor.userId, actor.workspaceId])).rows[0]
    if (current?.operationId === operationId) return
  }
  const killed = await killSandboxWithRetry(pool, actor.userId, sandboxId, async (ownerId, id) => {
    const keyId = await provider.kill(id, ownerId, cancelled ? undefined : { teardown: true })
    return typeof keyId === 'string' ? keyId : undefined
  })
  if (!cancelled || !killed.acknowledged) return
  await recordCancelledThreadSessionEnd(pool, { runId, ownerId: actor.userId, workspaceId: actor.workspaceId, sandboxId, operationId })
  if (st.standalone) await pool.query(`UPDATE thread_machines SET "sandboxId"=NULL,"workerLeaseUntil"=NULL,"lifecycleAt"=NULL,
    lifecycle=(COALESCE(lifecycle,'{}'::jsonb)-'reconcileId'-'reconcileUntil')||'{"phase":"retired"}'::jsonb
    WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "operationId"=$4 AND "sandboxId"=$5
      AND state='ended' AND "workerLeaseId" IS NULL AND lifecycle->>'phase' IN ('retired','retire_requested')`,
  [runId, actor.userId, actor.workspaceId, operationId, sandboxId])
}

async function createFromEnvironmentOrTemplate(
  st: ProvisionContext,
  run: any,
  machine: ThreadMachineRecord,
  freshTemplate: () => string,
): Promise<{ sandbox: Sandbox; machine: ThreadMachineRecord }> {
  const { pool, actor, runId, leaseId, provider } = st
  const metadata = () => ({ application: 'mikka-thread', workspaceId: actor.workspaceId, runId, operationId: machine.operationId })
  let candidate: { id: string; providerId: string } | null = null
  const execution = run.agentDefinition?.projectExecution
  // An Environment snapshot can contain checkouts excluded by this thread.
  if ((st.selectEnvironmentSnapshot || machine.environmentSnapshotId) && execution?.environment && !execution.environment.threadScoped && execution.repositoryClone === 'start') {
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
        const env = execution.environment
        const kind = cacheKind
        const { rebuildMissingEnvironmentSnapshot } = await import('../project-resources/environment-snapshots')
        await bestEffortCleanup(
          'cloud-computer.sandbox.rebuildEnvSnapshot',
          () => rebuildMissingEnvironmentSnapshot(actor.userId, {
            workspaceId: actor.workspaceId, environmentId: env.id, templateKind: kind,
          }, candidate.id, env.revision),
          { runId, environmentId: env.id },
        )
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

async function loadPortableWorkspaceIfNeeded(st: ProvisionContext, run: any) {
  const { client, actor } = st
  const { rows: [last] } = await drizzle(client).execute<{ state: string; runId: string; epoch: string | null; operationId: string | null }>(sql`
    SELECT m.lifecycle->>'portableWorkspaceCapture' AS state, m."runId",
      m.lifecycle->>'portableWorkspaceSourceEpoch' AS epoch, m.lifecycle->>'portableWorkspaceSourceOperationId' AS "operationId"
    FROM thread_machines m JOIN ${agentRuns} r ON r.id=m."runId" AND r."userId"=m."ownerId"
    JOIN device_repos repo ON repo.id=m."repoId" AND repo."userId"=m."ownerId"
    WHERE m."ownerId"=${actor.userId} AND m."workspaceId"=${actor.workspaceId} AND m."issueId"=${run.issueId} AND repo."repoPath"=${run.repoPath}
      AND ${taskMachineContinuationSource(sql`${run.continuesRunId}`, sql`${run.thread_id}`)}
      AND m.lifecycle ? 'portableWorkspaceCapture' ORDER BY r."createdAt" DESC, r.id DESC LIMIT 1`)
  if (last?.state === 'pending' || last?.state === 'writing') throw new ComputerError(409, 'Latest task workspace archive is incomplete')
  if (last) st.portableTransfer.archive = await loadTaskWorkspaceArchive(client, { ownerId: actor.userId, workspaceId: actor.workspaceId, issueId: run.issueId, repositoryKey: run.repoPath }, last.runId, AbortSignal.timeout(120_000))
  const source = st.portableTransfer.archive?.source
  if (last?.state === 'ready' && (!source || source.epoch !== Number(last.epoch) || source.operationId !== last.operationId))
    throw new ComputerError(409, 'Latest task workspace archive is unavailable')
}

export async function acquireAndRecordSandbox(
  st: ProvisionContext,
  run: any,
  machine: ThreadMachineRecord,
  repositoryTask: boolean,
  priorSource: Awaited<ReturnType<typeof previousTaskComputeSource>>,
  requiresPortableSource: boolean,
  freshTemplate: () => string,
) {
  const { pool, client, actor, runId, leaseId, provider } = st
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
  if (st.reconnectAllocation && connected?.sandboxId !== machine.sandboxId)
    throw new ComputerError(409, 'Original thread machine unavailable')
  if (st.exactQuestionMachine && (!connected || connected.sandboxId !== machine.sandboxId)) throw new ComputerError(409, 'Original question machine unavailable')
  if (st.refreshRuntime && !connected) throw new ComputerError(409, 'Original task machine unavailable')
  if (connected && !st.refreshRuntime && !st.exactQuestionMachine && machine.snapshotState === 'ready')
    await pool.query(`UPDATE thread_machines SET "snapshotState"='failed' WHERE "runId"=$1 AND "sandboxId"=$2 AND "snapshotState"='ready' AND state<>'ended'`, [runId, machine.sandboxId])
  const pendingPortableRestore = machine.lifecycle?.portableWorkspaceRestorePending === true
  if ((!connected || pendingPortableRestore) && !st.refreshRuntime && !st.exactQuestionMachine && !run.retryOf && !run.questionContinuation && repositoryTask && run.issueId
    && (!run.agentDefinition?.readOnly || requiresPortableSource || pendingPortableRestore) && portableTaskArchiveEnabled()) {
    await loadPortableWorkspaceIfNeeded(st, run)
  }
  const portableWorkspace = st.portableTransfer.archive
  if (requiresPortableSource && !connected && portableWorkspace?.source.runId !== priorSource!.runId)
    throw new TaskWorkspaceArchiveUnavailable()
  if (pendingPortableRestore && !portableWorkspace) throw new ComputerError(409, 'Pending task workspace restore is unavailable')
  const restoreCandidate = !portableWorkspace && machine.snapshotId !== hostedSnapshot && !st.refreshRuntime && !st.exactQuestionMachine && threadSnapshotsEnabled() &&
    machine.snapshotState === 'ready' && Boolean(machine.filesystemSnapshotId) && (machine.sandboxId ? !connected : ['restore', 'error'].includes(machine.state))
  let restored: Awaited<ReturnType<typeof restoreThreadMachineFromSnapshot>> = null
  if (restoreCandidate) {
    st.refreshDeadline = Date.now() + 240_000
    st.refreshBudget = budgetUntil(st.refreshDeadline)
    const restoreTemplate = freshTemplate()
    const restoreKind = cloudTemplateOrigin(restoreTemplate)?.kind ?? (run.remoteUrl ? (run.runHarness === 'claude_code' ? 'claude' : 'codex') : 'desktop')
    restored = await restoreThreadMachineFromSnapshot(pool, actor, runId, leaseId, { sandboxId: machine.sandboxId ?? null, kind: restoreKind }, restoreTemplate)
  }
  if (st.retainedSandboxId && portableWorkspace) st.retainedSandboxId = undefined
  if (st.retainedSandboxId && (!connected || connected.sandboxId !== st.retainedSandboxId) && !restored) throw new ComputerError(409, 'Retained task machine unavailable')
  const sameTaskRow = (machine.issueId ?? null) === (run.issueId ?? null)
  const hadPriorWork = sameTaskRow && Boolean(run.startedAt || run.sessionId || run.worktreePath || run.continuesRunId || run.retryOf || machine.deviceId)
  const unusableSnapshot = sameTaskRow && (machine.snapshotState === 'unavailable' || Boolean(restoreCandidate && !restored))
  if (!connected && !restored) {
    if ((((machine.sandboxId || machine.deviceId || machine.state === 'restore') && hadPriorWork) || unusableSnapshot) && !portableWorkspace) {
      throw new ComputerError(409, 'Retained task machine unavailable')
    }
    if (machine.sandboxId) {
      machine = await replaceGoneSandbox(pool, runId, freshTemplate(), leaseId)
      if (!machine) throw new ComputerError(409, 'Thread provisioning cancelled')
    }
  }
  if (restored) machine = restored.machine
  const fresh = !connected && !restored && !machine.sandboxId && !machine.deviceId
  let sandbox = restored?.sandbox ?? connected
  if (!sandbox) {
    const created = await createFromEnvironmentOrTemplate(st, run, machine, freshTemplate)
    sandbox = created.sandbox
    machine = created.machine
  }
  const freshOfficialMachine = fresh && !machine.environmentSnapshotId && ['claude', 'codex'].includes(cloudTemplateOrigin(machine.snapshotId)?.kind ?? '')
  st.refreshPhase = st.timings.next('record_sandbox')
  if (!await recordThreadSandbox(pool, runId, sandbox.sandboxId, leaseId, machine.operationId, Boolean(portableWorkspace))) {
    await retireUnclaimedSandbox(st, machine, sandbox.sandboxId)
    throw new ComputerError(409, 'Thread provisioning cancelled')
  }
  if (restored) {
    machine.sandboxId = sandbox.sandboxId
    st.retainedSandboxId = sandbox.sandboxId
    await pool.query(`UPDATE thread_machines SET "snapshotState"='failed' WHERE "runId"=$1 AND "sandboxId"=$2 AND state<>'ended'`, [runId, sandbox.sandboxId])
  }
  st.refreshPhase = st.timings.next('post_connect_admission')
  await client.query('BEGIN')
  await applyTxBudget(client, st.refreshBudget)
  await lockPolicyAndQuestions(st, { recovery: Boolean(st.unclaimedQuestionRecovery) })
  const again = (await client.query(THREAD_MACHINE_SQL.postConnectRun, [runId, actor.userId])).rows[0]
  if (st.exactQuestionMachine && again?.stopRequestedAt) throw new ComputerError(409, 'Thread stopped')
  if (again?.status === 'queued' && again.stopRequestedAt) await abortStoppedQueuedRun(st, machine.operationId)
  if (st.retainedSandboxId && !st.refreshRuntime && again?.status !== 'queued') throw new ComputerError(409, 'Retained task runtime is no longer queued')
  await client.query('COMMIT')
  // A fresh bare official image recovered before registration may never have
  // received its worker. Re-run the receipt-verified installer only for that
  // narrow unbound allocation; additive images already carry a pinned worker.
  if (st.standalone && st.reconnectAllocation && !machine.environmentSnapshotId && isOfficialE2BTemplate(machine.snapshotId)) {
    st.refreshPhase = st.timings.next('bootstrap_worker')
    await bootstrapOfficialInstance(sandbox, machine.snapshotId)
  }
  if (portableWorkspace) {
    const { stageE2BTaskWorkspace } = await import('./e2b-task-workspace-archive')
    const receipt = await stageE2BTaskWorkspace(sandbox, runId, portableWorkspace, AbortSignal.timeout(120_000))
    const staged = await client.query(`UPDATE thread_machines SET lifecycle=(lifecycle-'portableWorkspaceRestorePending')||jsonb_build_object('portableWorkspaceRestore',$5::jsonb)
      WHERE "runId"=$1 AND "workerLeaseId"=$2 AND "operationId"=$3 AND "sandboxId"=$4 AND state<>'ended'`,
    [runId, leaseId, machine.operationId, sandbox.sandboxId, JSON.stringify(receipt)])
    if (!staged.rowCount) throw new ComputerError(409, 'Portable task workspace provisioning changed')
  }
  if (!st.standalone && !machine.sandboxId && !repositoryTask && threadMachineTemplateKind(machine) && run.repoPath === botWorkspacePath(run.runtimeBotId))
    await initializeBotWorkspace(sandbox, run.runtimeBotId)
  return { early: undefined, sandbox, machine, freshOfficialMachine }
}
