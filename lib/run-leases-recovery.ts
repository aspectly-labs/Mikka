import 'server-only'
import { machineOwnedRetryPredicate } from './tenant-data/thread-bindings'
import { and, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm'
import { CodedError, logCodedError } from '@mikka/protocol/coded-error'
import { DAEMON_PROTOCOL_VERSION } from '@mikka/protocol/daemon'
import { subscriptionPreflightSchema } from '@mikka/protocol/harness'
import { daemonTestMode, repositoryBindingMatches } from '@mikka/protocol/repository'
import type { RunReport } from '@mikka/protocol/run'
import { runtimeEnv } from '@/lib/env/server'
import { cloudComputerRunsEnabled } from '@/lib/cloud-computer-flag'
import { ensureDeviceRepository } from '@/lib/device-repositories'
import { wakeCoordinatorAfterCommit } from '@/lib/coordinator/wake-after-commit'
import { db, pool } from '@/lib/db'
import { agentRuns, agents, deviceRepos, devices, issues } from '@/lib/db/schema'
import { recordCoordinatorEvent } from '@/lib/coordinator-event-store'
import { runFinishedEvent, runRetriedEvent } from '@/lib/coordinator-events'
import { wakeCoordinator } from '@/lib/coordinator/wake'
import { revokeRunTokens } from '@/lib/mcp/worker'
import { stopRecordingsAfter } from '@/lib/captures/run-end'
import { LEASED_RUN_STATUSES, MAX_RUN_ATTEMPTS, pickTakeover, retryNote, type TakeoverCandidate } from '@/lib/run-retry'
import { tiptapToText } from '@/lib/tiptap-text'
import { afterRunEnded } from '@/lib/run-completion-effects'
import { notifyDeviceWork } from '@/lib/device-gateway-notify'
import { deviceSessionOpen } from '@/lib/device-presence'
import { resolveRunOrigin } from '@/lib/run-origin'
import messages from '@/messages/zh-CN.json'
import { runListChanged } from './live/lists'
import { runChanged } from './live/panels'
import { ownE2BKeySql } from './secrets/e2b-owner-sql'
import { readmitLostLocalRun, type AdmittedTakeover, type CloudRecoverySource } from './run-repository-retry'
import { serverRunFailure } from './run-failure-details'
import { withRunWorkspace } from './run-completion'
import { withProjectResourceLease } from './project-resources/store'
import { assertRunProjectResources } from './project-resources/run-lease'

export type LeaseRun = typeof agentRuns.$inferSelect
export type CloudTarget = {
  botId: string
  workspaceId: string
  harness: 'codex' | 'claude_code'
  agentId: string
  repoId: string
  deviceId: string
  remoteUrl: string
}

/** A watchdog may end an expired execution without gaining permission to start
 * its successor. Hold WS/member/resources before any retry APP transaction. */
export async function withRetryProjectResources<T>(run: LeaseRun, work: () => Promise<T>) {
  return withRunWorkspace(run.userId, run.workspaceId, () => withProjectResourceLease(run.userId, run.workspaceId!, async () => {
    await assertRunProjectResources(pool, run)
    return work()
  }))
}

export async function endResourceRefusedRecovery(run: LeaseRun, now: Date, queued: boolean, code: string) {
  const ended = await endRun(run.id, queued ? ['queued'] : LEASED_RUN_STATUSES, {
    status: 'failed', error: `Recovery requires unchanged, currently authorized project resources (${code}). No continuation was created.`,
  }, now, !queued)
  if (ended) await announceEnd({ ...run, status: 'failed' })
}

/**
 * Another online machine of the owner with the execution harness and
 * 参与调度 on. The target clones the same remote. Admitted local tasks
 * use the target Agent and retain original provenance through retryOf.
 */
export async function takeoverTarget(
  run: { id: string; userId: string; agentId: string; deviceId: string | null; deviceRepoId: string | null; agentDefinition?: LeaseRun['agentDefinition'] },
): Promise<(TakeoverCandidate & { deviceRepoId: string; agentId: string }) | null> {
  if (!run.deviceRepoId) return null
  const [repo] = await db.select({ remoteUrl: deviceRepos.remoteUrl, repoPath: deviceRepos.repoPath }).from(deviceRepos).where(eq(deviceRepos.id, run.deviceRepoId)).limit(1)
  const [agent] = await db.select({ harness: agents.harness }).from(agents).where(eq(agents.id, run.agentId)).limit(1)
  if (!repo?.remoteUrl || !agent || !repositoryBindingMatches(repo.repoPath, repo.remoteUrl, { allowFile: daemonTestMode(runtimeEnv()) })) return null
  const bound = await db.execute(sql`select 1 from computer_run_bindings where "runId"=${run.id} and "ownerId"=${run.userId}`)
  // A repository-only cloud task can use normal local admission after its
  // exact old sandbox is parked. Desktop work still needs a cloud runtime.
  if (bound.rows.length) {
    if (!run.agentDefinition?.repositoryAdmission || run.agentDefinition.allowLocalRecovery !== true) return null
    const factory = await db.execute(sql`select 1 from factory_attempts a join factory_tasks t on t.id=a."taskId"
      where a."runId"=${run.id} and t."userId"=${run.userId} limit 1`)
    if (!factory.rows.length) return null
  }
  // Only online devices with 参与调度 on (enabled, decision 2026-11-02-1400); servers first.
  const available = await db.select({ deviceId: devices.id, harnesses: devices.harnesses, deviceType: devices.deviceType })
    .from(devices)
    .where(and(eq(devices.ownerId, run.userId), eq(devices.enabled, true), eq(devices.kind, 'local'), isNull(devices.removedAt), sql`${devices.protocolVersion} >= ${DAEMON_PROTOCOL_VERSION}`, deviceSessionOpen))
    .orderBy(desc(devices.sessionOpenedAt))
  let candidates = available.sort((a, b) => Number(b.deviceType === 'server') - Number(a.deviceType === 'server'))
  const harness = run.agentDefinition?.harness ?? agent.harness
  // A fresh local admission needs B's real registered Agent; the old Agent
  // remains provenance through retryOf, not a forged Agent/device pairing.
  const registered = run.agentDefinition?.repositoryAdmission && candidates.length
    ? await db.select({ id: agents.id, deviceId: agents.deviceId }).from(agents).where(and(eq(agents.userId, run.userId), eq(agents.harness, agent.harness), inArray(agents.deviceId, candidates.map(candidate => candidate.deviceId)))).orderBy(agents.id)
    : []
  if (run.agentDefinition?.repositoryAdmission) candidates = candidates.filter(candidate => registered.some(item => item.deviceId === candidate.deviceId))
  const target = pickTakeover(run.agentDefinition?.subscription ? candidates.filter(candidate => candidate.harnesses.some(info => info.harness === harness && info.subscriptionBroker && !info.subscriptionPreflight)) : candidates, { remoteUrl: repo.remoteUrl, harness, lostDeviceId: run.deviceId })
  if (!target) return null
  const targetRepo = await ensureDeviceRepository(run.userId, target.deviceId, repo.remoteUrl)
  return { ...target, deviceRepoId: targetRepo.id, agentId: registered.find(item => item.deviceId === target.deviceId)?.id ?? run.agentId }
}

/** Both an expired execution and a queued retry that lost B need a new
 * device-bound receipt. Never mutate an admitted queued run's placement. */
export async function recoverAdmittedRun(run: LeaseRun, target: AdmittedTakeover, now: Date, queued = false, cloudSource?: CloudRecoverySource) {
  const result = await readmitLostLocalRun(run, target, now, queued, cloudSource)
  if (result.retried) {
    stopRecordingsAfter([run.id])
    await afterRunEnded(run.userId, run.id)
    notifyDeviceWork(target.deviceId)
  } else if (result.blocked) {
    const ended = await endRun(run.id, queued ? ['queued'] : LEASED_RUN_STATUSES, { status: 'failed', error: result.blocked }, now, !queued, await noMachineCard())
    if (ended) await announceEnd({ ...run, status: 'failed' })
  }
}

/** The person's own E2B cloud for a lost run: their own E2B key and the run's own bot's cloud runtime (never another bot's). */
export async function cloudTarget(run: LeaseRun): Promise<CloudTarget | null> {
  if (!cloudComputerRunsEnabled()) return null
  if (run.agentDefinition?.repositoryAdmission || !run.deviceRepoId || !run.botId) return null
  const [repo] = await db.select({ remoteUrl: deviceRepos.remoteUrl }).from(deviceRepos).where(eq(deviceRepos.id, run.deviceRepoId)).limit(1)
  if (!repo?.remoteUrl) return null
  const harness = run.agentDefinition?.harness ?? null
  const { rows: [row] } = await pool.query(`SELECT r."botId",r."workspaceId",r.harness,r."agentId",r."repoId",a."deviceId" FROM bot_cloud_runtimes r
      JOIN agents a ON a.id=r."agentId" AND a."userId"=r."ownerId"
      WHERE r."ownerId"=$1 AND r."botId"=$2 AND a."deviceId" IS NOT NULL AND ${ownE2BKeySql('r."ownerId"')}
      ORDER BY (r.harness=$3) DESC NULLS LAST LIMIT 1`, [run.userId, run.botId, harness])
  return row ? { ...row, remoteUrl: repo.remoteUrl } : null
}

/** The lost run's own model when the cloud runs its Agent; else 优先使用的模型's first cloud entry for that harness. */
async function cloudRetryModel(run: LeaseRun, cloud: CloudTarget) {
  const { chooseCloudRunModel } = await import('@/lib/computer/run-model')
  if (run.agentDefinition?.harness === cloud.harness && run.agentDefinition?.model) {
    return {
      model: run.agentDefinition.model,
      ...(run.agentDefinition.modelDispatch ? { modelDispatch: structuredClone(run.agentDefinition.modelDispatch) } : {}),
      ...(run.agentDefinition.policyCeiling ? { policyCeiling: structuredClone(run.agentDefinition.policyCeiling) } : {}),
    }
  }
  const chosen = await chooseCloudRunModel(pool, { ownerId: run.userId, workspaceId: cloud.workspaceId, botId: run.botId }, cloud.agentId, cloud.harness)
  if ('error' in chosen) throw new Error('No cloud model')
  return { ...chosen, ...(run.agentDefinition?.policyCeiling ? { policyCeiling: structuredClone(run.agentDefinition.policyCeiling) } : {}) }
}

/**
 * Queues the lost run again on the person's own E2B cloud through the normal
 * cloud queue, then starts its thread machine. When the cloud refuses, the
 * run's retry ends with the card instead.
 */
export async function moveToCloud(
  run: LeaseRun,
  cloud: CloudTarget,
  attempt: number,
  now: Date,
  startMachine: (actor: { userId: string; workspaceId: string }, runId: string) => Promise<unknown>,
  handoff = '',
) {
  const actor = { userId: run.userId, workspaceId: cloud.workspaceId }
  try {
    const [issue] = run.issueId ? await db.select({ title: issues.title, content: issues.content }).from(issues).where(eq(issues.id, run.issueId)).limit(1) : []
    if (!issue || !run.issueId) throw new Error('Issue unavailable')
    const { queueCloudRun } = await import('@/lib/computer/queue-run')
    const repo = await ensureDeviceRepository(run.userId, cloud.deviceId, cloud.remoteUrl)
    const followUpControl = run.agentDefinition?.followUpControl
    const { runId } = await queueCloudRun(pool, actor, {
      botId: cloud.botId, issueId: run.issueId, agentId: cloud.agentId, deviceRepoId: repo.id, title: issue.title, body: tiptapToText(issue.content),
      // Moving the lost run to the cloud keeps its entry; a legacy run keeps
      // the host's automatic recovery as its origin rather than guessing 'web'.
      ...resolveRunOrigin({ sourceRun: run, defaultOrigin: 'automation' }),
      ...(followUpControl?.kind === 'plan' ? { followUpControl } : {}),
      executionNote: (followUpControl?.kind === 'plan' ? followUpControl.task : retryNote(attempt)) + handoff,
      withoutBot: run.botId === null, idempotencyKey: `retry:${run.id}`, threadRunId: run.id, ...await cloudRetryModel(run, cloud),
    })
    await db.update(agentRuns).set({ retryOf: run.id, attempt, updatedAt: now }).where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, run.userId)))
    await recordCoordinatorEvent(db, runRetriedEvent(run, { runId, attempt, maxAttempts: MAX_RUN_ATTEMPTS, movedTo: { kind: 'cloud' } }))
    await startMachine(actor, runId)
  } catch {
    // The cloud refused before a retry existed: the lost run already ended, so tell the person what they can do.
    await recordCoordinatorEvent(db, { ...runFinishedEvent({ ...run, status: 'failed', stopReason: 'device_lost', report: null }), payload: { status: 'failed', stopReason: 'device_lost', runKind: run.kind, summary: null, noMachine: await noMachineCard() } })
    // boundary-fallback: coordinator wake is non-blocking after lost-run failure event is persisted
    await wakeCoordinator(run.userId).catch(() => undefined)
  }
}

