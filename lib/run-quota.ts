import { admitDirectTurn } from './factory/direct-turn-store'
import { hasNativeThreadGoal } from '@mikka/protocol/run'
import { runChanged } from './live/panels'
import { scheduleThreadTitle } from '@/lib/thread-title-schedule'
import { serverRunFailure } from './run-failure-details'
import { CodedError } from '@mikka/protocol/coded-error'
import 'server-only'
import type { PoolClient } from 'pg'
import { and, asc, eq, isNull, or } from 'drizzle-orm'
import { z } from 'zod'
import { ActionFailureError } from '@/lib/action-error'
import { notifyDeviceWork } from '@/lib/device-gateway-notify'
import { db, pool, withDatabaseClient } from '@/lib/db'
import { inDatabaseTransaction } from '@/lib/db/request-scope'
import { actAs } from '@/lib/acting-user'
import { actingContext } from '@/lib/activity-actor'
import { enterprisePrincipal } from '@/lib/enterprise/principal'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { borrowTaskWorkspaceMembership, withTaskWorkspace } from '@/lib/task-workspace'
import { agentRuns, issues } from '@/lib/db/schema'
import { factoryEventId } from './factory/event-id'
import { afterRunEnded, lockFactoryCompletionTasks, reconcileFactoryAfterCompletion } from './run-completion-effects'
import { wakeCoordinatorAfterCommit } from './coordinator/wake-after-commit'
import type { PendingTaskStartup } from './computer/queued-thread-placeholder'
import { authorizeBlueprintWorker, authorizeQuotaRecovery } from './factory/blueprint-authority'
import { recordCoordinatorEvent } from '@/lib/coordinator-event-store'
import { runCredentialSwitchedEvent, runQuotaPausedEvent, type QuotaSubscription } from '@/lib/coordinator-events'
import { assertRunProjectResources } from './project-resources/run-lease'
import { quotaOffers, continuationDefinition, quotaContinuationMatches, quotaTarget, type QuotaChoice } from './run-quota-continuation'
import { quotaContinuationNote, quotaContinuationPrompt, retryFields } from '@/lib/run-retry'
import { tiptapToText } from '@/lib/tiptap-text'
import { creditsModel } from './credits-models'
import { runListChanged } from '@/lib/live/lists'
import { resolveRunOrigin } from '@/lib/run-origin'

// Quota exhaustion pauses this exact run. Only an owner command may retry
// the frozen source or choose a named credential in this workspace.

type Run = typeof agentRuns.$inferSelect
type QuotaTarget = NonNullable<Run['agentDefinition']>
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Query = Pick<PoolClient, 'query'>

/** These entry points own APP transactions. Resolve the immutable tenant with
 * a released APP read, then retain the authenticated caller's scope and proof
 * until all writes commit. A nested owner may borrow WS, never invert APP→WS. */
async function withQuotaRunWorkspace<T>(userId: string, runId: string, work: (workspaceId: string) => Promise<T>): Promise<T> {
  if (!z.uuid().safeParse(runId).success) throw new ActionFailureError('runNotFound')
  if (inDatabaseTransaction()) throw new ActionFailureError('executionAccountUnavailable')
  const { rows: [stored] } = await pool.query<{ workspaceId: string | null }>(
    'SELECT "workspaceId" FROM agent_runs WHERE id=$1 AND "userId"=$2', [runId, userId])
  if (!stored) throw new ActionFailureError('runNotFound')
  if (!stored.workspaceId) throw new ActionFailureError('runInvalid')
  const workspaceId = stored.workspaceId
  const acting = actingContext.getStore()
  if (acting && (acting.userId !== userId || acting.tokenWorkspaceId && acting.tokenWorkspaceId !== workspaceId))
    throw new ActionFailureError('runNotFound')
  const reader = { id: userId, [tokenWorkspace]: workspaceId,
    ...(acting?.enterprisePrincipal ? { [enterprisePrincipal]: acting.enterprisePrincipal } : {}) }
  const { withProjectResourceLease } = await import('./project-resources/store')
  const run = () => actAs(reader, () => withProjectResourceLease(reader, workspaceId, () => work(workspaceId)), acting?.actor)
  const borrowed = borrowTaskWorkspaceMembership(userId, workspaceId)
  if (borrowed) {
    try { await borrowed.check(); return await run() }
    finally { await borrowed.close() }
  }
  return withTaskWorkspace(reader, workspaceId, run)
}

