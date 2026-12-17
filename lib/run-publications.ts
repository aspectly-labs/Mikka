import { eveEventSubscriptionsEnabled } from './eve/integration-events'
import { runChanged } from './live/panels'
import { resolveAppOrigin } from './auth-config'
import { lockFactoryPublicationEvidence, prepareFactoryPublicationEvidence } from './captures/publication'
import { factoryPullRequestText } from './captures/publication-contract'
import type { PoolClient } from 'pg'
import { completionFailureDetails } from './run-failure-details'
import { hasGoalCompletionReceipt, type GoalDeviceClaim } from './thread-goal-completion'
import { standaloneRunBound, standaloneRunBinding } from './tenant-data/thread-bindings'
import 'server-only'
import { runtimeEnv } from '@/lib/env/server'
import { isCurrentFactoryDeliverable } from './factory/execution-kind'
import { factoryThreadPullAllowed, settleFactoryThreadWork } from './factory/thread-work'
import { writeTransaction } from './operations/write-transaction'
import { issueListChanged, runListChanged } from './live/lists'
import { and, asc, eq, isNull, lte, or, sql } from 'drizzle-orm'
import { runStateForStop } from '@mikka/protocol/daemon'
import { reachesReview, runReport, runSafePoint, threadPullIdentity, type RunReport, type RunCompleteRequest } from '@mikka/protocol/run'
import { defaultRunPolicy } from '@mikka/protocol/agent-policy'
import { remoteKey, repositoryBindingMatches } from '@mikka/protocol/repository'
import { db, pool, withDatabaseClient, withDatabaseTransaction } from '@/lib/db'
import { agentRuns, deviceRepos, devices, deviceTokens, issues, issueVersions, runPublications, runTokens, type RunStatus } from '@/lib/db/schema'
import { taskIdentifiers } from '@/lib/task-identifier-server'
import { readIssueMetadata, withIssueMetadata, pullRequestSchema } from '@/lib/issue-metadata'
import { issueAttrsContent } from '@/lib/issue-summary-columns'
import { workspaceDb } from '@/lib/workspace-db'
import { systemActor } from '@/lib/activity-actor'
import { advancesTo, personChangedStatusSince } from '@/lib/task-status-advance'
import { scheduleThreadTitle } from '@/lib/thread-title-schedule'
import { recordCoordinatorEvent } from '@/lib/coordinator-event-store'
import { runFinishedEvent } from '@/lib/coordinator-events'
import { publicationBranch, publicationDraft, publicationGate } from '@/lib/run-publication-policy'
import { readRuntimeSettings } from '@/lib/settings/runtime'
import { publicationDefaults } from '@/lib/code-review/settings-storage'
import { automaticMergeReadiness } from '@/lib/code-review/auto-merge'
import { openRunPullRequest, PublicationError, type PublicationErrorCode, type PublishedPullRequest } from '@/lib/github/run-pull-request'
import { matchesRepositoryAdmission } from './repository-admission'
import { mayCompleteIssue, submittedStandalone, withRunWorkspace } from './run-completion'
import type { QuotaPlan } from './run-quota'
import { lockFactoryCompletionTasks, lockCompletionSkillScopes, prepareRunCompletionEffects, reconcileFactoryAfterCompletion, settleRunCompletionEffects, wakeThreadDelivery } from './run-completion-effects'
import { launchProviderContinuation, pendingProviderFallback, providerCompletion, recoverProviderFailure } from './run-provider-fallback'
import { withProjectResourceLease } from './project-resources/store'
import { wakeTokens, wakeWorkflowAfterCommit } from './workflow-wake'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Run = typeof agentRuns.$inferSelect
type Publication = typeof runPublications.$inferSelect
type TaskPublication = Publication & { issueId: string }
const taskPublication = (row: Publication): row is TaskPublication => row.issueId !== null
const LIVE = ['queued', 'preparing', 'running', 'paused', 'waiting_input', 'finishing']
const TERMINAL_PUBLICATIONS = ['published', 'blocked', 'skipped']
/** Where a publication workflow stops. */
const WORKFLOW_DONE = [...TERMINAL_PUBLICATIONS]
const PUBLICATION_LEASE_MS = 120_000
const MAX_ATTEMPTS = 5

function reportOf(run: Run): RunReport | null {
  const parsed = runReport.safeParse(run.report)
  return parsed.success ? parsed.data : null
}

async function withPublicationWorkspace<T>(userId: string, workspaceId: string | null, work: () => Promise<T>): Promise<T> {
  const held = await workspaceDb.transaction(async workspace => {
    await workspace.execute(sql`set local lock_timeout = '8s'`)
    return withRunWorkspace(userId, workspaceId, async () => ({ value: await work() }))
  })
  if (!held) throw new PublicationError('issue_unavailable')
  return held.value
}

