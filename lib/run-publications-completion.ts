import 'server-only'
import { syncDirectTurn } from './factory/direct-turn-store'
import type { PoolClient } from 'pg'
import { and, eq, isNull, or, sql, type SQL } from 'drizzle-orm'
import { runStateForStop } from '@mikka/protocol/daemon'
import { reachesReview, runReport, runSafePoint, type RunCompleteRequest, type RunReport } from '@mikka/protocol/run'
import { db, pool, withDatabaseClient, withDatabaseTransaction } from '@/lib/db'
import { agentRuns, devices, deviceTokens, issues, issueVersions, runPublications, runTokens, type RunStatus } from '@/lib/db/schema'
import { pullRequestSchema, readIssueMetadata, withIssueMetadata } from '@/lib/issue-metadata'
import { systemActor } from '@/lib/activity-actor'
import { advancesTo, reviewableRun } from '@/lib/task-status-advance'
import { scheduleThreadTitle } from '@/lib/thread-title-schedule'
import { recordCoordinatorEvent } from '@/lib/coordinator-event-store'
import { runFinishedEvent } from '@/lib/coordinator-events'
import { publicationGate } from '@/lib/run-publication-policy'
import { readRuntimeSettings } from '@/lib/settings/runtime'
import { PublicationError, type PublicationErrorCode, type PublishedPullRequest } from '@/lib/github/run-pull-request'
import { eveEventSubscriptionsEnabled } from './eve/integration-events'
import { isCurrentFactoryDeliverable } from './factory/execution-kind'
import { settleThreadTurn } from './factory/thread-turn'
import { readAgentDefinitionFactoryOutcome } from './factory/execution-envelope'
import { UNFINISHED_RUN_STATUSES } from './agent-run-statuses'
import { issueListChanged, runListChanged } from './live/lists'
import { runChanged } from './live/panels'
import { withProjectResourceLease } from './project-resources/store'
import { mayCompleteIssue, withRunWorkspace } from './run-completion'
import { lockSkillScope } from './self-improvement/registry'
import {
  lockFactoryCompletionTasks,
  prepareRunCompletionEffects,
  reconcileFactoryAfterCompletion,
  settleRunCompletionEffects,
  wakeThreadDelivery,
} from './run-completion-effects'
import { completionFailureDetails } from './run-failure-details'
import { launchProviderContinuation, pendingProviderFallback, providerCompletion, recoverProviderFailure } from './run-provider-fallback'
import type { QuotaPlan } from './run-quota'
import { turnFiles } from './thread-turn-patch'
import { readStandaloneCompletion, standaloneRunBound } from './tenant-data/thread-bindings'
import { hasGoalCompletionReceipt, type GoalDeviceClaim } from './thread-goal-completion'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Run = typeof agentRuns.$inferSelect
type Publication = typeof runPublications.$inferSelect
type CloudQuota = { run: Run; plan: QuotaPlan | null; resetsAt: string | null }

const TERMINAL_PUBLICATIONS = ['published', 'blocked', 'skipped']

export function reportOf(run: Run): RunReport | null {
  const parsed = runReport.safeParse(run.report)
  return parsed.success ? parsed.data : null
}