/** Where a run's continuation is queued: on its device directly, or through the cloud queue. */
type CloudBinding = { workspaceId: string; botId: string }

interface QuotaScope {
  from: QuotaSubscription
  harness: 'claude_code' | 'codex'
  cloud: CloudBinding | null
  workspaceId: string
}

async function quotaScope(query: Query, run: Run): Promise<QuotaScope | null> {
  // A run already on an API key is never switched; its rate limit is an error.
  // Unattributed historical rows cannot gain execution through a quota retry.
  if (!run.agentDefinition || run.agentDefinition.apiKey || run.agentDefinition.credits || hasNativeThreadGoal(run.agentDefinition) || !run.workspaceId) return null
  const harness = run.agentDefinition.harness
  if (harness !== 'claude_code' && harness !== 'codex') return null
  const frozen = run.agentDefinition.executionIdentity
  if (frozen && frozen.workspaceId !== run.workspaceId) return null
  // Reuse the caller's APP executor. The immutable run tenant is authoritative;
  // task, Bot and optional cloud placement must agree with it.
  const { rows: [scope] } = await query.query<{
    workspaceId: string; taskWorkspaceId: string | null; ownershipState: string | null
    botWorkspaceId: string | null; cloudRunId: string | null; cloudWorkspaceId: string | null; cloudBotId: string | null
  }>(`SELECT r."workspaceId",i."workspaceId" AS "taskWorkspaceId",i."ownershipState",
      b."workspaceId" AS "botWorkspaceId",c."runId" AS "cloudRunId",c."workspaceId" AS "cloudWorkspaceId",c."botId" AS "cloudBotId"
    FROM agent_runs r LEFT JOIN issues i ON i.id=r."issueId"
    LEFT JOIN bots b ON b.id=r."botId" AND b."ownerId"=r."userId"
    LEFT JOIN computer_run_bindings c ON c."runId"=r.id AND c."ownerId"=r."userId"
    WHERE r.id=$1 AND r."userId"=$2 AND r."workspaceId"=$3
      AND r."issueId" IS NOT DISTINCT FROM $4::uuid AND r."botId" IS NOT DISTINCT FROM $5::uuid`,
  [run.id, run.userId, run.workspaceId, run.issueId, run.botId])
  if (!scope || (run.issueId && (scope.ownershipState !== 'bound' || scope.taskWorkspaceId !== scope.workspaceId))
    || (run.botId && scope.botWorkspaceId !== scope.workspaceId)
    || (scope.cloudRunId && (scope.cloudWorkspaceId !== scope.workspaceId || !scope.cloudBotId))) return null
  const pinned = run.agentDefinition.subscription?.bindingId ?? null
  const { rows: [binding] } = await query.query<{ connectionId: string }>(
    `SELECT b."connectionId" FROM byos_bindings b WHERE b."ownerId"=$2 AND b.id=COALESCE($3::uuid,(SELECT n."bindingId" FROM byos_native_runs n WHERE n."runId"=$1))`,
    [run.id, run.userId, pinned])
  return { from: { provider: harness === 'codex' ? 'codex' : 'claude', connectionId: binding?.connectionId ?? null }, harness,
    cloud: scope.cloudRunId ? { workspaceId: scope.workspaceId, botId: scope.cloudBotId! } : null,
    workspaceId: scope.workspaceId }
}

/** A quota receipt never authorizes more work or a different account. */
export async function planQuotaExhausted(query: Query, run: Run): Promise<QuotaScope | null> {
  if (!run.workspaceId || !await authorizeBlueprintWorker(query, { runId: run.id, userId: run.userId, workspaceId: run.workspaceId })) return null
  return quotaScope(query, run)
}