/** Pin the task's branch before claiming it. */
export async function prepareRunPublication(run: Pick<Run, 'id' | 'userId' | 'issueId' | 'baseBranch'> & Partial<Pick<Run, 'agentDefinition' | 'deviceId' | 'agentId' | 'botId'>>, remoteUrl: string) {
  if (!run.issueId) throw new PublicationError('issue_unavailable')
  const issueId = run.issueId
  const [stored] = await db.select({ workspaceId: agentRuns.workspaceId }).from(agentRuns)
    .where(and(eq(agentRuns.id, run.id), eq(agentRuns.userId, run.userId), eq(agentRuns.issueId, issueId), isNull(agentRuns.deletedAt))).limit(1)
  if (!stored?.workspaceId) throw new PublicationError('issue_unavailable')
  const key = remoteKey(remoteUrl)
  const admission = run.agentDefinition?.repositoryAdmission
  const accepted = admission && (admission.workspaceId == null || admission.workspaceId === stored.workspaceId) && run.deviceId && run.agentId && matchesRepositoryAdmission(admission, {
    userId: run.userId, issueId, deviceId: run.deviceId, agentId: run.agentId, remoteKey: key, remoteUrl, targetBranch: admission.targetBranch,
    workspaceId: admission.workspaceId, workspaceLinked: admission.workspaceLinked, requestEventId: admission.requestEventId,
  }) && await (await import('./run-admission-store')).acceptedEventStillMatches(admission, run.botId ?? null)
  if (admission && !accepted) throw new PublicationError('publication_mismatch')
  // Kept for old readers only: pushing needs no approval (decision 2026-11-02-1600).
  const pushApproved = true
  const row = await withPublicationWorkspace(run.userId, stored.workspaceId, () => db.transaction(async tx => {
    const [task] = await tx.select({ id: issues.id, userId: issues.userId, workspaceId: issues.workspaceId, ownershipState: issues.ownershipState, scope: issues.scope, scopeVersion: issues.scopeVersion, title: issues.title, issuedIdentifier: issues.issuedIdentifier, content: issueAttrsContent }).from(issues).where(eq(issues.id, issueId)).for('update')
    if (!task || !await mayCompleteIssue(task, run.userId, stored.workspaceId)) throw new PublicationError('issue_unavailable')
    const [currentRun] = await tx.select({ id: agentRuns.id, workspaceId: agentRuns.workspaceId }).from(agentRuns)
      .where(and(eq(agentRuns.id, run.id), eq(agentRuns.userId, run.userId), eq(agentRuns.issueId, issueId), isNull(agentRuns.deletedAt))).for('update')
    if (!currentRun || currentRun.workspaceId !== stored.workspaceId) throw new PublicationError('issue_unavailable')
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'issue-publication:' + issueId}, 0))`)
    const [existing] = await tx.select().from(runPublications).where(and(eq(runPublications.runId, run.id), eq(runPublications.userId, run.userId)))
    if (existing) {
      if (existing.remoteKey !== key || existing.issueId !== issueId) throw new PublicationError('publication_mismatch')
      if (existing.scopeVersion === null || existing.issueTitle === null || (task.userId !== run.userId && existing.scopeVersion !== task.scopeVersion)) throw new PublicationError('issue_unavailable')
      if (admission && existing.branch !== admission.targetBranch) throw new PublicationError('publication_mismatch')
      return existing
    }
    const [previous] = await tx.select().from(runPublications)
      .where(and(eq(runPublications.issueId, issueId), eq(runPublications.remoteKey, key), sql`${runPublications.branch} is not null`))
      .orderBy(asc(runPublications.createdAt)).limit(1)
    const identifier = previous?.identifier ?? (await taskIdentifiers([{ id: task.id, ownerId: task.userId, scope: task.scope, number: readIssueMetadata(task.content).number, issuedIdentifier: task.issuedIdentifier }], tx)).get(issueId) ?? null
    const defaults = await publicationDefaults({ userId: run.userId, workspaceId: stored.workspaceId }, tx)
    const branch = previous?.branch ?? publicationBranch(identifier, defaults.branchPrefix)
    if (admission && branch !== admission.targetBranch) throw new PublicationError('publication_mismatch')
    if (branch) {
      // Personal identifiers are only unique per owner. Reserve the shared
      // repository branch across tasks before any daemon can fetch or push it.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'repository-branch:' + key + ':' + branch}, 0))`)
      const [collision] = await tx.select({ runId: runPublications.runId }).from(runPublications)
        .where(and(eq(runPublications.remoteKey, key), eq(runPublications.branch, branch), sql`${runPublications.issueId} is distinct from ${issueId}`)).limit(1)
      if (collision) throw new PublicationError('pull_request_conflict')
    }
    const [saved] = await tx.insert(runPublications).values({ runId: run.id, userId: run.userId, issueId, scopeVersion: task.scopeVersion, issueTitle: task.title, remoteUrl, remoteKey: key, identifier, branch, baseBranch: run.baseBranch, pushApproved,
      titlePrefix: defaults.titlePrefix, autoMerge: defaults.autoMerge, defaultDraft: defaults.draft }).returning()
    return saved
  }))
  const policy = defaultRunPolicy()
  // A run with a task branch delivers to it; the run uses its owner's own
  // GitHub credential, so nothing is approved here (decision 2026-11-02-1600).
  policy.permissions.git_push = row.branch ? 'allow' : 'deny'
  return { ...(row.branch ? { pushBranch: row.branch } : {}), policy, defaultDraft: row.defaultDraft }
}

/** Preserve concurrent task edits; result, history and inbox commit together. */
async function finishResult(tx: Transaction, run: Run, publication?: { pullRequest?: PublishedPullRequest | null; errorCode?: PublicationErrorCode | null; branch?: string | null }, attachPullRequest = true, expectedScopeVersion?: number | null) {
  const report = reportOf(run)
  let review: { id: string; scopeVersion: number } | null = null
  if (run.issueId) {
    const [task] = await tx.select().from(issues).where(eq(issues.id, run.issueId)).for('update')
    const accessible = task && (expectedScopeVersion === undefined || task.scopeVersion === expectedScopeVersion) && await mayCompleteIssue(task, run.userId, run.workspaceId)
    if (task && accessible && !readIssueMetadata(task.content).deletedAt) {
      const metadata = readIssueMetadata(task.content)
      const pr = attachPullRequest && publication?.pullRequest ? pullRequestSchema.parse(publication.pullRequest) : null
      let content = task.content
      if (pr) {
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
      const status = reaches && !(await tx.execute<{ changed: boolean }>(sql`SELECT ${personChangedStatusSince(task.id, run.createdAt)} AS changed`)).rows[0]?.changed ? 'review' : task.status
      if (status !== task.status || JSON.stringify(content) !== JSON.stringify(task.content)) {
        const [saved] = await tx.update(issues).set({ content, status, revision: task.revision + 1, updatedAt: new Date() }).where(eq(issues.id, task.id)).returning()
        await tx.insert(issueVersions).values({ id: crypto.randomUUID(), issueId: saved.id, userId: saved.userId, revision: saved.revision, title: saved.title, content: saved.content, status: saved.status, priority: saved.priority, ...systemActor('run-result') })
        await issueListChanged(tx, saved.id)
        if (saved.status === 'review') review = { id: saved.id, scopeVersion: saved.scopeVersion }
      }
    } else if (attachPullRequest && publication?.pullRequest) throw new PublicationError('issue_unavailable')
  }
  // A used-up quota has its own event (lib/run-quota.ts): switched to a key, or paused.
  if (run.stopReason !== 'quota_exhausted' && run.stopReason !== 'provider_failure') await recordCoordinatorEvent(tx, runFinishedEvent({ ...run, stopReason: run.stopReason ?? 'error', report,
    publication: publication?.pullRequest ? { ...publication, pullRequest: pullRequestSchema.parse(publication.pullRequest) } : publication }))
  return review
}

/**
 * Accept the first report and revoke worker credentials atomically. A replay
 * uses that frozen report even if a daemon sends different data afterward.
 */
export async function persistRunCompletion(userId: string, runId: string, completion: RunCompleteRequest, scopeDeviceId?: string | null,
  deviceGoalClaim?: GoalDeviceClaim) {
  await (await import('./captures/run-end')).finishOwnedRunRecordings(userId, runId, scopeDeviceId, deviceGoalClaim)
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await completionTransaction(userId, runId, completion, scopeDeviceId, deviceGoalClaim)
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
    }
    catch (error) {
      const cause = error instanceof Error && error.cause ? error.cause : error
      const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : null
      if (attempt >= 2 || (code !== '40P01' && code !== '40001')) throw error
    }
  }
}