/** The card of what the person can do when no machine can continue a run. */
export async function noMachineCard() {
  return (await import('@/lib/rule-dispatch')).machineUnavailableCard()
}

/** A terminal state change can find its old completion event already stored.
 * Register its owner wake on the same transaction: a new event uses the same
 * commit key, and a real rollback discards both registrations. */
export async function recordTerminalEvent(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], event: ReturnType<typeof runFinishedEvent>) {
  await recordCoordinatorEvent(tx, event)
  wakeCoordinatorAfterCommit(tx, event.userId)
}

/** Ends a run that is still in one of `from`; false when something else ended it first. */
export async function endRun(runId: string, from: readonly LeaseRun['status'][], end: { status: 'failed' | 'stopped'; error: string | null }, now: Date, expiredLease = false, noMachine?: unknown): Promise<boolean> {
  return db.transaction(async tx => {
    // Transfer and registration lock the run first. Read the placement in
    // a fresh statement after that lock wait, before settling an offline retry.
    if (from.includes('queued')) {
      await tx.select({ id: agentRuns.id }).from(agentRuns).where(eq(agentRuns.id, runId)).for('update')
    }
    const [ended] = await tx.update(agentRuns)
      .set({ status: end.status, pauseReason: null, resumeStatus: null, stopReason: 'device_lost', failureDetails: end.status === 'failed' ? serverRunFailure(runId, now) : null, error: end.error, finishedAt: now, updatedAt: now })
      .where(and(eq(agentRuns.id, runId), inArray(agentRuns.status, [...from]), isNull(agentRuns.deletedAt),
        from.includes('queued') ? sql`NOT ${machineOwnedRetryPredicate}` : undefined,
        end.status === 'failed' ? isNull(agentRuns.stopRequestedAt) : undefined,
        expiredLease ? lt(agentRuns.leaseExpiresAt, now) : undefined))
      .returning()
    if (!ended) return false
    // A worker ending after this commit cannot lose the failure notification.
    const event = runFinishedEvent({ ...ended, stopReason: 'device_lost', report: null })
    await recordTerminalEvent(tx, noMachine ? { ...event, payload: { ...event.payload, noMachine } } : event)
    return true
  })
}

