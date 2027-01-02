import 'server-only'
import { randomUUID } from 'node:crypto'
import { Sandbox } from 'e2b'
import { readEnv } from '@/lib/env/server'
import { ComputerError } from '@/lib/computer/store'
import { cloudTemplateOrigin } from '@/lib/cloud-template-models'
import { withE2BErrors } from '@/lib/secrets/e2b-runtime'
import { switchOfficialWorkerRelease, runtimeRequestOptions } from '@/lib/computer/official-runtime'
import { taskActivityChanged } from '../factory/activity-live'
import type { PausedPlanner } from '../factory/approved-spec-handoff'
import { isTimestampLive, type ThreadMachineActionResult, type ThreadMachineRecord } from './machine-types'
import {
  assertTaskMachineAvailable, e2bSandboxOptions, FactoryHandoffClosed,
  RetainedTaskMachineUnavailable, sandboxGone, THREAD_MACHINE_SQL,
} from './thread-machines'
import { replaceGoneSandbox } from './thread-machine-snapshots'
import { adoptStandaloneMachine, adoptTaskMachine } from './thread-machine-handoff'
import type { ProvisionContext } from './thread-machine-bootstrap'

export async function validateExactQuestionMachine(st: ProvisionContext, run: any, machine: ThreadMachineRecord | undefined): Promise<ThreadMachineActionResult | null> {
  st.refreshPhase = st.timings.next('question_machine')
  const continuation = run.questionContinuation
  if (!continuation?.requireSessionResume || typeof continuation.requiredSandboxId !== 'string' ||
    !machine?.sandboxId || machine.sandboxId !== continuation.requiredSandboxId ||
    machine.ownerId !== st.actor.userId || machine.workspaceId !== st.actor.workspaceId ||
    machine.deviceId !== run.deviceId || machine.repoId !== run.deviceRepoId || machine.issueId !== run.issueId ||
    machine.botId !== run.runtimeBotId) throw new ComputerError(409, 'Original question machine unavailable')
  if (st.refreshRuntime && (run.status !== 'failed' || (run.sessionId !== continuation.originSessionId &&
    !(run.sessionId === null && st.unclaimedQuestionRecovery)))) throw new ComputerError(409, 'Original question machine unavailable')
  st.refreshPhase = st.timings.next('question_source')
  const source = await THREAD_MACHINE_SQL.questionSource(st.client, {
    questionId: continuation.questionId, userId: st.actor.userId, runId: st.runId,
    originRunId: continuation.originRunId, originSessionId: continuation.originSessionId,
    agentId: run.agentId, deviceId: run.deviceId, deviceRepoId: run.deviceRepoId,
    workspaceId: st.actor.workspaceId, botId: run.runtimeBotId, issueId: run.issueId,
    snapshotId: machine.snapshotId, refreshRuntime: st.refreshRuntime,
  })
  if (!source.rowCount) throw new ComputerError(409, 'Original question machine unavailable')
  st.refreshPhase = st.timings.next('question_machine')
  // A live worker may have claimed between answer commit and this wake.
  // Its lease, credentials and native process must remain untouched.
  if (['preparing', 'running', 'waiting_input'].includes(run.status) && isTimestampLive(run.leaseExpiresAt)) {
    await st.client.query('COMMIT')
    return { runId: st.runId, state: 'running' }
  }
  if (isTimestampLive(machine.workerLeaseUntil)) throw new ComputerError(409, 'Thread provisioning in progress')
  return null
}