/** Called with the run locked, before any late outcome can be rewritten to cancelled. */
async function acceptsPrelaunchStop(tx: Transaction, client: PoolClient, run: Run, completion: RunCompleteRequest,
  claim: GoalDeviceClaim | undefined, cloud: boolean) {
  const point = runSafePoint.safeParse(completion.report?.safePoint)
  if (!point.success || point.data.session !== 'not_started' || completion.stopReason !== 'cancelled' ||
    completion.report?.awaitingCi || run.status !== 'preparing' || !run.startedAt || !run.stopRequestedAt ||
    run.sessionId !== null || run.questionContinuation || run.agentDefinition?.codexGoal ||
    (point.data.workspace === 'absent' && run.worktreePath !== null) ||
    !run.deviceId || !run.threadId || !run.workspaceId || run.issueId !== null || run.botId !== null ||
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

async function completionTransaction(userId: string, runId: string, completion: RunCompleteRequest, scopeDeviceId?: string | null,
  deviceGoalClaim?: GoalDeviceClaim) {
  const owner = and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId), eq(devices.ownerId, userId), isNull(agentRuns.deletedAt), ...(scopeDeviceId ? [eq(devices.id, scopeDeviceId)] : []))
  const [stored] = await db.select({ workspaceId: agentRuns.workspaceId }).from(agentRuns)
    .innerJoin(devices, eq(devices.id, agentRuns.deviceId)).where(owner).limit(1)
  if (!stored?.workspaceId) return null
  return withRunWorkspace(userId, stored.workspaceId, () => withProjectResourceLease(userId, stored.workspaceId!, async () => {
  const client = await pool.connect()
  let wakeDevice: string | null | undefined
  let committed = false
  try { const result = await withDatabaseClient(client, () => db.transaction(tx => withDatabaseTransaction(tx, async () => {
    // Factory writers take task -> issue -> skill scope -> run; retirement
    // takes issue -> run. Read hints choose locks only; recheck all bindings
    // and authorization after locking, including dedicated-device scope.
    const [hint] = await tx.select({ issueId: agentRuns.issueId, deviceRepoId: agentRuns.deviceRepoId }).from(agentRuns).innerJoin(devices, eq(devices.id, agentRuns.deviceId)).where(owner).limit(1)
    if (!hint) return null
    const factoryBound = await lockFactoryCompletionTasks(client, userId, runId)
    const [issue] = hint.issueId ? await tx.select().from(issues).where(eq(issues.id, hint.issueId)).for('update') : []
    await lockCompletionSkillScopes(client, userId, runId, hint, factoryBound)
    const [owned] = await tx.select({ run: agentRuns, deviceKind: devices.kind }).from(agentRuns).innerJoin(devices, eq(devices.id, agentRuns.deviceId))
      .where(owner).for('update', { of: agentRuns })
    if (!owned || owned.run.workspaceId !== stored.workspaceId || owned.run.issueId !== hint.issueId || owned.run.deviceRepoId !== hint.deviceRepoId) return null
    let run = owned.run
    if (run.agentDefinition?.codexGoal && deviceGoalClaim && (run.deviceTokenId !== deviceGoalClaim.tokenId ||
      deviceGoalClaim.scopeWorkspaceId && run.workspaceId !== deviceGoalClaim.scopeWorkspaceId)) return null
    // A run paused on its quota has completed already; a replay does not end it again.
    const firstCompletion = LIVE.includes(run.status) && !(run.status === 'paused' && run.pauseReason === 'quota_exhausted')
    if (firstCompletion && run.agentDefinition?.codexGoal && deviceGoalClaim &&
      (!run.leaseExpiresAt || run.leaseExpiresAt.getTime() <= Date.now() ||
        run.stopRequestedAt && completion.stopReason !== 'cancelled' && completion.stopReason !== 'device_lost')) return null
    if (run.issueId && (!issue || !await mayCompleteIssue(issue, run.userId, run.workspaceId))) {
      // Retirement already ended this run and revoked its credentials. Accept
      // the outbox replay without writing a result, event or publication.
      return firstCompletion ? null : { userId, issueId: null, publicationPending: false, review: null }
    }
    let [publication] = await tx.select().from(runPublications).where(and(eq(runPublications.runId, runId), eq(runPublications.userId, userId))).for('update')
    let quotaCloud: { run: Run; plan: QuotaPlan; resetsAt: string | null } | undefined
    if (firstCompletion) {
      const prelaunch = completion.report?.safePoint?.session === 'not_started'
      if (prelaunch && !await acceptsPrelaunchStop(tx, client, run, completion, deviceGoalClaim, owned.deviceKind === 'cloud')) return null
      // The stop committed under this same run lock. Keep the exit evidence,
      // but do not turn a late result into success or a new quota attempt.
      if (run.stopRequestedAt && !run.issueId && run.threadId && run.workspaceId &&
        (completion.stopReason === 'submitted' || completion.stopReason === 'turn_ended' || completion.stopReason === 'quota_exhausted') &&
        await standaloneRunBound(client, userId, run.workspaceId, runId) === run.threadId)
        completion = { ...completion, stopReason: 'cancelled' }
      // A replacement fences the old lease and sends Stop in the same epoch.
      // The daemon can receive the heartbeat revocation first. Only an actual
      // owner-epoch receipt for this cancelled attempt explains that loss.
      if (factoryBound && run.stopRequestedAt && completion.stopReason === 'device_lost') {
        const superseded = await client.query(`SELECT 1 FROM factory_attempts a
          JOIN factory_tasks t ON t.id=a."taskId"
          JOIN factory_events e ON e."taskId"=t.id AND e.request->>'kind'='request_epoch'
            AND e.request->>'sourceEventId'=a.output->>'supersededBy'
          WHERE a."runId"=$1 AND a.status='cancelled' AND t."userId"=$2 AND t."workspaceId"=$3 AND t."issueId"=$4
            AND e.request->'supersededRunIds' ? $1::text
            AND ($5::uuid IS NULL OR EXISTS (SELECT 1 FROM device_tokens d WHERE d.id=$5 AND d."userId"=$2 AND d."revokedAt" IS NULL))
            AND NOT EXISTS (SELECT 1 FROM device_credential_revocations v WHERE v."tokenId"=$5 AND v."ownerId"=$2)
          LIMIT 1`, [run.id, run.userId, run.workspaceId, run.issueId, run.deviceTokenId])
        if (superseded.rowCount) completion = { ...completion, stopReason: 'cancelled' }
      }
      completion = providerCompletion(run, completion)
      if (!await hasGoalCompletionReceipt(tx, run, completion.stopReason)) return null
      // A used-up subscription quota goes on with the person's key or pauses (lib/run-quota.ts);
      // a run that was not on a subscription has no quota to switch from, so it is an error.
      const quota = completion.stopReason === 'quota_exhausted' ? await (await import('./run-quota')).planQuotaExhausted(client, run) : undefined
      if (quota === null) completion = { ...completion, stopReason: 'error' }
      const paused = Boolean(quota && (!quota.key || quota.cloud || quota.resourceRefusal))
      const resetsAt = completion.report?.resetsAt ?? null
      const prepared = await prepareRunCompletionEffects(client, run, completion, factoryBound && run.issueId !== null)
      // runReport strips unknown worker fields. The recovery receipt belongs
      // exclusively to the host, even if an internal caller bypassed parsing.
      const report = prepared ? { ...prepared } : undefined
      if (report) delete (report as Record<string, unknown>).modelFallback
      if (report?.awaitingCi) {
        const { rows: [watch] } = await client.query(`SELECT 1 FROM eve_thread_pr_bindings b
          WHERE b.generation=$1 AND b.owner_id=$2 AND b.workspace_id=$3 AND b.issue_id=$4
            AND b.bot_id=$5 AND b.remote_key=$6 AND b.branch=$7 AND b.head_sha=$8
            AND b.subscriptions IS NOT NULL AND b.stopped_at IS NULL`,
        [report.awaitingCi, userId, run.workspaceId, run.issueId, run.botId, publication?.remoteKey ?? null,
          report.publish?.branch ?? null, report.publish?.commit ?? null])
        if (!watch || completion.stopReason !== 'submitted' || report.verify.status === 'failed') {
          delete report.awaitingCi
          completion = { ...completion, stopReason: 'error' }
        }
      }
      const persistedReport = report?.providerFailure && completion.stopReason === 'provider_failure' && !run.agentDefinition?.codexGoal
        ? { ...report, modelFallback: pendingProviderFallback(run, report.providerFailure) } : report
      let status: RunStatus = paused ? 'paused' : runStateForStop(completion.stopReason)
      // An ordinary chat reply completes a turn without a task hand-in.
      // Keep the native reason so a replay never implies publication.
      if (completion.stopReason === 'turn_ended' && !run.stopRequestedAt && !run.issueId && run.threadId && run.workspaceId &&
        await standaloneRunBound(client, userId, run.workspaceId, runId) === run.threadId)
        status = report?.verify.status === 'failed' ? 'failed' : 'succeeded'
      // A read-only run reports; it has nothing to publish, like a plan.
      if (completion.stopReason === 'submitted' && run.kind !== 'plan' && !run.agentDefinition?.readOnly) {
        if (report?.verify.status === 'failed') status = 'failed'
        else if (report?.verify.status !== 'passed' && !await submittedStandalone(client, run, report)) {
          // Match the host's claim purpose. A desktop delivery has no repository
          // build or publication; its independent checks still gate acceptance.
          if (!factoryBound || !await isCurrentFactoryDeliverable(client, userId, runId)) {
            const gate = publicationGate({ stopReason: completion.stopReason, kind: run.kind, report: report ?? null, assignment: publication ?? null })
            if (gate.state !== 'pending') status = 'stopped'
          }
        }
      }
      // A paused run holds no lease, so it is never reclaimed as lost; it is not finished yet.
      // A tombstone stays restorable as the original attempt: never write a
      // terminal result after deleteThread (prepareRunPublication already refuses).
      ;[run] = await tx.update(agentRuns).set({ status, pauseReason: paused ? 'quota_exhausted' : null, resumeStatus: null, stopReason: completion.stopReason, report: persistedReport ?? null,
        failureDetails: completionFailureDetails(completion, runId, { status, stopRequested: Boolean(run.stopRequestedAt), sensitiveText: [run.prompt, run.agentDefinition?.instructions ?? ''] }),
        ...(quota ? { quotaResetsAt: resetsAt ? new Date(resetsAt) : null } : {}),
        // A confirmed exit or drained pre-launch stop ends the execution lease. The machine keeps its
        // independent worker lease until the host has finished reconciliation.
        ...(paused || prelaunch || (!run.issueId && run.threadId && report?.safePoint?.session === 'exited') ? { leaseExpiresAt: null } : {}),
        finishedAt: paused ? null : sql`clock_timestamp()`, updatedAt: new Date() })
        .where(and(eq(agentRuns.id, runId), isNull(agentRuns.deletedAt))).returning()
      if (!run) return null
      // The daemon's first terminal completion has a report even when PR publication is still pending.
      if (run.finishedAt) scheduleThreadTitle(tx, runId, userId, 'first_run_ended')
      await runListChanged(tx, runId)
      await runChanged(tx, runId)
      await tx.update(runTokens).set({ revokedAt: new Date() }).where(and(eq(runTokens.runId, runId), isNull(runTokens.revokedAt)))
      await settleRunCompletionEffects(client, run, completion.stopReason, factoryBound && run.issueId !== null, completion.report)
      if (owned.deviceKind === 'local') wakeDevice = run.deviceId
      if (quota) {
        const settled = await (await import('./run-quota')).settleQuotaExhausted(tx, run, quota, resetsAt, client)
        if (settled.cloud) quotaCloud = { run, plan: quota, resetsAt }
        if (settled.deviceId) wakeDevice = settled.deviceId
      }
    }
    if (firstCompletion && !publication && run.issueId === null && reportOf(run)?.existingThreadPull && run.status === 'succeeded' && run.stopReason === 'submitted') {
      const target = run.threadId && await factoryThreadPullAllowed(client, userId, run.threadId, run.id) && await existingThreadPullTarget(tx, run)
      if (target) {
        ;[publication] = await tx.insert(runPublications).values({ runId, userId, issueId: null, threadId: target.threadId,
          remoteKey: target.key, remoteUrl: target.remote, branch: target.branch, baseBranch: run.baseBranch, status: 'pending' }).returning()
      } else {
        // The run may have completed its local work, but this PR cannot be attached.
        await finishResult(tx, run, { errorCode: 'publication_mismatch' })
        if (factoryBound) await settleFactoryThreadWork(client, userId, runId)
        return { userId, issueId: null, publicationPending: false, review: null }
      }
    }
    if (factoryBound && run.issueId === null && !publication) await settleFactoryThreadWork(client, userId, runId)
    const providerRunId = run.stopReason === 'provider_failure' ? run.id : undefined
    // A lease-expired/explicitly stopped run cannot be resurrected by a late completion.
    if (!publication) {
      const review = firstCompletion ? await finishResult(tx, run) : null
      return { userId, issueId: run.issueId, publicationPending: false, review, quotaCloud, providerRunId }
    }
    if (publication.status === 'assigned') {
      const autoOpen = eveEventSubscriptionsEnabled() || !run.workspaceId || (await readRuntimeSettings(tx, ['prAutoOpen'], { userId, workspaceId: run.workspaceId })).prAutoOpen.value
      const gate = publicationGate({ autoOpen, stopReason: run.stopReason, kind: run.kind, report: reportOf(run), assignment: publication })
      await tx.update(runPublications).set({ status: gate.state, errorCode: gate.state === 'blocked' ? gate.error : null, updatedAt: new Date() }).where(eq(runPublications.runId, runId))
      const review = gate.state !== 'pending' ? await finishResult(tx, run, { errorCode: gate.state === 'blocked' ? gate.error : null, branch: publication.branch }, true, publication.scopeVersion) : null
      return { userId, issueId: run.issueId, publicationPending: gate.state === 'pending', review, quotaCloud, providerRunId }
    }
    return { userId, issueId: run.issueId, publicationPending: !TERMINAL_PUBLICATIONS.includes(publication.status), review: null, providerRunId }
  })))
    committed = true
    return result
  } finally {
    client.release()
    if (committed && wakeDevice) (await import('./device-gateway-notify')).notifyDeviceWork(wakeDevice)
  }
  }))
}