/** Keep the device and worktree for a local run or a retained Thread machine. */
async function queueDeviceContinuation(tx: Pick<Tx, 'insert'>, query: Query, run: Run, target: QuotaTarget): Promise<string> {
  await assertRunProjectResources(query, run)
  const id = crypto.randomUUID()
  const copied = quotaContinuationPrompt(run)
  const { prompt } = copied
  // The conversation is named once this commits (decision 2026-11-13-1405); a run that continues one takes its title.
  scheduleThreadTitle(tx, id, run.userId, 'created')
  await tx.insert(agentRuns).values({
    id, userId: run.userId, workspaceId: run.workspaceId, threadId: run.threadId, issueId: run.issueId, agentId: run.agentId, botId: run.botId, source: run.source,
    // The continuation keeps the paused run's entry; a legacy run keeps the
    // host's automatic recovery as its origin rather than guessing 'web'.
    ...resolveRunOrigin({ sourceRun: run, defaultOrigin: run.source === 'mcp' ? 'api' : 'automation' }),
    agentDefinition: await continuationDefinition(run, prompt, target), deviceId: run.deviceId, deviceRepoId: run.deviceRepoId,
    status: 'queued', ...copied, kind: run.kind, baseBranch: run.baseBranch, ...retryFields(run, run.attempt),
  })
  await runListChanged(tx, id)
  await runChanged(tx, id)
  return id
}

async function queueCloudContinuation(client: PoolClient, run: Run, cloud: CloudBinding, selected: QuotaTarget, switched: boolean, sourceEventId?: string) {
  const { workspaceId } = cloud
  const actor = { userId: run.userId, workspaceId }
  if (!run.deviceRepoId) throw new ActionFailureError('runInvalid')
  if (!run.issueId) {
    // A standalone retry needs its original journal. Only transfer a
    // machine bound to the same coordinator, tenant and checkout.
    const { canReuseStandaloneMachine } = await import('./cloud-computer/thread-machines')
    if (!await canReuseStandaloneMachine(client, actor, run.id, 'quota'))
      throw new ActionFailureError('runInvalid')
    const runId = await queueDeviceContinuation(db, client, run, selected)
    const { bindCloudMachine } = await import('@/lib/computer/queue-run')
    await bindCloudMachine(client, actor, runId, cloud.botId, null)
    return runId
  }
  const [issue] = await db.select({ title: issues.title, content: issues.content }).from(issues)
    .where(and(eq(issues.id, run.issueId), eq(issues.workspaceId, workspaceId), eq(issues.ownershipState, 'bound'))).limit(1)
  if (!issue) throw new ActionFailureError('issueNotFound')
  const [{ queueCloudRun }, { threadRunModel }] = await Promise.all([import('@/lib/computer/queue-run'), import('@/lib/computer/run-model')])
  const { rows: [target] } = await client.query(`SELECT runtime."agentId",runtime."repoId",a."deviceId",repo."remoteUrl"
    FROM bot_cloud_runtimes runtime JOIN agents a ON a.id=runtime."agentId" JOIN device_repos repo ON repo.id=$4 AND repo."userId"=$2
    WHERE runtime."botId"=$1 AND runtime."ownerId"=$2 AND runtime.harness=$3`, [cloud.botId, run.userId, run.agentDefinition!.harness, run.deviceRepoId])
  if (!target) throw new ActionFailureError('runInvalid')
  const repoId = target.remoteUrl ? (await (await import('@/lib/device-repositories')).ensureDeviceRepository(run.userId, target.deviceId, target.remoteUrl, client)).id : target.repoId
  const model = threadRunModel(selected)
  if (!model) throw new ActionFailureError('runModelMissing')
  const { runId } = await queueCloudRun(pool, actor, { botId: cloud.botId, issueId: run.issueId, agentId: target.agentId, deviceRepoId: repoId, readOnly: run.agentDefinition?.readOnly, title: issue.title, body: tiptapToText(issue.content),
    ...resolveRunOrigin({ sourceRun: run, defaultOrigin: 'automation' }),
    allowLocalRecovery: run.agentDefinition?.allowLocalRecovery, sourceEventId: run.agentDefinition?.allowLocalRecovery ? sourceEventId : undefined,
    executionNote: quotaContinuationNote(), withoutBot: run.botId === null, idempotencyKey: `quota:${run.id}:${switched ? selected.modelSource : 'original'}`,
    ...(switched ? { frozenSourceRunId: run.id } : { threadRunId: run.id }), retry: { attempt: run.attempt },
    // Preserve the selected model and credential; tenant admission grants neither.
    ...model }, client)
  const [queued] = await db.select().from(agentRuns).where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, run.userId), eq(agentRuns.workspaceId, workspaceId))).limit(1)
  if (!queued) throw new ActionFailureError('runNotFound')
  await db.update(agentRuns).set({ kind: run.kind, baseBranch: run.baseBranch,
    agentDefinition: await continuationDefinition(run, queued.prompt, selected, queued), updatedAt: new Date() }).where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, run.userId), eq(agentRuns.workspaceId, workspaceId)))
  return runId
}

