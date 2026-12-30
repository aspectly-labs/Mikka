import 'server-only'
import type { PoolClient } from 'pg'
import { and, asc, eq, isNull, lte, ne, or, sql, type SQL } from 'drizzle-orm'
import type { RunReport } from '@mikka/protocol/run'
import { defaultRunPolicy } from '@mikka/protocol/agent-policy'
import { remoteKey } from '@mikka/protocol/repository'
import { runtimeEnv } from '@/lib/env/server'
import { db, pool, withDatabaseClient, withDatabaseTransaction } from '@/lib/db'
import { agentRuns, factoryAttempts, factoryTasks, issues, runPublications, threads } from '@/lib/db/schema'
import { taskIdentifiers } from '@/lib/task-identifier-server'
import { readIssueMetadata } from '@/lib/issue-metadata'
import { issueAttrsContent } from '@/lib/issue-summary-columns'
import { taskDeletedAt } from '@/lib/task-deletion'
import { workspaceDb } from '@/lib/workspace-db'
import { publicationBranch, publicationDraft, publicationGate } from '@/lib/run-publication-policy'
import { publicationDefaults } from '@/lib/code-review/settings-storage'
import { automaticMergeReadiness } from '@/lib/code-review/auto-merge'
import { openRunPullRequest, PublicationError, type PublicationErrorCode, type PublishedPullRequest } from '@/lib/github/run-pull-request'
import { resolveAppOrigin } from './auth-config'
import { lockFactoryPublicationEvidence, prepareFactoryPublicationEvidence } from './captures/publication'
import { factoryPullRequestText } from './captures/publication-contract'
import { eveEventSubscriptionsEnabled } from './eve/integration-events'
import { matchesRepositoryAdmission } from './repository-admission'
import { mayCompleteIssue, withRunWorkspace } from './run-completion'
import { lockFactoryCompletionTasks } from './run-completion-effects'
import { finishResult, persistRunCompletion, reportOf } from './run-publications-completion'
import { wakeTokens, wakeWorkflowAfterCommit } from './workflow-wake'

export { persistRunCompletion }

type Run = typeof agentRuns.$inferSelect
type Publication = typeof runPublications.$inferSelect
const TERMINAL_PUBLICATIONS = ['published', 'blocked', 'skipped']
/** Where a publication workflow stops. */
const WORKFLOW_DONE = [...TERMINAL_PUBLICATIONS]
const PUBLICATION_LEASE_MS = 120_000
const MAX_ATTEMPTS = 5
const livePublicationTask = and(eq(issues.ownershipState, 'bound'), isNull(taskDeletedAt(issues.content)))
const notRefusedPublication = sql`${runPublications.errorCode} is distinct from 'issue_unavailable'`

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
        .where(and(eq(runPublications.remoteKey, key), eq(runPublications.branch, branch), ne(runPublications.issueId, issueId))).limit(1)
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

async function claimPublication(runId: string) {
  const now = new Date()
  const claimable = or(
    and(eq(runPublications.status, 'pending'), isNull(runPublications.leaseExpiresAt)),
    and(or(eq(runPublications.status, 'pending'), eq(runPublications.status, 'processing')), lte(runPublications.leaseExpiresAt, now)),
  )
  const [hint] = await selectLivePublication(runId, claimable)
  if (!hint?.workspaceId) return null
  return withRunWorkspace(hint.userId, hint.workspaceId, () => db.transaction(async tx => {
    // Workspace membership is already held. Lock the Task before its Run and
    // receipt; loss of authority must leave an issued provider token intact.
    const [task] = await tx.select({ workspaceId: issues.workspaceId }).from(issues)
      .where(and(eq(issues.id, hint.issueId), eq(issues.workspaceId, hint.workspaceId!), livePublicationTask)).for('update')
    if (!task?.workspaceId) return null
    const [run] = await tx.select({ id: agentRuns.id }).from(agentRuns)
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, hint.userId), eq(agentRuns.issueId, hint.issueId),
        eq(agentRuns.workspaceId, task.workspaceId), isNull(agentRuns.deletedAt))).for('update')
    if (!run) return null
    const [claimed] = await tx.update(runPublications).set({ status: 'processing', leaseToken: crypto.randomUUID(),
      leaseExpiresAt: new Date(Date.now() + PUBLICATION_LEASE_MS), attempts: sql`${runPublications.attempts} + 1`, updatedAt: now })
      .where(and(eq(runPublications.runId, runId), eq(runPublications.issueId, hint.issueId), eq(runPublications.userId, hint.userId), claimable))
      .returning()
    return claimed ?? null
  }))
}