async function claimPublication(runId: string) {
  const now = new Date()
  const [claimed] = await db.update(runPublications).set({ status: 'processing', leaseToken: crypto.randomUUID(), leaseExpiresAt: new Date(now.getTime() + PUBLICATION_LEASE_MS), attempts: sql`${runPublications.attempts} + 1`, updatedAt: now })
    .where(and(eq(runPublications.runId, runId), or(
      and(eq(runPublications.status, 'pending'), isNull(runPublications.leaseExpiresAt)),
      and(or(eq(runPublications.status, 'pending'), eq(runPublications.status, 'processing')), lte(runPublications.leaseExpiresAt, now)),
    )))
    .returning()
  return claimed ?? null
}

/** A null Task ID by itself is not authority. Use the original Thread admission
 * and the actual checkout; a daemon may supply a PR number, never its owner or repo. */
async function existingThreadPullTarget(tx: Transaction, run: Run) {
  if (!run.threadId || !run.workspaceId || !run.deviceId || !run.deviceRepoId || run.issueId !== null ||
    run.status !== 'succeeded' || run.stopReason !== 'submitted' || run.agentDefinition?.readOnly || run.deletedAt) return null
  const selected = run.agentDefinition?.projectExecution?.repositoryKey
  if (!selected?.startsWith('v2/github.com/')) return null
  const [repo] = await tx.select({ remote: deviceRepos.remoteUrl }).from(deviceRepos)
    .innerJoin(devices, and(eq(devices.id, deviceRepos.deviceId), eq(devices.ownerId, run.userId), eq(devices.enabled, true), isNull(devices.removedAt)))
    .where(and(eq(deviceRepos.id, run.deviceRepoId), eq(deviceRepos.deviceId, run.deviceId), eq(deviceRepos.userId, run.userId),
      eq(deviceRepos.repoPath, selected), sql`EXISTS (${standaloneRunBinding(run.userId, run.workspaceId, run.id, true)})`)).for('share')
  if (!repo?.remote || !repositoryBindingMatches(selected, repo.remote)) return null
  return { threadId: run.threadId, branch: threadPullIdentity(run.threadId).branch, key: selected, remote: repo.remote }
}