export async function settleQuotaExhausted(tx: Tx, run: Run, plan: QuotaScope, resetsAt: string | null) {
  await recordCoordinatorEvent(tx, runQuotaPausedEvent(run, plan.from, resetsAt))
}

// Factory review and verification retries become independent checks. Their
// adoption receipt outlives both retryOf and the task's current attempt.
async function quotaAttempt(client: PoolClient, run: Run) {
  const { rows: [attempt] } = await client.query<{ sourceEventId: string; current: boolean; revoked: boolean; adoptedId: string | null }>(`
    SELECT t."sourceEventId",adopted."runId" AS "adoptedId",t.status IN ('cancelled','revoked') AS revoked,
      t.status='running' AND t."attemptId"=prior.id
        AND prior.output->>'requestEpoch'=t."sourceEventId"::text AS current
    FROM factory_attempts prior JOIN factory_tasks t ON t.id=prior."taskId"
    LEFT JOIN factory_events e ON e."taskId"=t.id AND e."eventId"=$5 AND e.request->>'priorRunId'=prior."runId"::text
      AND prior.stage='review'
    LEFT JOIN factory_attempts adopted ON adopted."taskId"=t.id AND adopted.stage=prior.stage
      AND adopted."candidateId" IS NOT DISTINCT FROM prior."candidateId" AND e.result->>'runId'=adopted."runId"::text
    WHERE prior."runId"=$1 AND t."userId"=$2 AND t."workspaceId"=$3 AND t."issueId"=$4`,
  [run.id, run.userId, run.workspaceId, run.issueId, factoryEventId('quota-check-continuation', run.id)])
  return attempt
}

type Recovery = QuotaChoice | 'replay'

/** Repeated commands can observe the same result. A different billing
 * decision in another tab must never be acknowledged as the choice made. */
function matchesDecision(choice: Recovery, source: Run, child: Run) {
  if (choice === 'replay') return true
  const definition = child.agentDefinition
  if (!choice) return !!definition && definition.modelSource === source.agentDefinition?.modelSource &&
    definition.subscription?.bindingId === source.agentDefinition.subscription?.bindingId
  if ('keyId' in choice) return definition?.apiKey?.keyId === choice.keyId
  return definition?.credits?.model === choice.model
}

type Receipt = { runId: string; action?: 'settled' | 'adopt'; startup?: PendingTaskStartup | 'standalonePending'; deviceId?: string | null }