/** Both completion and publication lock this task before the execution row. */
export async function finishResult(
  tx: Transaction,
  run: Run,
  task: typeof issues.$inferSelect | undefined,
  publication?: { pullRequest?: PublishedPullRequest | null; errorCode?: PublicationErrorCode | null; branch?: string | null },
  attachPullRequest = true,
  expectedScopeVersion?: number | null,
) {
  const report = reportOf(run)
  let review: { id: string; scopeVersion: number } | null = null
  const accessible = task && (expectedScopeVersion === undefined || task.scopeVersion === expectedScopeVersion) && await mayCompleteIssue(task, run.userId, run.workspaceId)
  if (run.issueId && !accessible && attachPullRequest && publication?.pullRequest) throw new PublicationError('issue_unavailable')
  const pr = publication?.pullRequest ? pullRequestSchema.parse(publication.pullRequest) : null
  if (task && accessible) {
    let content = task.content
    if (pr && attachPullRequest) {
      const metadata = readIssueMetadata(task.content)
      const found = metadata.pullRequests.some(existing => existing.url.replace(/\/$/, '') === pr.url)
      // A PR opened: the conversation is named again from what it delivered, while its title is a generated one.
      if (!found) scheduleThreadTitle(tx, run.id, run.userId, 'pull_opened')
      if (!found && metadata.pullRequests.length >= 10) throw new PublicationError('pull_request_limit')
      const pullRequests = found ? metadata.pullRequests.map(existing => existing.url.replace(/\/$/, '') === pr.url ? pr : existing) : [...metadata.pullRequests, pr]
      content = withIssueMetadata(task.content, { ...metadata, pullRequests })
    }
    // 评审中 only as a step forward (never from 已完成, 已取消 or 重复), and never over a status the person set after
    // this run was asked for (lib/task-status-advance.ts).
    const reaches = !report?.awaitingCi && run.status === 'succeeded' && run.stopReason === 'submitted' && reachesReview('submitted', report ?? undefined) && advancesTo(task.status, 'review')
    const status = reaches && readAgentDefinitionFactoryOutcome(run.agentDefinition) !== 'answer'
      && (await tx.execute(reviewableRun(run))).rowCount ? 'review' : task.status
    if (status !== task.status || (content !== task.content && JSON.stringify(content) !== JSON.stringify(task.content))) {
      const [saved] = await tx.update(issues).set({ content, status, revision: task.revision + 1, updatedAt: new Date() }).where(eq(issues.id, task.id)).returning()
      await tx.insert(issueVersions).values({ id: crypto.randomUUID(), issueId: saved.id, userId: saved.userId, revision: saved.revision, title: saved.title, content: saved.content, status: saved.status, priority: saved.priority, ...systemActor('run-result') })
      await issueListChanged(tx, saved.id)
      if (saved.status === 'review') review = { id: saved.id, scopeVersion: saved.scopeVersion }
    }
  }
  // A used-up quota has its own event (lib/run-quota.ts): switched to a key, or paused.
  if (run.stopReason !== 'quota_exhausted' && run.stopReason !== 'provider_failure') {
    await recordCoordinatorEvent(tx, runFinishedEvent({
      ...run,
      stopReason: run.stopReason ?? 'error',
      report,
      publication: pr ? { ...publication, pullRequest: pr } : publication,
    }))
  }
  return review
}

async function normalizeSupersededStopReason(
  client: PoolClient,
  run: Run,
  completion: RunCompleteRequest,
  factoryBound: boolean,
): Promise<RunCompleteRequest> {
  // A replacement fences the old lease and sends Stop in the same epoch.
  // The daemon can receive the heartbeat revocation first. Only an actual
  // owner-epoch receipt for this cancelled attempt explains that loss.
  if (!factoryBound || !run.stopRequestedAt || completion.stopReason !== 'device_lost') return completion
  const superseded = await client.query(`SELECT 1 FROM factory_attempts a
    JOIN factory_tasks t ON t.id=a."taskId"
    JOIN factory_events e ON e."taskId"=t.id AND e.request->>'kind'='request_epoch'
      AND e.request->>'sourceEventId'=a.output->>'supersededBy'
    WHERE a."runId"=$1 AND a.status='cancelled' AND t."userId"=$2 AND t."workspaceId"=$3 AND t."issueId"=$4
      AND e.request->'supersededRunIds' ? $1::text
      AND ($5::uuid IS NULL OR EXISTS (SELECT 1 FROM device_tokens d WHERE d.id=$5 AND d."userId"=$2 AND d."revokedAt" IS NULL))
      AND NOT EXISTS (SELECT 1 FROM device_credential_revocations v WHERE v."tokenId"=$5 AND v."ownerId"=$2)
    LIMIT 1`, [run.id, run.userId, run.workspaceId, run.issueId, run.deviceTokenId])
  return superseded.rowCount ? { ...completion, stopReason: 'cancelled' } : completion
}