type PublicationOutcome = { pullRequest?: PublishedPullRequest; errorCode?: PublicationErrorCode }

async function settlePublication(claim: Publication, result: PublicationOutcome, authorizedThreadId?: string | null,
  retryAt?: number | null): Promise<{ done: boolean; retryAt?: number; attached?: true }> {
  const [stored] = await db.select({ workspaceId: agentRuns.workspaceId }).from(agentRuns)
    .where(and(eq(agentRuns.id, claim.runId), eq(agentRuns.userId, claim.userId))).limit(1)
  const settle = (membershipHeld: boolean) => db.transaction(async tx => {
    const [task] = await tx.select().from(issues).where(eq(issues.id, claim.issueId)).for('update')
    const [scope] = await tx.select({ run: agentRuns, thread: threads }).from(agentRuns)
      .leftJoin(threads, eq(threads.id, agentRuns.threadId))
      .where(and(eq(agentRuns.id, claim.runId), eq(agentRuns.userId, claim.userId))).for('update', { of: agentRuns })
    const run = scope?.run, thread = scope?.thread
    if (!run || run.workspaceId !== stored?.workspaceId
      || (authorizedThreadId !== undefined && run.threadId !== authorizedThreadId)) return { done: false }
    // A detached Task retains a prior external fact, not authority to write.
    const stillAttached = run.issueId === claim.issueId
    if (!stillAttached && (run.issueId !== null || !thread || thread.issueId !== null
      || thread.ownerId !== run.userId || thread.workspaceId !== run.workspaceId)) return { done: false }
    const [current] = await tx.select().from(runPublications).where(and(eq(runPublications.runId, claim.runId),
      eq(runPublications.leaseToken, claim.leaseToken!), eq(runPublications.issueId, claim.issueId))).for('update')
    if (!current) return { done: false }
    const attached = stillAttached && membershipHeld && !run.deletedAt && task?.ownershipState === 'bound'
      && task.workspaceId === run.workspaceId && !readIssueMetadata(task.content).deletedAt
    if (retryAt !== undefined && attached && (task.userId === claim.userId || claim.scopeVersion === task.scopeVersion)) {
      await tx.update(runPublications).set({ ...result, status: 'pending', leaseToken: null,
        leaseExpiresAt: retryAt ? new Date(retryAt) : null, updatedAt: new Date() }).where(eq(runPublications.runId, claim.runId))
      return retryAt ? { done: false, retryAt } : { done: false }
    }
    if (!result.pullRequest && current.pullRequest) result = { ...result, pullRequest: current.pullRequest }
    if (attached) {
      try {
        await finishResult(tx, run, task, { ...result, branch: claim.branch }, true, claim.scopeVersion)
      } catch (error) {
        if (!(error instanceof PublicationError) || !result.pullRequest) throw error
        // A still-authorized member may keep the frozen result in their chat;
        // a late receipt never changes a newer generation of the task.
        result = { ...result, errorCode: error.code }
        await finishResult(tx, run, task, { ...result, branch: claim.branch }, false, claim.scopeVersion)
      }
    } else {
      // Provider IO may have finished before suspension. Preserve only that
      // durable outcome; no task, history or notification survives revocation.
      result = { ...result, errorCode: 'issue_unavailable' }
    }
    await tx.update(runPublications).set({ status: result.pullRequest ? 'published' : 'blocked', pullRequest: result.pullRequest ?? null, errorCode: result.errorCode ?? null, leaseToken: null, leaseExpiresAt: null, updatedAt: new Date(),
      ...(result.pullRequest?.autoMergeEnabled || result.pullRequest?.autoMergeError ? { autoMergeRequestedAt: new Date() } : {}) }).where(eq(runPublications.runId, claim.runId))
    wakeWorkflowAfterCommit(tx, wakeTokens.runPublication(claim.runId))
    return attached && result.errorCode !== 'issue_unavailable' ? { done: true, attached: true as const } : { done: true }
  })
  const settled = await withRunWorkspace(claim.userId, stored?.workspaceId ?? null, () => settle(true))
  return settled ?? settle(false)
}

/** Freeze authorized inputs and revalidate them immediately around each
 * external mutation. Workspace locks precede app locks, as team promotion
 * does; application locks always follow issue -> run -> publication. The
 * provider callback encloses only bounded GitHub head/body reads and writes. */