/** Same as a completion from the daemon: tokens off, and the Coordinator hears it. A failure lands in 等你. */
export async function announceEnd(run: LeaseRun & { status: 'failed' | 'stopped' }) {
  await revokeRunTokens(run.id)
  stopRecordingsAfter([run.id])
  await afterRunEnded(run.userId, run.id)
}

/** A queued subscription must not wait forever after its device loses the
 * broker. Read the current report under lock: a stale claim snapshot cannot
 * fail a device that already recovered. A claim, stop or newer assignment wins. */
export async function failQueuedSubscriptionRuntime(
  runId: string,
  deviceId: string,
  userId: string,
  expected: { harness: 'codex' | 'claude_code'; bindingId: string },
  now = new Date(),
): Promise<boolean> {
  const ended = await db.transaction(async tx => {
    const [device] = await tx.select().from(devices).where(and(eq(devices.id, deviceId), eq(devices.ownerId, userId), eq(devices.kind, 'local'), eq(devices.enabled, true), isNull(devices.removedAt))).for('update')
    if (!device) return null
    const info = device.harnesses.find(item => item.harness === expected.harness)
    if (info?.installed && info.toolApproval && info.subscriptionBroker && !info.subscriptionPreflight) return null
    const detail = subscriptionPreflightSchema.safeParse(info?.subscriptionPreflight).data ?? (!info?.installed ? 'cli_missing' : 'adapter_start_failed')
    const error = new CodedError('subscription_local_runtime_unavailable', { detail })
    const summary = messages.RunErrors.subscription_local_runtime_unavailable[detail ?? 'default']
    const report: RunReport = { summary, filesChanged: [], verify: { status: 'not_run' }, openQuestions: [], nextStep: null }
    const [run] = await tx.update(agentRuns).set({ status: 'failed', pauseReason: null, resumeStatus: null, stopReason: 'error', error: error.message,
      report, failureDetails: serverRunFailure(runId, now, error), finishedAt: now, updatedAt: now })
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.deviceId, deviceId), eq(agentRuns.userId, userId), eq(agentRuns.status, 'queued'),
        isNull(agentRuns.startedAt), isNull(agentRuns.sessionId), isNull(agentRuns.stopRequestedAt), isNull(agentRuns.deletedAt), or(isNull(agentRuns.leaseExpiresAt), lt(agentRuns.leaseExpiresAt, now)),
        sql`EXISTS (SELECT 1 FROM agents a WHERE a.id=${agentRuns.agentId} AND a."userId"=${userId}
          AND coalesce(${agentRuns.agentDefinition}->>'harness',a.harness)=${expected.harness})`,
        // Current snapshots pin their subscription; legacy snapshots are null
        // and the authenticated claim supplied their resolved binding above.
        sql`(${agentRuns.agentDefinition} IS NULL OR (${agentRuns.agentDefinition}->'apiKey' IS NULL
          AND ${agentRuns.agentDefinition}->'subscription'->>'bindingId'=${expected.bindingId}))`))
      .returning()
    if (!run) return null
    await recordTerminalEvent(tx, runFinishedEvent({ ...run, stopReason: 'error', report }))
    await runListChanged(tx, run.id)
    await runChanged(tx, run.id)
    return { run, error }
  })
  if (!ended) return false
  logCodedError(ended.error, { runId, harness: expected.harness })
  await announceEnd({ ...ended.run, status: 'failed' })
  return true
}