async function resolveCompletedStatus(
  client: PoolClient,
  userId: string,
  runId: string,
  run: Run,
  completion: RunCompleteRequest,
  report: RunReport | undefined,
  publication: Publication | undefined,
  factoryBound: boolean,
  paused: boolean,
  standalone: boolean,
): Promise<RunStatus> {
  let status: RunStatus = paused ? 'paused' : runStateForStop(completion.stopReason)
  if (completion.stopReason === 'turn_ended' && !run.stopRequestedAt && standalone)
    return report?.verify.status === 'failed' ? 'failed' : 'succeeded'
  // A read-only run reports; it has nothing to publish, like a plan.
  if (completion.stopReason === 'submitted' && run.kind !== 'plan' && !run.agentDefinition?.readOnly) {
    if (report?.verify.status === 'failed') return 'failed'
    if (report?.verify.status !== 'passed' && !(standalone && report?.verify.status === 'not_run')) {
      // Match the host's claim purpose. A desktop delivery has no repository
      // build or publication; its independent checks still gate acceptance.
      if (!factoryBound || !await isCurrentFactoryDeliverable(client, userId, runId)) {
        const gate = publicationGate({ stopReason: completion.stopReason, kind: run.kind, report: report ?? null, assignment: publication ?? null })
        if (gate.state !== 'pending') status = 'stopped'
      }
    }
  }
  return status
}