async function settlePausedRun(tx: Tx, client: PoolClient, userId: string, runId: string, workspaceId: string,
  choice: Recovery): Promise<Receipt | undefined> {
  // Match cancellation order before freezing the source, including prior Factory attempts.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${workspaceId}`])
  const factory = await lockFactoryCompletionTasks(client, userId, runId)
  const owner = and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId), eq(agentRuns.workspaceId, workspaceId))
  const [run] = await tx.select().from(agentRuns).where(owner).for('update')
  if (!run || run.deletedAt) throw new ActionFailureError('runNotFound')
  const attempt = factory ? await quotaAttempt(client, run) : undefined
  if (run.issueId && !attempt) throw new ActionFailureError('runNotActive')
  const [prior] = await tx.select().from(agentRuns).where(and(eq(agentRuns.userId, userId), eq(agentRuns.workspaceId, workspaceId),
    run.issueId ? eq(agentRuns.issueId, run.issueId) : isNull(agentRuns.issueId),
    or(eq(agentRuns.retryOf, runId), attempt?.adoptedId ? and(isNull(agentRuns.retryOf), eq(agentRuns.id, attempt.adoptedId)) : undefined),
  )).orderBy(asc(agentRuns.createdAt)).limit(1)
  const queued = !prior || prior.status === 'queued' && !prior.stopRequestedAt && !prior.deletedAt
  const stopped = run.stopRequestedAt || attempt?.revoked
  const paused = run.status === 'paused' && run.pauseReason === 'quota_exhausted'
  const replay = !paused && prior && run.stopReason === 'quota_exhausted' ? { runId: prior.id } : null
  if (!paused && (!replay || !matchesDecision(choice, run, prior))) throw new ActionFailureError('runNotActive')
  // Child creation and ending the paused parent are one transaction. A child
  // attached to a still-paused parent has no committed authorization to use.
  if (paused && (prior || !await authorizeQuotaRecovery(client, { runId, userId, workspaceId })))
    throw new ActionFailureError('runNotActive')
  if (replay && (!queued || stopped || run.status !== 'failed' || !quotaContinuationMatches(run, prior))) return replay
  if (stopped || (!prior && attempt && !attempt.current)) throw new ActionFailureError('runNotActive')
  const scope = await quotaScope(client, run)
  const changedMachine = prior && scope?.cloud && !(await client.query(
    'SELECT 1 FROM computer_run_bindings WHERE "ownerId"=$1 AND "workspaceId"=$2 AND "runId"=$3 AND "botId"=$4 FOR SHARE',
    [userId, workspaceId, prior.id, scope.cloud.botId])).rowCount
  if (!scope || changedMachine) {
    if (replay) return replay
    throw new ActionFailureError(scope ? 'executionAccountUnavailable' : 'runInvalid')
  }
  const startup: Receipt['startup'] = !queued || !scope.cloud ? undefined
    : !run.issueId ? 'standalonePending' : 'factoryPending'
  // A crash after COMMIT may have left the child unadopted or unreserved.
  // Standalone machines already have a dedicated lifecycle recovery owner.
  if (replay) return { ...replay, action: attempt?.current ? 'adopt' : undefined, startup: run.issueId ? startup : undefined }
  if (choice === 'replay') return
  const resetsAt = run.quotaResetsAt?.toISOString() ?? null
  const selected = await quotaTarget(client, run, scope, choice)
  if (!selected) throw new ActionFailureError('apiKeyNotFound')
  const { key, target } = selected
  const childId = scope.cloud
    ? await queueCloudContinuation(client, run, scope.cloud, target, choice !== null, attempt?.sourceEventId)
    : await queueDeviceContinuation(tx, client, run, target)
  const now = new Date()
  const ended = await tx.update(agentRuns).set({ status: 'failed', pauseReason: null, finishedAt: now, updatedAt: now,
    failureDetails: serverRunFailure(runId, now, new CodedError('run_quota_exceeded')) })
    .where(and(owner, eq(agentRuns.status, 'paused'), eq(agentRuns.pauseReason, 'quota_exhausted')))
  if (!ended.rowCount) throw new ActionFailureError('runNotActive')
  if (!run.issueId) await admitDirectTurn(tx, childId, userId, workspaceId)
  await runListChanged(tx, runId)
  await runChanged(tx, runId)
  if (key) await recordCoordinatorEvent(tx, runCredentialSwitchedEvent(run, scope.from, key, childId, resetsAt))
  else wakeCoordinatorAfterCommit(tx, userId)
  return { runId: childId, action: 'settled', startup, deviceId: queued && !scope.cloud ? run.deviceId : null }
}

