import 'server-only'
import type { PoolClient } from 'pg'
import { Sandbox } from 'e2b'
import { alias } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/node-postgres'
import { sql } from 'drizzle-orm'
import { agentRuns } from '../db/schema'
import { cloudStartupSpan, cloudStartupRunAttributes } from '@/lib/computer/startup-tracing'
import { e2bResourceAccount, e2bCreateAccount, bindE2BResource } from '@/lib/secrets/e2b-resource'
import { ComputerError } from '@/lib/computer/store'
import { connectComputer, connectRunningComputer, startDesktop, syncDesktopLease } from '@/lib/computer/e2b-provider'
import { cloudTemplateOrigin } from '@/lib/cloud-template-models'
import { withE2BErrors } from '@/lib/secrets/e2b-runtime'
import { bootstrapOfficialInstance, isOfficialE2BTemplate, type RuntimeBudget } from '@/lib/computer/official-runtime'
import { createPrepaidE2B, e2bCreationTimeout, verifyE2BAllocation } from './e2b-compute-billing'
import type { Actor } from './subagents'
import { e2bApiOptions, isE2bSandboxGone, isTimestampLive, type InstantValue } from './machine-types'

export type ThreadMachineSql = {
  readonly unconfirmedNativeExitSql: string
  readonly recordThreadSandbox: string
  readonly recordCancelledSandbox: string
  readonly restoreRun: string
  readonly stopQueuedRun: string
  readonly nativeHistoryCheck: string
  readonly queuedStopCandidate: string
  readonly lockQueuedStopRun: string
  readonly adoptBusyCheck: string
  readonly handoffPlacement: string
  readonly lockParkRun: string
  readonly activeReviewHold: string
  readonly questionUpgradeDetails: string
  readonly unclaimedQuestionTask: string
  readonly unclaimedQuestionDevice: string
  readonly ensureLookupRun: string
  readonly taskOwnerIssue: string
  readonly provisionRun: (refreshRuntime: boolean) => string
  readonly questionSource: string
  readonly refreshIdleDevice: string
  readonly retainedIdleDevice: string
  readonly postConnectRun: string
  readonly lockRun: string
  readonly questionUpgradeFence: string
  readonly maintenanceHeld: string
  readonly maintenanceIdle: string
  readonly lockRunWithStop: string
  readonly updateQueuedRunBinding: string
  readonly retainedFailureCleanup: string
  readonly lockEndIssue: string
  readonly lockEndRun: string
  readonly endCheckpoint: string
  readonly endStopRun: string
}

// Load the native Cloudflare transport only for an explicitly sponsored machine.
export async function releaseOwnedCloudflareTaskMachine(...args: Parameters<typeof import('../eve/cloudflare-task-bridge').releaseOwnedCloudflareTaskMachine>) {
  return (await import('../eve/cloudflare-task-bridge')).releaseOwnedCloudflareTaskMachine(...args)
}

/** Resolve the account that allocated this owner's sandbox. */
export async function e2bSandboxOptions(ownerId: string, sandboxId: string) {
  return e2bApiOptions((await e2bResourceAccount(ownerId, 'sandbox', sandboxId)).apiKey)
}

/** The provider no longer has this sandbox (deleted, expired or killed outside Mikka). */
export const sandboxGone = isE2bSandboxGone

export class TaskComputeUnavailable extends ComputerError {
  readonly retryable = true
  constructor(readonly provider: 'cloudflare' | 'e2b', cause: unknown) {
    super(503, provider === 'cloudflare' ? 'Cloudflare task machine unavailable. Retry this run.' : 'E2B task machine unavailable. Retry this run.')
    this.cause = cause
  }
}

/** A failed wake must not destroy a task's retained filesystem and sessions. */
export class RetainedTaskMachineUnavailable extends ComputerError {
  constructor() { super(503, 'Retained task machine unavailable') }
}

/** A different Run of this Task holds the machine, not another worker for this Run. */
export class TaskMachineOccupied extends ComputerError {
  constructor() { super(409, 'Thread provisioning in progress') }
}

export const isUnclaimedQueuedRun = (run: { status: string; stopRequestedAt: InstantValue; leaseExpiresAt: InstantValue }, now = Date.now()) =>
  run.status === 'queued' && !run.stopRequestedAt && !isTimestampLive(run.leaseExpiresAt, now)

export const isUnclaimedNeverStartedRun = (run: { status: string; startedAt: InstantValue; sessionId: string | null; stopRequestedAt: InstantValue; leaseExpiresAt: InstantValue }, now = Date.now()) =>
  isUnclaimedQueuedRun(run, now) && !run.startedAt && !run.sessionId

export const applyTxBudget = async (client: Pick<PoolClient, 'query'>, budget?: RuntimeBudget) => {
  if (budget) await client.query("SELECT set_config('lock_timeout',$1,true),set_config('statement_timeout',$1,true)", [`${budget(5_000)}ms`])
}

export const budgetUntil = (deadline: number): RuntimeBudget => maximumMs => {
  const remaining = Math.min(maximumMs, deadline - Date.now())
  if (remaining <= 0) throw new ComputerError(503, 'Task runtime refresh timed out')
  return remaining
}

export type FailedThreadStart = Readonly<{ userId: string; workspaceId: string; runId: string; leaseId: string }>
export type ThreadMachineFence = Readonly<{ epoch: number; sandboxId: string | null; requireClosedTask?: boolean; requireArchived?: boolean; suspendAfterStop?: boolean; revokeReview?: boolean }>