async function applyFirstRunCompletion(
  tx: Transaction,
  client: PoolClient,
  args: {
    userId: string
    runId: string
    run: Run
    deviceKind: string
    publication: Publication | undefined
    completion: RunCompleteRequest
    factoryBound: boolean
    standalone?: Awaited<ReturnType<typeof readStandaloneCompletion>>
  },
): Promise<{ run: Run; wakeDevice?: string | null; quotaCloud?: CloudQuota } | null> {
  const { userId, runId, deviceKind, publication, factoryBound } = args
  let completion = await normalizeSupersededStopReason(client, args.run, args.completion, factoryBound)
  completion = providerCompletion(args.run, completion)
  if (!await hasGoalCompletionReceipt(tx, args.run, completion.stopReason)) return null
  // A used-up subscription quota goes on with the person's key or pauses (lib/run-quota.ts);
  // a run that was not on a subscription has no quota to switch from, so it is an error.
  const quota = completion.stopReason === 'quota_exhausted' ? await (await import('./run-quota')).planQuotaExhausted(client, args.run) : undefined
  if (quota === null) completion = { ...completion, stopReason: 'error' }
  const paused = Boolean(quota && (!quota.key || quota.cloud || quota.resourceRefusal))
  const resetsAt = completion.report?.resetsAt ?? null
  const prepared = await prepareRunCompletionEffects(client, args.run, completion)
  const report = prepared ? { ...prepared } : undefined
  if (report?.awaitingCi) {
    const { rows: [watch] } = await client.query(`SELECT 1 FROM eve_thread_pr_bindings b
      WHERE b.generation=$1 AND b.owner_id=$2 AND b.workspace_id=$3 AND b.issue_id=$4
        AND b.bot_id=$5 AND b.remote_key=$6 AND b.branch=$7 AND b.head_sha=$8
        AND b.subscriptions IS NOT NULL AND b.stopped_at IS NULL`,
    [report.awaitingCi, userId, args.run.workspaceId, args.run.issueId, args.run.botId, publication?.remoteKey ?? null,
      report.publish?.branch ?? null, report.publish?.commit ?? null])
    if (!watch || completion.stopReason !== 'submitted' || report.verify.status === 'failed') {
      delete report.awaitingCi
      completion = { ...completion, stopReason: 'error' }
    }
  }
  const status = await resolveCompletedStatus(client, userId, runId, args.run, completion, report, publication, factoryBound, paused, !!args.standalone)
  const files = args.standalone && report && status === 'succeeded'
    ? turnFiles(args.standalone.turnSummary, report.filesChanged) : undefined
  if (files && report) report.filesChanged = files.filesChanged
  // Only the host writes preview metadata and outcome, including for internal callers.
  const persistedReport = report && {
    ...report,
    turnSummary: files?.turnSummary,
    // Only issue-backed dispatch can choose the next provider. A direct Thread
    // pins its model and machine and can continue on the user's next message.
    modelFallback: args.run.issueId && report.providerFailure && completion.stopReason === 'provider_failure' && !args.run.agentDefinition?.codexGoal
      ? pendingProviderFallback(args.run, report.providerFailure) : undefined,
    factoryOutcome: args.standalone && status === 'succeeded'
      ? settleThreadTurn(args.run, report, args.standalone.hasArtifact) : undefined,
  }
  // A paused run holds no lease, so it is never reclaimed as lost; it is not finished yet.
  // A tombstone stays restorable as the original attempt: never write a
  // terminal result after deleteThread (prepareRunPublication already refuses).
  const [run] = await tx.update(agentRuns).set({
    status, pauseReason: paused ? 'quota_exhausted' : null, resumeStatus: null, stopReason: completion.stopReason, report: persistedReport ?? null,
    failureDetails: completionFailureDetails(completion, runId, { status, stopRequested: Boolean(args.run.stopRequestedAt), sensitiveText: [args.run.prompt, args.run.agentDefinition?.instructions ?? ''] }),
    ...(quota ? { quotaResetsAt: resetsAt ? new Date(resetsAt) : null } : {}),
    ...(paused || completion.report?.safePoint?.session === 'not_started' ||
      (!args.run.issueId && args.run.threadId && report?.safePoint?.session === 'exited') ? { leaseExpiresAt: null } : {}),
    finishedAt: paused ? null : sql`clock_timestamp()`, updatedAt: new Date(),
  }).where(and(eq(agentRuns.id, runId), isNull(agentRuns.deletedAt))).returning()
  if (!run) return null
  if (!run.issueId && run.threadId) await syncDirectTurn(client, runId, userId)
  // The daemon's first terminal completion has a report even when PR publication is still pending.
  if (run.finishedAt) scheduleThreadTitle(tx, runId, userId, 'first_run_ended')
  await runListChanged(tx, runId)
  await runChanged(tx, runId)
  await tx.update(runTokens).set({ revokedAt: new Date() }).where(and(eq(runTokens.runId, runId), isNull(runTokens.revokedAt)))
  await settleRunCompletionEffects(client, run, completion.stopReason, factoryBound, completion.report)
  let wakeDevice: string | null | undefined = deviceKind === 'local' ? run.deviceId : undefined
  let quotaCloud: CloudQuota | undefined
  if (quota) {
    const settled = await (await import('./run-quota')).settleQuotaExhausted(tx, run, quota, resetsAt, client)
    if (settled.cloud) quotaCloud = { run, plan: quota, resetsAt }
    if (settled.deviceId) wakeDevice = settled.deviceId
  }
  return { run, wakeDevice, quotaCloud }
}