function liveThreadPullLease(claim: Publication) {
  return and(eq(runPublications.runId, claim.runId), eq(runPublications.leaseToken, claim.leaseToken!),
    eq(runPublications.status, 'processing'), sql`${runPublications.leaseExpiresAt} > clock_timestamp()`)
}

/** Retain an already-existing native PR. Provider I/O runs outside both
 * transactions; losing tenant or checkout ownership discards the response. */
async function withThreadPullClaim<T>(claim: Publication, work: (tx: Transaction, run: Run, target: NonNullable<Awaited<ReturnType<typeof existingThreadPullTarget>>>, hint: NonNullable<RunReport['existingThreadPull']>, client: PoolClient) => Promise<T>) {
  const [stored] = await db.select({ workspaceId: agentRuns.workspaceId }).from(agentRuns)
    .where(and(eq(agentRuns.id, claim.runId), eq(agentRuns.userId, claim.userId))).limit(1)
  return withPublicationWorkspace(claim.userId, stored?.workspaceId ?? null, async () => {
    const client = await pool.connect()
    try { return await withDatabaseClient(client, () => db.transaction(tx => withDatabaseTransaction(tx, async () => {
      await lockFactoryCompletionTasks(client, claim.userId, claim.runId)
      const [run] = await tx.select().from(agentRuns).where(and(eq(agentRuns.id, claim.runId), eq(agentRuns.userId, claim.userId))).for('update')
      const [held] = await tx.select({ id: runPublications.runId }).from(runPublications).where(liveThreadPullLease(claim)).for('update')
      if (!run || !held || run.workspaceId !== stored?.workspaceId) throw new PublicationError('issue_unavailable')
      const target = await existingThreadPullTarget(tx, run)
      const hint = reportOf(run)?.existingThreadPull
      if (!target || !hint || target.threadId !== claim.threadId || target.key !== claim.remoteKey || target.branch !== claim.branch ||
        !await factoryThreadPullAllowed(client, claim.userId, target.threadId, claim.runId)) throw new PublicationError('publication_mismatch')
      return work(tx, run, target, hint, client)
    }))) } finally { client.release() }
  })
}

async function settleThreadPull(claim: Publication, result: { pullRequest?: PublishedPullRequest; errorCode?: PublicationErrorCode }) {
  try {
    return await withThreadPullClaim(claim, async (tx, run, _target, _hint, client) => {
      await tx.update(runPublications).set({ status: result.pullRequest ? 'published' : 'blocked', pullRequest: result.pullRequest ?? null,
        errorCode: result.errorCode ?? null, leaseToken: null, leaseExpiresAt: null, updatedAt: new Date() }).where(eq(runPublications.runId, claim.runId))
      await finishResult(tx, run, { ...result, branch: claim.branch })
      await settleFactoryThreadWork(client, claim.userId, claim.runId)
      await runChanged(tx, run.id)
      wakeWorkflowAfterCommit(tx, wakeTokens.runPublication(claim.runId))
      return true
    })
  } catch (e) {
    if (!(e instanceof PublicationError)) throw e
    // A revoked binding can only settle its own lease as blocked, without writing a receipt.
    return writeTransaction(pool, async client => {
      await lockFactoryCompletionTasks(client, claim.userId, claim.runId)
      const ended = await client.query(`UPDATE run_publications SET status='blocked',"errorCode"=$3,"leaseToken"=NULL,"leaseExpiresAt"=NULL,"updatedAt"=now()
        WHERE "runId"=$1 AND "leaseToken"=$2 AND status='processing' AND "leaseExpiresAt">clock_timestamp() RETURNING "runId"`,
      [claim.runId, claim.leaseToken, e.code])
      if (ended.rowCount) await settleFactoryThreadWork(client, claim.userId, claim.runId)
      return ended.rowCount === 1
    })
  }
}