// Only this module can attest the lease that actually failed. Keep the proof
// off the original error: callers retain ComputerError semantics, and neither
// public error fields nor serialized/replayed errors can authorize cleanup.
const failedThreadStarts = new WeakMap<object, FailedThreadStart>()

export function threadMachineStartFailure(error: unknown): FailedThreadStart | null {
  return error && typeof error === 'object' ? failedThreadStarts.get(error) ?? null : null
}

export function recordFailedThreadStart(error: object, failure: FailedThreadStart) {
  failedThreadStarts.set(error, failure)
}

export const threadMachineArchiveProvider = { connectRunning: connectRunningComputer }

/** Provider calls of scoped thread operations; tests replace them, production uses E2B. */
export const threadMachineProvider: {
  prepareKill?: (ownerId: string, id: string) => Promise<(sandboxId: string) => Promise<void>>
  connect: (sandboxId: string, workspaceId: string, budget?: RuntimeBudget) => ReturnType<typeof connectComputer>
  create: (snapshotId: string, operationId: string, metadata: Record<string, string>, ownerId: string) => Promise<Sandbox>
  kill: (sandboxId: string, ownerId: string, use?: { teardown?: boolean }) => Promise<string | void>
} = {
  // Prepare the owner's key before a stop holds an APP client. The existing key
  // reader may itself need that pool (including legacy-key adoption).
  prepareKill: async (ownerId, id) => {
    const preparedOptions = await e2bSandboxOptions(ownerId, id)
    return async (sandboxId) => {
      if (sandboxId !== id) throw new ComputerError(409, 'Thread machine changed')
      await Sandbox.kill(sandboxId, preparedOptions)
    }
  },
  connect: (sandboxId, workspaceId, budget) => connectComputer(workspaceId, sandboxId, undefined, budget),
  create: async (snapshotId, operationId, metadata, ownerId) => {
    if (!cloudTemplateOrigin(snapshotId)) throw new ComputerError(409, 'Verified cloud template required')
    const attributes = metadata.runId ? cloudStartupRunAttributes(metadata.runId) : {}
    const account = await cloudStartupSpan('cloud.sandbox.credentials', attributes, () => e2bCreateAccount(ownerId, operationId))
    const timeoutMs = await e2bCreationTimeout(ownerId, account.scope, operationId, snapshotId, { workspaceId: metadata.workspaceId, runId: metadata.runId }, 15 * 60_000)
    const base = e2bApiOptions(account.apiKey)
    const sandbox = await createPrepaidE2B(ownerId, operationId, () => cloudStartupSpan('cloud.sandbox.create', attributes,
      () => withE2BErrors(ownerId, true, () => Sandbox.create(snapshotId, { ...base, retries: 0, idempotencyKey: operationId, timeoutMs,
        metadata, lifecycle: { onTimeout: 'pause', autoResume: false } }))))
    await verifyE2BAllocation(ownerId, operationId, sandbox.sandboxId, base)
    await bindE2BResource(ownerId, 'sandbox', sandbox.sandboxId, account.scope)
    if (isOfficialE2BTemplate(snapshotId)) await cloudStartupSpan('cloud.sandbox.bootstrap', attributes, () => bootstrapOfficialInstance(sandbox, snapshotId))
    return sandbox
  },
  /** `teardown`: the workspace is being deleted, so the sandbox may be shut down on the key that created it (e2bTeardownAccount); returns that key's name. */
  kill: async (sandboxId, ownerId, use = {}) => {
    if (!use.teardown) { await Sandbox.kill(sandboxId, await e2bSandboxOptions(ownerId, sandboxId)); return }
    const { e2bTeardownAccount } = await import('@/lib/secrets/e2b-resource')
    const account = await e2bTeardownAccount(ownerId, 'sandbox', sandboxId)
    await Sandbox.kill(sandboxId, e2bApiOptions(account.apiKey))
    return account.keyId
  },
}

export const threadDesktop = { startDesktop, syncDesktopLease }

export async function lockTaskMachine(tx: PoolClient, actor: Actor, issueId: string) {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`thread-task-machine:${actor.userId}:${actor.workspaceId}:${issueId}`])
}

/** Shared by the Fork queue transaction and the actual machine reservation. */
export async function assertTaskMachineAvailableImpl(tx: PoolClient, actor: Actor, issueId: string, unconfirmedNativeExitSql: string, exceptRunId?: string) {
  const run = alias(agentRuns, 'r')
  const busy = await drizzle(tx).select({ found: sql`1` }).from(sql`thread_machines m`)
    .innerJoin(run, sql`${run.id}=m."runId" AND ${run.userId}=m."ownerId"`)
    .where(sql`m."issueId"=${issueId} AND m."ownerId"=${actor.userId} AND m."workspaceId"=${actor.workspaceId}
      AND m."runId" IS DISTINCT FROM ${exceptRunId ?? null}::uuid
      AND (m.state IN ('starting','running','error') OR (m.state='paused' AND (${run.status} NOT IN ('succeeded','failed','stopped','cancelled')
        OR ${sql.raw(unconfirmedNativeExitSql)})))
      AND (m."sandboxId" IS NOT NULL OR m."workerLeaseUntil">now())`).limit(1)
  if (busy.length) throw new TaskMachineOccupied()
}