/** Called with the run locked, before any late outcome can be rewritten to cancelled. */
async function acceptsPrelaunchStop(tx: Transaction, client: PoolClient, run: Run, completion: RunCompleteRequest,
  claim: GoalDeviceClaim | undefined, cloud: boolean) {
  const point = runSafePoint.safeParse(completion.report?.safePoint)
  if (!point.success || point.data.session !== 'not_started' || completion.stopReason !== 'cancelled' ||
    completion.report?.awaitingCi || run.status !== 'preparing' || !run.startedAt || !run.stopRequestedAt ||
    run.sessionId !== null || run.questionContinuation || run.agentDefinition?.codexGoal ||
    (point.data.workspace === 'absent' && run.worktreePath !== null) ||
    !run.deviceId || !run.threadId || !run.workspaceId || run.issueId !== null ||
    !claim || !run.deviceTokenId || claim.tokenId !== run.deviceTokenId ||
    ((cloud || claim.scopeDeviceId) && claim.scopeDeviceId !== run.deviceId) ||
    ((cloud || claim.scopeWorkspaceId) && claim.scopeWorkspaceId !== run.workspaceId) ||
    !run.leaseExpiresAt || run.leaseExpiresAt.getTime() <= Date.now()) return false
  const unexpired = sql`${deviceTokens.expiresAt} > clock_timestamp()`
  const [credential] = await tx.select({ id: deviceTokens.id }).from(deviceTokens)
    .innerJoin(devices, and(eq(devices.id, run.deviceId), eq(devices.ownerId, run.userId),
      eq(devices.enabled, true), isNull(devices.removedAt)))
    .where(and(eq(deviceTokens.id, run.deviceTokenId), eq(deviceTokens.userId, run.userId), isNull(deviceTokens.revokedAt),
      cloud ? and(unexpired, eq(deviceTokens.boundDeviceId, run.deviceId), eq(deviceTokens.boundWorkspaceId, run.workspaceId))
        : and(or(isNull(deviceTokens.expiresAt), unexpired), isNull(deviceTokens.boundDeviceId), isNull(deviceTokens.boundWorkspaceId))))
    .for('share')
  return Boolean(credential) && await standaloneRunBound(client, run.userId, run.workspaceId, run.id, true) === run.threadId
}

type RejectedClaim = Pick<Run, 'attempt' | 'claimRequeues' | 'workspaceId'> & { deviceId: string; leaseExpiresAt?: string }
type Completion = {
  userId: string
  runId: string
  completion: RunCompleteRequest
  owner: SQL
  deviceGoalClaim?: GoalDeviceClaim
  rejectedClaim?: RejectedClaim
}