async function settlePublication(claim: Publication, result: { pullRequest?: PublishedPullRequest; errorCode?: PublicationErrorCode }) {
  if (!taskPublication(claim)) return settleThreadPull(claim, result)
  const [stored] = await db.select({ workspaceId: agentRuns.workspaceId }).from(agentRuns)
    .where(and(eq(agentRuns.id, claim.runId), eq(agentRuns.userId, claim.userId), eq(agentRuns.issueId, claim.issueId))).limit(1)
  const settle = (membershipHeld: boolean) => db.transaction(async tx => {
    const [task] = await tx.select({ workspaceId: issues.workspaceId, ownershipState: issues.ownershipState }).from(issues).where(eq(issues.id, claim.issueId)).for('update')
    const [run] = await tx.select().from(agentRuns).where(and(eq(agentRuns.id, claim.runId), eq(agentRuns.userId, claim.userId))).for('update')
    if (!run || run.issueId !== claim.issueId) return false
    const [current] = await tx.select().from(runPublications).where(and(eq(runPublications.runId, claim.runId), eq(runPublications.leaseToken, claim.leaseToken!))).for('update')
    if (!current) return false
    if (!result.pullRequest && current.pullRequest) result = { ...result, pullRequest: current.pullRequest }
    if (membershipHeld && run.workspaceId === stored?.workspaceId && task?.ownershipState === 'bound' && task.workspaceId === run.workspaceId) {
      try {
        await finishResult(tx, run, { ...result, branch: claim.branch }, true, claim.scopeVersion)
      } catch (error) {
        if (!(error instanceof PublicationError) || !result.pullRequest) throw error
        // A still-authorized member may keep the frozen result in their chat;
        // a late receipt never changes a newer generation of the task.
        result = { ...result, errorCode: error.code }
        await finishResult(tx, run, { ...result, branch: claim.branch }, false, claim.scopeVersion)
      }
    } else {
      // Provider IO may have finished before suspension. Preserve only that
      // durable outcome; no task, history or notification survives revocation.
      result = { ...result, errorCode: 'issue_unavailable' }
    }
    await tx.update(runPublications).set({ status: result.pullRequest ? 'published' : 'blocked', pullRequest: result.pullRequest ?? null, errorCode: result.errorCode ?? null, leaseToken: null, leaseExpiresAt: null, updatedAt: new Date(),
      ...(result.pullRequest?.autoMergeEnabled || result.pullRequest?.autoMergeError ? { autoMergeRequestedAt: new Date() } : {}) }).where(eq(runPublications.runId, claim.runId))
    wakeWorkflowAfterCommit(tx, wakeTokens.runPublication(claim.runId))
    return true
  })
  const settled = await withRunWorkspace(claim.userId, stored?.workspaceId ?? null, () => settle(true))
  return settled ?? settle(false)
}

/** Freeze authorized inputs and revalidate them immediately around each
 * external mutation. Workspace locks precede app locks, as team promotion
 * does; application locks always follow issue -> run -> publication. The
 * provider callback encloses only bounded GitHub head/body reads and writes. */
async function withPublicationAuthority<T>(claim: TaskPublication, work: (value: { publication: TaskPublication; run: Run; report: RunReport; allowCreate: boolean }, client: PoolClient) => Promise<T>): Promise<T> {
  const [hint] = await db.select({ workspaceId: agentRuns.workspaceId }).from(agentRuns)
    .where(and(eq(agentRuns.id, claim.runId), eq(agentRuns.userId, claim.userId), eq(agentRuns.issueId, claim.issueId))).limit(1)
  if (!hint?.workspaceId) throw new PublicationError('issue_unavailable')
  return withPublicationWorkspace(claim.userId, hint.workspaceId, async () => {
    const client = await pool.connect()
    try { return await withDatabaseClient(client, () => db.transaction(tx => withDatabaseTransaction(tx, async () => {
    await tx.execute(sql`set local lock_timeout = '8s'`)
    await lockFactoryCompletionTasks(client, claim.userId, claim.runId)
    const [task] = await tx.select().from(issues).where(eq(issues.id, claim.issueId)).for('update')
    const [run] = await tx.select().from(agentRuns).where(and(eq(agentRuns.id, claim.runId), eq(agentRuns.userId, claim.userId))).for('update')
    const [publication] = await tx.select().from(runPublications).where(and(eq(runPublications.runId, claim.runId), eq(runPublications.leaseToken, claim.leaseToken!))).for('update')
    if (!task || !run || run.workspaceId !== hint.workspaceId || run.issueId !== task.id || !publication || !taskPublication(publication) || publication.issueId !== task.id || publication.status !== 'processing' || !publication.leaseExpiresAt || publication.leaseExpiresAt.getTime() <= Date.now()) throw new PublicationError('issue_unavailable')
    if (!await mayCompleteIssue(task, claim.userId, run.workspaceId)) throw new PublicationError('issue_unavailable')
    if (publication.scopeVersion === null || publication.issueTitle === null || readIssueMetadata(task.content).deletedAt) throw new PublicationError('issue_unavailable')
    // Frozen publication generations stay independent of tenant membership.
    // The creator may finish their old frozen inputs only while still active;
    // a teammate's older generation cannot authorize another provider write.
    if (task.userId !== claim.userId && task.scopeVersion !== publication.scopeVersion) throw new PublicationError('issue_unavailable')
    const report = reportOf(run)
    if (publication.remoteKey !== remoteKey(publication.remoteUrl) || !report?.publish?.commit || !publication.branch || !publication.identifier || publicationGate({ stopReason: run.stopReason, kind: run.kind, report, assignment: publication }).state !== 'pending') throw new PublicationError('publication_mismatch')
    const admission = run.agentDefinition?.repositoryAdmission
    const accepted = admission && (admission.workspaceId == null || admission.workspaceId === run.workspaceId) && run.deviceId && matchesRepositoryAdmission(admission, {
      userId: run.userId, issueId: task.id, deviceId: run.deviceId, agentId: run.agentId, remoteKey: publication.remoteKey, remoteUrl: publication.remoteUrl, targetBranch: publication.branch,
      workspaceId: admission.workspaceId, workspaceLinked: admission.workspaceLinked, requestEventId: admission.requestEventId,
    }) && await (await import('./run-admission-store')).acceptedEventStillMatches(admission, run.botId, tx)
    if (admission && !accepted) throw new PublicationError('publication_mismatch')
    // The pull request opens with the run owner's own GitHub credential
    // (decision 2026-11-02-1600); no Mikka setting or approval gates it.
    return work({ publication, run, report, allowCreate: !publication.pullRequest?.autoMergeRetryable && readIssueMetadata(task.content).pullRequests.length < 10 }, client)
    }))) } finally { client.release() }
  })
}