function continuePausedRun(userId: string, runId: string, choice: QuotaChoice): Promise<{ runId: string }>
function continuePausedRun(userId: string, runId: string, choice: 'replay'): Promise<{ runId: string } | undefined>
async function continuePausedRun(userId: string, runId: string, choice: Recovery) {
  return withQuotaRunWorkspace(userId, runId, async workspaceId => {
    const client = await pool.connect()
    let result
    try {
      result = await withDatabaseClient(client, () => db.transaction(tx =>
        settlePausedRun(tx, client, userId, runId, workspaceId, choice)))
    } catch (cause) {
      if (choice === 'replay' || cause instanceof ActionFailureError) throw cause
      throw new ActionFailureError('runInvalid', undefined, undefined, { cause })
    } finally { client.release() }
    if (!result) return
    if (result.action === 'settled') {
      await afterRunEnded(userId, runId)
      if (result.deviceId) notifyDeviceWork(result.deviceId)
    } else if (result.action === 'adopt') await reconcileFactoryAfterCompletion(pool, userId, runId)
    if (result.startup)
      await (await import('@/lib/run-leases')).startThreadMachine({ userId, workspaceId }, result.runId, true, result.startup)
    return { runId: result.runId }
  })
}

/** A repeated completion can finish startup of a committed child, never select a new one. */
export async function replayCloudQuotaRun(run: Run) {
  try {
    await continuePausedRun(run.userId, run.id, 'replay')
  } catch (error) {
    if (!(error instanceof ActionFailureError) || !['workspaceAccessDenied', 'runNotFound', 'runNotActive', 'runInvalid', 'executionAccountUnavailable'].includes(error.code)) throw error
  }
}

export function resumeQuotaPausedRunOnApiKey(userId: string, runId: string, keyId: string) {
  return continuePausedRun(userId, runId, { keyId })
}

/** For the quota card: retry a quota-paused run with its original credential (after the reset). */
export function retryQuotaPausedRun(userId: string, runId: string) {
  return continuePausedRun(userId, runId, null)
}

/** For the quota card: move a quota-paused run onto a Mikka 额度 model. */
export async function resumeQuotaPausedRunOnCredits(userId: string, runId: string, model: string) {
  return continuePausedRun(userId, runId, { model, credits: await creditsModel(model) })
}

/** #2938 (5): every quota-paused run the owner has — the bulk switch's candidates. */
export async function pausedQuotaRuns(userId: string): Promise<string[]> {
  const acting = actingContext.getStore()
  if (acting && acting.userId !== userId) throw new ActionFailureError('runNotFound')
  const rows = await db.select({ id: agentRuns.id }).from(agentRuns).where(and(
    eq(agentRuns.userId, userId), eq(agentRuns.status, 'paused'), eq(agentRuns.pauseReason, 'quota_exhausted'),
    acting?.tokenWorkspaceId == null ? undefined : eq(agentRuns.workspaceId, acting.tokenWorkspaceId),
  )).orderBy(asc(agentRuns.createdAt))
  return rows.map(row => row.id)
}

/** #2938 (5): bulk-switch all quota-paused threads to Mikka 额度; per-run failures are skipped. */
export async function resumeAllQuotaPausedOnCredits(userId: string, model: string): Promise<{ runId: string; continued: string | null }[]> {
  const runIds = await pausedQuotaRuns(userId)
  if (!runIds.length) return []
  const offer = creditsModel(model)
  const results: { runId: string; continued: string | null }[] = []
  for (const runId of runIds) {
    try { results.push({ runId, continued: (await continuePausedRun(userId, runId, { model, credits: await offer })).runId }) }
    catch { results.push({ runId, continued: null }) }
  }
  return results
}

export async function quotaRunKeys(query: Query, run: Run) {
  const scope = await quotaScope(query, run)
  return scope ? quotaOffers(query, run, scope) : []
}