export async function checkExistingRunningMachine(
  st: ProvisionContext,
  run: { startedAt?: Date | null; sessionId?: string | null; worktreePath?: string | null; continuesRunId?: string | null; retryOf?: string | null },
  machine: ThreadMachineRecord,
  freshTemplate: () => string,
): Promise<{ early?: ThreadMachineActionResult; machine: ThreadMachineRecord }> {
  st.refreshPhase = st.timings.next('provider_state')
  const base = await e2bSandboxOptions(st.actor.userId, machine.sandboxId!)
  const state = await withE2BErrors(st.actor.userId, false, () => Sandbox.getInfo(machine.sandboxId!, { ...base, ...runtimeRequestOptions(st.refreshBudget), ...(st.refreshBudget ? { retries: 0 } : {}) })).catch((error: unknown) => {
    if (sandboxGone(error)) return null
    throw error
  })
  st.refreshPhase = st.timings.next('admission')
  if (!state) {
    // Only an unclaimed sandbox that never executed work may be silently replaced.
    const neverUsed = !machine.deviceId && !run.startedAt && !run.sessionId && !run.worktreePath && !run.continuesRunId && !run.retryOf
    if (neverUsed) return { machine: await replaceGoneSandbox(st.client, st.runId, freshTemplate()) }
    await st.client.query(`UPDATE thread_machines SET "computeSeconds"="computeSeconds"+GREATEST(0,EXTRACT(EPOCH FROM (clock_timestamp()-"runningSince")))::bigint,"runningSince"=NULL,state='error' WHERE "runId"=$1`, [st.runId])
    machine.state = 'error'
    st.retainedSandboxId = machine.sandboxId ?? undefined
    return { machine }
  }
  if (state.state !== 'paused' && !st.refreshRuntime) {
    const current = await st.provider.connect(machine.sandboxId!, st.actor.workspaceId)
    if ((await current.files.read('/opt/mikka/worker-source-sha', { user: 'root' })).trim() !== readEnv('MIKKA_CLOUD_WORKER_SHA'))
      throw new ComputerError(409, 'Worker version mismatch; refresh the idle task runtime')
    await switchOfficialWorkerRelease(current, { sourceCommit: readEnv('MIKKA_CLOUD_WORKER_SOURCE_COMMIT') ?? '', workerSha: readEnv('MIKKA_CLOUD_WORKER_SHA') ?? '', previousSha: readEnv('MIKKA_CLOUD_WORKER_SHA') ?? '' }, { deviceId: machine.deviceId ?? '', workspaceId: st.actor.workspaceId, operationId: st.leaseId }, 'verify')
    await st.client.query('COMMIT')
    return { early: { runId: st.runId, state: 'running' }, machine }
  }
  // The provider paused this sandbox on its own timeout. E2B stops billing
  // at pause, so persist the end of the running interval before resuming.
  await st.client.query(`UPDATE thread_machines SET "computeSeconds"="computeSeconds"+GREATEST(0,EXTRACT(EPOCH FROM (clock_timestamp()-"runningSince")))::bigint,"runningSince"=NULL,state='paused' WHERE "runId"=$1 AND "runningSince" IS NOT NULL`, [st.runId])
  taskActivityChanged(st.client, st.runId)
  machine.state = 'paused'
  return { machine }
}

export async function adoptOrAllocateThreadMachine(
  st: ProvisionContext,
  run: any,
  opts: {
    targetKind: 'desktop' | 'claude' | 'codex' | null
    standaloneSource: string | false | null | undefined
    requiresPortableSource: boolean
    checkPlacement: boolean
    machineSize: 'small' | 'medium' | 'large' | undefined
    planner: PausedPlanner | undefined
    repositoryTask: boolean
    freshTemplate: () => string
  },
): Promise<ThreadMachineRecord> {
  const { client, actor, runId } = st
  const sideRoot = run.threadRelation === 'side' && !run.retryOf && !run.continuesRunId
  let adopted
  if (opts.standaloneSource) {
    if (!opts.targetKind || sideRoot) throw new RetainedTaskMachineUnavailable()
    adopted = await adoptStandaloneMachine(client, actor, runId, run.runtimeBotId, opts.standaloneSource)
  } else if (!sideRoot && !opts.requiresPortableSource && run.issueId && opts.targetKind) {
    adopted = await adoptTaskMachine(client, actor, runId, run, opts.targetKind, opts.checkPlacement && !run.continuesRunId ? opts.machineSize : undefined)
  }
  if (adopted) {
    st.retainedSandboxId = adopted.sandboxId
    return adopted
  }
  if (opts.planner) throw new FactoryHandoffClosed()
  if (run.issueId) await assertTaskMachineAvailable(client, actor, run.issueId, runId)
  const template = opts.freshTemplate()
  st.selectEnvironmentSnapshot = opts.repositoryTask
  return (await client.query<ThreadMachineRecord>(`INSERT INTO thread_machines ("runId","workspaceId","ownerId","botId","issueId","snapshotId","operationId",state,"templateKind")
    VALUES ($1,$2,$3,$4,$5,$6,$7,'starting',$8) ON CONFLICT ("runId") DO UPDATE SET
    "snapshotId"=EXCLUDED."snapshotId","templateKind"=EXCLUDED."templateKind","issueId"=EXCLUDED."issueId",
    "operationId"=EXCLUDED."operationId","environmentSnapshotId"=NULL RETURNING *`,
  [runId, actor.workspaceId, actor.userId, run.runtimeBotId, run.issueId ?? null, template, randomUUID(), cloudTemplateOrigin(template)?.kind ?? null])).rows[0]
}