/** What publication hands GitHub: the pull request, for the run owner `userId`. */
export type OwnerPullRequestOpener = (input: Omit<Parameters<typeof openRunPullRequest>[0], 'token' | 'githubAccountId' | 'installationId'> & { userId: string }) => Promise<PublishedPullRequest>

/**
 * Opens it with the run owner's own GitHub token, and only ever the owner's
 * (decision 2026-11-02-1600), recording the repository's installation on the way.
 */
export function createOwnerPullRequestOpener(deps: { credential?: (userId: string, remoteKey: string) => Promise<{ token: string; githubAccountId?: string; installationId?: string }>; fetcher?: typeof fetch; env?: Record<string, string | undefined> } = {}): OwnerPullRequestOpener {
  return async ({ userId, ...input }) => {
    const requireUserToken = input.autoMerge
    const credential = await (deps.credential ?? ownerGitHubCredential)(userId, input.remoteKey, requireUserToken)
    const { recordRepositoryInstallation } = await import('@/lib/github/repository-installation')
    return openRunPullRequest({ ...input, installationId: credential.installationId, ...credential, ...(deps.fetcher ? { fetcher: deps.fetcher } : {}),
      onVerified: async binding => {
        if (credential.installationId || !credential.githubAccountId) return
        await recordRepositoryInstallation(userId, input.remoteKey, { token: credential.token, githubAccountId: credential.githubAccountId, repositoryId: binding.repositoryId }, { fetcher: deps.fetcher, env: deps.env })
      } })
  }
}
export const openOwnerPullRequest = createOwnerPullRequestOpener()

/** The run owner's own GitHub token, as a publication outcome when there is none. */
async function ownerGitHubCredential(userId: string, remoteKey: string, requireUserToken = false): Promise<{ token: string; githubAccountId?: string; installationId?: string }> {
  const { GitHubAccessError, githubTokenForUser } = await import('@/lib/github/user-access')
  const { githubMachineCredential } = await import('@/lib/github/machine-credential')
  try { return requireUserToken ? await githubTokenForUser(userId) : await githubMachineCredential(userId, { remoteKey }) }
  catch (error) {
    if (!(error instanceof GitHubAccessError)) throw error
    if (error.code === 'githubNotConnected') throw Object.assign(new PublicationError('github_identity_required'), { cause: error })
    if (error.code === 'githubReconnectRequired') throw Object.assign(new PublicationError('github_reconnect_required'), { cause: error })
    throw Object.assign(new PublicationError('github_unavailable', true), { cause: error })
  }
}

/** The durable publication workflow rechecks the saved independent review on
 * its existing retry schedule, then reclaims the original publication. */
async function automaticPublicationPending(runId: string): Promise<boolean> {
  const [hint] = await db.select({ userId: runPublications.userId, issueId: runPublications.issueId, workspaceId: agentRuns.workspaceId,
    autoMerge: runPublications.autoMerge, requested: runPublications.autoMergeRequestedAt }).from(runPublications)
    .innerJoin(agentRuns, eq(agentRuns.id, runPublications.runId)).where(eq(runPublications.runId, runId))
  if (!hint?.autoMerge || !hint.issueId || hint.requested || !hint.workspaceId) return false
  try {
    return await withPublicationWorkspace(hint.userId, hint.workspaceId, async () => {
      const client = await pool.connect()
      try { return await withDatabaseClient(client, () => db.transaction(tx => withDatabaseTransaction(tx, async () => {
        await lockFactoryCompletionTasks(client, hint.userId, runId)
        const [task] = await tx.select().from(issues).where(eq(issues.id, hint.issueId!)).for('update')
        const [run] = await tx.select().from(agentRuns).where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, hint.userId))).for('update')
        const [publication] = await tx.select().from(runPublications).where(eq(runPublications.runId, runId)).for('update')
        if (!task || !run || !publication || publication.status !== 'published' || publication.autoMergeRequestedAt
          || run.issueId !== task.id || run.workspaceId !== hint.workspaceId || publication.pullRequest?.state !== 'open'
          || !await mayCompleteIssue(task, hint.userId, run.workspaceId)) return false
        const report = reportOf(run)
        if (!report?.publish?.commit || publicationGate({ stopReason: run.stopReason, kind: run.kind, report, assignment: publication }).state !== 'pending') return false
        const state = await automaticMergeReadiness(client, { userId: hint.userId, workspaceId: run.workspaceId, issueId: task.id, runId,
          commit: report.publish.commit, preferred: publication.autoMerge, draft: publication.defaultDraft, verification: report.verify.status })
        if (state === 'ineligible') return false
        if (state === 'ready') await tx.update(runPublications).set({ status: 'pending', attempts: 0, errorCode: null, updatedAt: new Date() }).where(eq(runPublications.runId, runId))
        return true
      }))) } finally { client.release() }
    })
  } catch (error) {
    if (!(error instanceof PublicationError) || error.code !== 'issue_unavailable') throw error
    return false
  }
}

export async function withPublicationFactorJob<T>(runId: string, work: () => Promise<T>) {
  const { rows: [owner] } = await pool.query<{ userId: string; workspaceId: string }>(`SELECT p."userId",r."workspaceId"
    FROM run_publications p JOIN agent_runs r ON r.id=p."runId" AND r."userId"=p."userId" AND (r."issueId"=p."issueId" OR (p."issueId" IS NULL AND r."issueId" IS NULL AND p.thread_id=r.thread_id))
    WHERE p."runId"=$1 AND r."workspaceId" IS NOT NULL`, [runId])
  if (!owner) return work()
  const { withWorkspaceFactorJob } = await import('./enterprise/workspace-factor-job')
  return withWorkspaceFactorJob(owner.userId, owner.workspaceId, work)
}