/**
 * A queued run whose device's daemon is too old to claim it ends now, so the Bot
 * says the device needs an update instead of the run waiting for a lease that never comes.
 */
export async function failRunForDaemonUpgrade(runId: string, deviceId: string, userId: string, now = new Date()): Promise<boolean> {
  const ended = await db.transaction(async tx => {
    const [run] = await tx.update(agentRuns)
      .set({ status: 'failed', pauseReason: null, resumeStatus: null, stopReason: 'error', failureDetails: serverRunFailure(runId, now), error: DAEMON_UPGRADE_REQUIRED, finishedAt: now, updatedAt: now })
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.deviceId, deviceId), eq(agentRuns.userId, userId), eq(agentRuns.status, 'queued'), isNull(agentRuns.stopRequestedAt), isNull(agentRuns.deletedAt)))
      .returning()
    if (!run) return null
    const event = runFinishedEvent({ ...run, stopReason: 'error', report: null })
    await recordTerminalEvent(tx, { ...event, payload: { ...event.payload, daemonUpgradeRequired: true } })
    return run
  })
  if (!ended) return false
  await announceEnd({ ...ended, status: 'failed' })
  return true
}

/** The run error a too-old daemon leaves (lib/coordinator/context.ts tells the person to update). */
export const DAEMON_UPGRADE_REQUIRED = 'Mikka on this device needs an update.'