async function runCompletionInTransaction(tx: Transaction, client: PoolClient, args: Completion & {
  workspaceId: string
  onWakeDevice: (deviceId: string | null | undefined) => void
}) {
  const { userId, runId, workspaceId, owner, deviceGoalClaim, rejectedClaim, onWakeDevice } = args
  let { completion } = args
  // Factory writers take task -> issue -> skill scope -> run; retirement
  // takes issue -> run. Read hints choose locks only; recheck all bindings
  // and authorization after locking, including dedicated-device scope.
  const [hint] = await tx.select({ issueId: agentRuns.issueId, deviceRepoId: agentRuns.deviceRepoId }).from(agentRuns).innerJoin(devices, eq(devices.id, agentRuns.deviceId)).where(owner).limit(1)
  if (!hint) return null
  const factoryBound = await lockFactoryCompletionTasks(client, userId, runId)
  const [issue] = hint.issueId ? await tx.select().from(issues).where(eq(issues.id, hint.issueId)).for('update') : []
  if (hint.issueId && hint.deviceRepoId) await lockSkillScope(client, userId, hint.issueId, hint.deviceRepoId)
  const [owned] = await tx.select({ run: agentRuns, deviceKind: devices.kind }).from(agentRuns).innerJoin(devices, eq(devices.id, agentRuns.deviceId))
    .where(owner).for('update', { of: agentRuns })
  if (!owned || owned.run.workspaceId !== workspaceId || owned.run.issueId !== hint.issueId || owned.run.deviceRepoId !== hint.deviceRepoId) return null
  let run = owned.run
  // A delayed admission failure must not complete a different claim, even on the same device.
  if (rejectedClaim && (run.workspaceId !== rejectedClaim.workspaceId || run.stopRequestedAt || (rejectedClaim.leaseExpiresAt
    ? run.status !== 'preparing' || run.leaseExpiresAt?.toISOString() !== rejectedClaim.leaseExpiresAt
    : run.status !== 'queued' || run.attempt !== rejectedClaim.attempt || run.claimRequeues !== rejectedClaim.claimRequeues))) return null
  if (run.agentDefinition?.codexGoal && deviceGoalClaim && (run.deviceTokenId !== deviceGoalClaim.tokenId ||
    deviceGoalClaim.scopeWorkspaceId && run.workspaceId !== deviceGoalClaim.scopeWorkspaceId)) return null
  // A run paused on its quota has completed already; a replay does not end it again.
  const firstCompletion = UNFINISHED_RUN_STATUSES.some(status => status === run.status) && !(run.status === 'paused' && run.pauseReason === 'quota_exhausted')
  if (firstCompletion && run.agentDefinition?.codexGoal && deviceGoalClaim &&
    (!run.leaseExpiresAt || run.leaseExpiresAt.getTime() <= Date.now() ||
      run.stopRequestedAt && completion.stopReason !== 'cancelled' && completion.stopReason !== 'device_lost')) return null
  if (run.issueId && (!issue || !await mayCompleteIssue(issue, run.userId, run.workspaceId))) {
    // Retirement already ended this run and revoked its credentials. Accept
    // the outbox replay without writing a result, event or publication.
    return firstCompletion ? null : { userId, issueId: null, publicationPending: false, review: null }
  }
  const [publication] = await tx.select().from(runPublications).where(and(eq(runPublications.runId, runId), eq(runPublications.userId, userId))).for('update')
  let quotaCloud: CloudQuota | undefined
  if (firstCompletion) {
    const prelaunch = completion.report?.safePoint?.session === 'not_started'
    if (prelaunch && !await acceptsPrelaunchStop(tx, client, run, completion, deviceGoalClaim, owned.deviceKind === 'cloud')) return null
    // The stop committed under this same run lock. Keep the exit evidence,
    // but do not turn a late result into success or a new quota attempt.
    const point = runSafePoint.safeParse(completion.report?.safePoint)
    const checkpointAt = point.success && point.data.checkpoint === 'ready' ? point.data.checkpointTakenAt ?? null : null
    const standalone = completion.stopReason === 'submitted' || completion.stopReason === 'turn_ended' ||
      (run.stopRequestedAt && completion.stopReason === 'quota_exhausted') ? await readStandaloneCompletion(tx, run, checkpointAt) : undefined
    if (run.stopRequestedAt && standalone) completion = { ...completion, stopReason: 'cancelled' }
    const applied = await applyFirstRunCompletion(tx, client, { userId, runId, run, deviceKind: owned.deviceKind, publication, completion, factoryBound, standalone })
    if (!applied) return null
    run = applied.run
    quotaCloud = applied.quotaCloud
    if (applied.wakeDevice !== undefined) onWakeDevice(applied.wakeDevice)
  } else if (run.status === 'failed' && run.stopReason === 'quota_exhausted' && completion.stopReason === run.stopReason &&
    !run.stopRequestedAt && run.issueId && owned.deviceKind === 'cloud') {
    // A replay can only finish the already committed cloud child's startup.
    quotaCloud = { run, plan: null, resetsAt: null }
  }
  const providerRunId = run.issueId && run.stopReason === 'provider_failure' ? run.id : undefined
  // A lease-expired/explicitly stopped run cannot be resurrected by a late completion.
  if (!publication) {
    const review = firstCompletion ? await finishResult(tx, run, issue) : null
    return { userId, issueId: run.issueId, publicationPending: false, review, quotaCloud, providerRunId }
  }
  if (publication.status === 'assigned') {
    const autoOpen = eveEventSubscriptionsEnabled() || !run.workspaceId || (await readRuntimeSettings(tx, ['prAutoOpen'], { userId, workspaceId: run.workspaceId })).prAutoOpen.value
    const gate = publicationGate({ autoOpen, stopReason: run.stopReason, kind: run.kind, report: reportOf(run), assignment: publication })
    await tx.update(runPublications).set({ status: gate.state, errorCode: gate.state === 'blocked' ? gate.error : null, updatedAt: new Date() }).where(eq(runPublications.runId, runId))
    const review = gate.state !== 'pending' ? await finishResult(tx, run, issue, { errorCode: gate.state === 'blocked' ? gate.error : null, branch: publication.branch }, true, publication.scopeVersion) : null
    return { userId, issueId: run.issueId, publicationPending: gate.state === 'pending', review, quotaCloud, providerRunId }
  }
  return { userId, issueId: run.issueId, publicationPending: !TERMINAL_PUBLICATIONS.includes(publication.status), review: null, quotaCloud, providerRunId }
}