/** A Workflow step calls this; the DB lease also protects duplicate workflows. */
export async function publishRunResult(runId: string, openPullRequest: OwnerPullRequestOpener = openOwnerPullRequest): Promise<{ done: boolean; retryAt?: number }> {
  const claim = await claimPublication(runId)
  if (!claim) {
    const [row] = await db.select({ status: runPublications.status, userId: runPublications.userId, threadId: runPublications.threadId, availableAt: runPublications.leaseExpiresAt }).from(runPublications).where(eq(runPublications.runId, runId))
    const availableAt = row?.status === 'pending' ? row.availableAt?.getTime() : undefined
    if (availableAt && availableAt > Date.now()) return { done: false, retryAt: availableAt }
    if (row?.status === 'published') {
      if (row.threadId) return { done: true }
      await resumePublicationEvidenceHandoff(row.userId, runId)
      if (await automaticPublicationPending(runId)) return { done: false }
    }
    return { done: !row || WORKFLOW_DONE.includes(row.status) }
  }
  try {
    if (!taskPublication(claim)) {
      const snapshot = await withThreadPullClaim(claim, async (_tx, run, target, hint) => ({
        userId: claim.userId, issueId: null, remoteKey: target.key, branch: target.branch, commit: hint.head, baseBranch: run.baseBranch,
        threadPull: { threadId: target.threadId, number: hint.number }, existingOnly: true, allowCreate: false,
        identifier: '', title: '', summary: '',
      }))
      const pullRequest = await openPullRequest(snapshot)
      return { done: await settleThreadPull(claim, { pullRequest }) }
    }
    // Factory owns the final independent verify gate. Preserve the agent's PR
    // readiness instead of forcing a draft solely because execution had no
    // preconfigured command; the person's merge still requires both checks.
    const factoryBound = (await pool.query(`SELECT 1 FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId" WHERE a."runId"=$1 AND a.stage='execute' AND t."userId"=$2 AND t."issueId"=$3`,[runId,claim.userId,claim.issueId])).rowCount === 1
    const snapshot = await withPublicationAuthority(claim, async ({ publication, run, report, allowCreate }, client) => ({
      remoteKey: publication.remoteKey, issueId: publication.issueId, identifier: publication.identifier!,
      title: factoryBound ? factoryPullRequestText(publication.issueId).title : publication.issueTitle!,
      summary: factoryBound ? factoryPullRequestText(publication.issueId).summary : report.summary,
      branch: publication.branch!, commit: report.publish!.commit!, baseBranch: publication.baseBranch,
      titlePrefix: publication.titlePrefix, draft: publicationDraft(publication.defaultDraft, report.verify.status, factoryBound),
      verificationStatus: report.verify.status, allowCreate,
      existingOnly: eveEventSubscriptionsEnabled(),
      autoMerge: await automaticMergeReadiness(client, { userId: run.userId, workspaceId: run.workspaceId, issueId: publication.issueId, runId,
        commit: report.publish!.commit!, preferred: publication.autoMerge, draft: publicationDraft(publication.defaultDraft, report.verify.status, factoryBound), verification: report.verify.status }) === 'ready',
    }))
    const visualEvidence = factoryBound ? await prepareFactoryPublicationEvidence(pool, {
      userId: claim.userId, issueId: claim.issueId, runId, sha: snapshot.commit,
    }, resolveAppOrigin(runtimeEnv())) : undefined
    const pullRequest = await openPullRequest({ ...snapshot, userId: claim.userId, ...(visualEvidence ? { visualEvidence } : {}),
      withWrite: write => withPublicationAuthority(claim, async ({ publication, run, report }, client) => {
        // Same SQL transaction/connection as issue/run authority: concurrent
        // publications cannot exhaust the pool while waiting for a second one.
        if (visualEvidence) await lockFactoryPublicationEvidence(client, visualEvidence)
        if (snapshot.autoMerge && await automaticMergeReadiness(client, { userId: run.userId, workspaceId: run.workspaceId, issueId: publication.issueId, runId,
          commit: snapshot.commit, preferred: publication.autoMerge, draft: publication.defaultDraft, verification: report.verify.status }) !== 'ready') throw new PublicationError('issue_unavailable')
        return write()
      }) })
    if (visualEvidence && pullRequest.evidenceDigest !== visualEvidence.digest) throw new PublicationError('factory_public_evidence_required')
    const { autoMergeRetryAt, ...receipt } = pullRequest
    if (receipt.autoMergeRetryable && claim.attempts < MAX_ATTEMPTS) {
      // A pending row has no lease token; its timestamp fences when it may next be claimed.
      await db.update(runPublications).set({ status: 'pending', pullRequest: receipt, errorCode: receipt.autoMergeError, leaseToken: null, leaseExpiresAt: autoMergeRetryAt ? new Date(autoMergeRetryAt) : null, updatedAt: new Date() })
        .where(and(eq(runPublications.runId, runId), eq(runPublications.leaseToken, claim.leaseToken!)))
      return { done: false, ...(autoMergeRetryAt ? { retryAt: autoMergeRetryAt } : {}) }
    }
    const done = await settlePublication(claim, { pullRequest: receipt, errorCode: receipt.autoMergeError })
    if (done) await resumePublicationEvidenceHandoff(claim.userId, runId)
    return { done: done && !await automaticPublicationPending(runId) }
  } catch (error) {
    if (!(error instanceof PublicationError)) throw error
    if (error.retryable && claim.attempts < MAX_ATTEMPTS) {
      await db.update(runPublications).set({ status: 'pending', errorCode: error.code, leaseToken: null, leaseExpiresAt: error.retryAt ? new Date(error.retryAt) : null, updatedAt: new Date() })
        .where(taskPublication(claim) ? and(eq(runPublications.runId, runId), eq(runPublications.leaseToken, claim.leaseToken!)) : liveThreadPullLease(claim))
      return { done: false, ...(error.retryAt ? { retryAt: error.retryAt } : {}) }
    }
    return { done: await settlePublication(claim, { errorCode: error.code }) }
  }
}

/** A committed publication wakes the existing same-candidate handoff; no new review or polling. */
async function resumePublicationEvidenceHandoff(userId: string, runId: string) {
  const { rows } = await pool.query<{ botId: string | null }>(`SELECT DISTINCT t."botId" FROM factory_tasks t
    JOIN factory_attempts a ON a."taskId"=t.id WHERE a."runId"=$1 AND t."userId"=$2`, [runId, userId])
  if (!rows.length) return
  const { factoryRuntimeForBot } = await import('./factory/runtime')
  for (const row of rows) await factoryRuntimeForBot(row.botId).store.resumeEvidenceHandoff(userId, runId)
}

/** The durable workflow's exhausted-error path still produces a chat result. */
export async function failRunPublication(runId: string): Promise<{ done: boolean }> {
  const claim = await claimPublication(runId)
  if (claim) return { done: await settlePublication(claim, { errorCode: 'github_unavailable' }) }
  const row = await publicationDelivery(runId)
  return { done: !row || WORKFLOW_DONE.includes(row.status) }
}

/** Lookup for Workflow launch/delivery. Never returns credentials or daemon report prose. */
export async function publicationDelivery(runId: string) {
  const [row] = await db.select({ userId: runPublications.userId, issueId: runPublications.issueId, status: runPublications.status, workflowRunId: runPublications.workflowRunId }).from(runPublications).where(eq(runPublications.runId, runId))
  return row ?? null
}

export async function rememberPublicationWorkflow(runId: string, workflowRunId: string) {
  await db.update(runPublications).set({ workflowRunId, updatedAt: new Date() }).where(and(eq(runPublications.runId, runId), isNull(runPublications.workflowRunId)))
}