async function withPublicationAuthority<T>(claim: Publication, work: (value: { publication: Publication; run: Run; report: RunReport; allowCreate: boolean }, client: PoolClient) => Promise<T>): Promise<T> {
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
    if (!task || !run || run.workspaceId !== hint.workspaceId || run.issueId !== task.id || !publication || publication.status !== 'processing' || !publication.leaseExpiresAt || publication.leaseExpiresAt.getTime() <= Date.now()) throw new PublicationError('issue_unavailable')
    if (!await mayCompleteIssue(task, claim.userId, run.workspaceId)) throw new PublicationError('issue_unavailable')
    if (publication.scopeVersion === null || publication.issueTitle === null) throw new PublicationError('issue_unavailable')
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
const openOwnerPullRequest = createOwnerPullRequestOpener()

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
    .innerJoin(agentRuns, eq(agentRuns.id, runPublications.runId)).where(and(eq(runPublications.runId, runId), notRefusedPublication))
  if (!hint?.autoMerge || hint.requested || !hint.workspaceId) return false
  try {
    return await withPublicationWorkspace(hint.userId, hint.workspaceId, async () => {
      const client = await pool.connect()
      try { return await withDatabaseClient(client, () => db.transaction(tx => withDatabaseTransaction(tx, async () => {
        await lockFactoryCompletionTasks(client, hint.userId, runId)
        const [task] = await tx.select().from(issues).where(eq(issues.id, hint.issueId)).for('update')
        const [run] = await tx.select().from(agentRuns).where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, hint.userId))).for('update')
        const [publication] = await tx.select().from(runPublications).where(eq(runPublications.runId, runId)).for('update')
        if (!task || !run || !publication || publication.status !== 'published' || publication.errorCode === 'issue_unavailable' || publication.autoMergeRequestedAt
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
    FROM run_publications p JOIN agent_runs r ON r.id=p."runId" AND r."userId"=p."userId" AND r."issueId"=p."issueId"
    WHERE p."runId"=$1 AND r."workspaceId" IS NOT NULL`, [runId])
  if (!owner) return work()
  const { withWorkspaceFactorJob } = await import('./enterprise/workspace-factor-job')
  return withWorkspaceFactorJob(owner.userId, owner.workspaceId, work)
}

// A denial has no authority over a newer queued result. The row version is
// local to this CAS, never a public identifier or a replacement provider lease.
async function publicationWorkflowStatus(runId: string) {
  const unclaimed = and(eq(runPublications.runId, runId), eq(runPublications.status, 'pending'), isNull(runPublications.leaseToken))
  const version = sql<string>`xmin::text`
  const [observed] = await db.select({ version }).from(runPublications).where(unclaimed)
  const active = await publicationDelivery(runId)
  if (active || !observed) return active
  const [finished] = await db.update(runPublications).set({
    status: sql`case when ${runPublications.pullRequest} is null then 'blocked' else 'published' end`,
    errorCode: 'issue_unavailable', leaseExpiresAt: null, updatedAt: new Date(),
  }).where(and(unclaimed, eq(version, observed.version))).returning({ runId: runPublications.runId })
  // A new worker may have put the receipt back in pending. Honor its deadline
  // rather than letting a stale denial advance Workflow to delivery.
  return finished ? null : publicationDelivery(runId)
}

/** A Workflow step calls this; the DB lease also protects duplicate workflows. */
export async function publishRunResult(runId: string, openPullRequest: OwnerPullRequestOpener = openOwnerPullRequest): Promise<{ done: boolean; retryAt?: number }> {
  const claim = await claimPublication(runId)
  if (!claim) {
    const row = await publicationWorkflowStatus(runId)
    if (!row) return { done: true }
    const availableAt = row.status === 'pending' ? row.availableAt?.getTime() : undefined
    if (availableAt && availableAt > Date.now()) return { done: false, retryAt: availableAt }
    if (row.status === 'published') {
      await resumePublicationEvidenceHandoff(row.userId, runId)
      if (await automaticPublicationPending(runId)) return { done: false }
    }
    return { done: WORKFLOW_DONE.includes(row.status) }
  }
  try {
    // Factory owns the final independent verify gate. Preserve the agent's PR
    // readiness instead of forcing a draft solely because execution had no
    // preconfigured command; the person's merge still requires both checks.
    const factoryBound = (await pool.query(`SELECT 1 FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId" WHERE a."runId"=$1 AND a.stage='execute' AND t."userId"=$2 AND t."issueId"=$3`,[runId,claim.userId,claim.issueId])).rowCount === 1
    const { authorizedThreadId, ...snapshot } = await withPublicationAuthority(claim, async ({ publication, run, report, allowCreate }, client) => ({
      authorizedThreadId: run.threadId,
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
        if (run.threadId !== authorizedThreadId) throw new PublicationError('issue_unavailable')
        if (visualEvidence) await lockFactoryPublicationEvidence(client, visualEvidence)
        if (snapshot.autoMerge && await automaticMergeReadiness(client, { userId: run.userId, workspaceId: run.workspaceId, issueId: publication.issueId, runId,
          commit: snapshot.commit, preferred: publication.autoMerge, draft: publication.defaultDraft, verification: report.verify.status }) !== 'ready') throw new PublicationError('issue_unavailable')
        return write()
      }) })
    if (visualEvidence && pullRequest.evidenceDigest !== visualEvidence.digest) throw new PublicationError('factory_public_evidence_required')
    const { autoMergeRetryAt, ...receipt } = pullRequest
    const retryAt = receipt.autoMergeRetryable && claim.attempts < MAX_ATTEMPTS ? autoMergeRetryAt ?? null : undefined
    const { attached, ...settled } = await settlePublication(claim,
      { pullRequest: receipt, errorCode: receipt.autoMergeError }, authorizedThreadId, retryAt)
    if (!attached) return settled
    await resumePublicationEvidenceHandoff(claim.userId, runId)
    return { done: !await automaticPublicationPending(runId) }
  } catch (error) {
    if (!(error instanceof PublicationError)) throw error
    const retryAt = error.retryable && claim.attempts < MAX_ATTEMPTS ? error.retryAt ?? null : undefined
    const { attached: _attached, ...settled } = await settlePublication(claim, { errorCode: error.code }, undefined, retryAt)
    return settled
  }
}

/** A committed publication wakes the existing same-candidate handoff; no new review or polling. */
async function resumePublicationEvidenceHandoff(userId: string, runId: string) {
  const rows = await db.selectDistinct({ botId: factoryTasks.botId }).from(factoryTasks)
    .innerJoin(factoryAttempts, eq(factoryAttempts.taskId, factoryTasks.id))
    .innerJoin(agentRuns, and(eq(agentRuns.id, factoryAttempts.runId), eq(agentRuns.userId, factoryTasks.userId), eq(agentRuns.issueId, factoryTasks.issueId)))
    .where(and(eq(factoryAttempts.runId, runId), eq(factoryTasks.userId, userId)))
  if (!rows.length) return
  const { factoryRuntimeForBot } = await import('./factory/runtime')
  for (const row of rows) await factoryRuntimeForBot(row.botId).store.resumeEvidenceHandoff(userId, runId)
}

/** The durable workflow's exhausted-error path still produces a chat result. */
export async function failRunPublication(runId: string): Promise<{ done: boolean }> {
  const claim = await claimPublication(runId)
  if (claim) return { done: (await settlePublication(claim, { errorCode: 'github_unavailable' })).done }
  const row = await publicationWorkflowStatus(runId)
  return { done: !row || WORKFLOW_DONE.includes(row.status) }
}

function selectLivePublication(runId: string, condition?: SQL) {
  return db.select({ userId: runPublications.userId, issueId: runPublications.issueId, status: runPublications.status,
    workflowRunId: runPublications.workflowRunId, availableAt: runPublications.leaseExpiresAt, workspaceId: agentRuns.workspaceId })
    .from(runPublications)
    .innerJoin(agentRuns, and(eq(agentRuns.id, runPublications.runId), eq(agentRuns.userId, runPublications.userId),
      eq(agentRuns.issueId, runPublications.issueId), isNull(agentRuns.deletedAt)))
    .innerJoin(issues, and(eq(issues.id, agentRuns.issueId), eq(issues.workspaceId, agentRuns.workspaceId), livePublicationTask))
    .where(and(eq(runPublications.runId, runId), notRefusedPublication, condition))
}

/** Delivery is a live Task action. The historical Thread receipt is read elsewhere. */
export async function publicationDelivery(runId: string) {
  const [hint] = await selectLivePublication(runId)
  if (!hint?.workspaceId) return null
  return withRunWorkspace(hint.userId, hint.workspaceId, async () => {
    const [row] = await selectLivePublication(runId)
    return row?.userId === hint.userId && row.workspaceId === hint.workspaceId ? row : null
  })
}

export async function rememberPublicationWorkflow(runId: string, workflowRunId: string) {
  await db.update(runPublications).set({ workflowRunId, updatedAt: new Date() }).where(and(eq(runPublications.runId, runId), isNull(runPublications.workflowRunId)))
}