async function completionTransaction(input: Completion) {
  const { userId, owner } = input
  const [stored] = await db.select({ workspaceId: agentRuns.workspaceId }).from(agentRuns)
    .innerJoin(devices, eq(devices.id, agentRuns.deviceId)).where(owner).limit(1)
  if (!stored?.workspaceId) return null
  const workspaceId = stored.workspaceId
  return withRunWorkspace(userId, workspaceId, () => withProjectResourceLease(userId, workspaceId, async () => {
    const client = await pool.connect()
    let wakeDevice: string | null | undefined
    let committed = false
    try {
      const result = await withDatabaseClient(client, () => db.transaction(tx => withDatabaseTransaction(tx, () =>
        runCompletionInTransaction(tx, client, {
          ...input,
          workspaceId,
          onWakeDevice: id => { wakeDevice = id },
        }),
      )))
      committed = true
      return result
    } finally {
      client.release()
      if (committed && wakeDevice) (await import('./device-gateway-notify')).notifyDeviceWork(wakeDevice)
    }
  }))
}

/**
 * Accept the first report and revoke worker credentials atomically. A replay
 * uses that frozen report even if a daemon sends different data afterward.
 */
export async function persistRunCompletion(
  userId: string,
  runId: string,
  completion: RunCompleteRequest,
  scope?: string | null | RejectedClaim,
  deviceGoalClaim?: GoalDeviceClaim,
) {
  const rejectedClaim = scope && typeof scope === 'object' ? scope : undefined
  const deviceId = typeof scope === 'string' ? scope : rejectedClaim?.deviceId
  const owner = and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId), eq(devices.ownerId, userId),
    isNull(agentRuns.deletedAt), deviceId ? eq(devices.id, deviceId) : undefined)!
  // An undelivered claim cannot own a recording. A later, delivered run may already be recording.
  if (!rejectedClaim) await (await import('./captures/run-end')).finishOwnedRunRecordings(userId, runId, deviceId, deviceGoalClaim)
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await completionTransaction({ userId, runId, completion, owner, deviceGoalClaim, rejectedClaim })
      // After commit: a paused cloud run goes on with its key through the cloud queue.
      if (result?.quotaCloud) await (await import('./run-quota')).continueCloudQuotaRun(result.quotaCloud.run, result.quotaCloud.plan, result.quotaCloud.resetsAt)
      // A committed provider failure changes models before Factory evaluates
      // the result, so it never spends the task's code repair budget. Replays
      // resume this idempotent step after a process interruption.
      const continuation = result?.providerRunId ? await recoverProviderFailure(pool, userId, result.providerRunId) : null
      // After commit: hand the completed run to Factory review (BE-9).
      if (result) {
        await reconcileFactoryAfterCompletion(pool, userId, runId)
        await wakeThreadDelivery(userId, runId)
      }
      await launchProviderContinuation(userId, continuation)
      return result
    } catch (error) {
      const cause = error instanceof Error && error.cause ? error.cause : error
      const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : null
      if (attempt >= 2 || (code !== '40P01' && code !== '40001')) throw error
    }
  }
}
