import { hasNativeThreadGoal } from '@mikka/protocol/run'
import { runChanged } from './live/panels'
import { scheduleThreadTitle } from '@/lib/thread-title-schedule'
import { serverRunFailure } from './run-failure-details'
import { CodedError } from '@mikka/protocol/coded-error'
import 'server-only'
import { freezeExecutionIdentity, revalidateExecutionIdentity } from './execution-identity'
import type { PoolClient } from 'pg'
import { and, asc, eq } from 'drizzle-orm'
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
import { apiKeyWorkerDefinition, retryWorkerDefinition, type WorkerDefinitionSnapshot } from '@/lib/agent-kit/worker'
import { workerDefinitionDigest } from '@/lib/agent-kit/worker-digest'
import { recordCoordinatorEvent } from '@/lib/coordinator-event-store'
import { runBlockedEvent, runCredentialSwitchedEvent, runQuotaPausedEvent, type QuotaApiKey, type QuotaSubscription } from '@/lib/coordinator-events'
import { assertRunProjectResources, isProjectExecutionRefusal, type ProjectExecutionRefusal } from './project-resources/run-lease'
import { quotaContinuationNote, quotaContinuationPrompt } from '@/lib/run-retry'
import { tiptapToText } from '@/lib/tiptap-text'
import type { RunApiKey } from '@/lib/run-credential-source'
import { runListChanged } from '@/lib/live/lists'
import { resolveRunOrigin } from '@/lib/run-origin'

// A subscription's quota ran out mid-run: the daemon or hosted runner reports
// `quota_exhausted` (packages/daemon/src/runs/quota-exhausted.ts). When
// 「订阅额度用完后，自动改用 API Key」 is on and the person has a key for the
// run's Agent, the run goes on at once as a continuation frozen on that key
// (`retryOf` the original, same worktree, same session on the same device).
// Otherwise the run is paused (`pauseReason`='quota_exhausted', no lease) for
// the person: they add a key and resume on it, or retry with the original
// credential after the reset. Each outcome is one coordinator event.

type Run = typeof agentRuns.$inferSelect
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
  botWorkspaceId: string | null
  choiceWorkspaceId: string | null
}

/** What the server does with a `quota_exhausted` run. Null: it was not on a subscription, so it is an ordinary error. */
export type QuotaPlan = QuotaScope & { resourceRefusal?: ProjectExecutionRefusal } & ({ key: QuotaApiKey; why?: never } | { key?: never; why: 'apiKeyAfterQuotaOff' | 'noApiKey' })

async function quotaScope(query: Query, run: Run): Promise<QuotaScope | null> {
  // A run already on an API key is never switched; its rate limit is an error.
  // Unattributed historical rows cannot gain execution through a quota retry.
  if (!run.agentDefinition || run.agentDefinition.apiKey || hasNativeThreadGoal(run.agentDefinition) || !run.workspaceId) return null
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
    botWorkspaceId: run.botId ? scope.workspaceId : null, choiceWorkspaceId: scope.workspaceId }
}

async function quotaKey(query: Query, run: Run, scope: QuotaScope): Promise<QuotaApiKey | undefined> {
  const { quotaFallbackApiKey } = await import('@/lib/run-credential-source')
  const model = run.agentDefinition?.cliModelSelection === 'explicit' ? run.agentDefinition.model : run.agentDefinition?.subscription?.modelId
  const key = await quotaFallbackApiKey(query, { ownerId: run.userId, botId: run.botId, harness: scope.harness, model,
    botWorkspaceId: scope.botWorkspaceId, choiceWorkspaceId: scope.choiceWorkspaceId })
  if (!key) return undefined
  const { rows: [row] } = await query.query<{ provider: string; name: string | null; last4: string }>('SELECT provider,name,last4 FROM model_api_keys WHERE id=$1', [key.keyId])
  return row && { keyId: key.keyId, provider: row.provider, name: row.name, last4: row.last4, model: key.model }
}

/** Read in the completion transaction: the setting, then the key the run would go on with. */
export async function planQuotaExhausted(query: Query, run: Run): Promise<QuotaPlan | null> {
  const scope = await quotaScope(query, run)
  if (!scope) return null
  const { apiKeyAfterQuota } = await import('@/lib/model-api-keys')
  if (!(await apiKeyAfterQuota(query, run.userId))) return { ...scope, why: 'apiKeyAfterQuotaOff' }
  const key = await quotaKey(query, run, scope)
  if (key && !scope.cloud) {
    try { await assertRunProjectResources(query, run) }
    catch (error) {
      // The worker's quota report remains a valid completion even when the
      // administrator has withdrawn permission to create its continuation.
      if (!isProjectExecutionRefusal(error)) throw error
      return { ...scope, key, resourceRefusal: error.code }
    }
  }
  return key ? { ...scope, key } : { ...scope, why: 'noApiKey' }
}

/** The continuation's definition: on the key, or (null key) on the run's own credential. */
async function continuationDefinition(run: Run, prompt: string, key: RunApiKey | null, queued?: Run, creditsModel?: string): Promise<WorkerDefinitionSnapshot | null> {
  if (!run.workspaceId || (queued && queued.workspaceId !== run.workspaceId)) throw new ActionFailureError('executionAccountUnavailable')
  const snapshot = run.agentDefinition!
  await revalidateExecutionIdentity(pool, run)
  const definition = key ? apiKeyWorkerDefinition(snapshot, prompt, key) : retryWorkerDefinition(snapshot, prompt)
  if (definition) {
    // #2938 (5): a credits continuation runs the chosen LiteLLM model on Mikka 额度.
    if (creditsModel) {
      definition.model = creditsModel
      definition.cliModelSelection = 'explicit'
      definition.credits = { model: creditsModel }
      delete definition.subscription
      delete (definition as unknown as Record<string, unknown>).apiKey
      definition.definitionDigest = workerDefinitionDigest(definition)
    }
    // Cloud continuations are queued on the Bot's parent device before a new child is provisioned.
    // Copy standing instructions from the source, but retain the new host-admitted placement.
    if (queued) {
      delete definition.repositoryAdmission
      if (queued.agentDefinition?.repositoryAdmission) definition.repositoryAdmission = structuredClone(queued.agentDefinition.repositoryAdmission)
      delete definition.taskCompute
      delete definition.taskMachine
      if (queued.agentDefinition?.taskCompute) definition.taskCompute = structuredClone(queued.agentDefinition.taskCompute)
      if (queued.agentDefinition?.taskMachine) definition.taskMachine = structuredClone(queued.agentDefinition.taskMachine)
      if (definition.allowLocalRecovery && !queued.agentDefinition?.allowLocalRecovery) {
        delete definition.allowLocalRecovery
      }
      definition.definitionDigest = workerDefinitionDigest(definition)
    }
    definition.executionIdentity = await freezeExecutionIdentity(pool, { ...(queued ?? run), agentDefinition: definition }, undefined, run.workspaceId)
    const current = definition.executionIdentity
    if (current.workspaceId !== run.workspaceId) throw new ActionFailureError('executionAccountUnavailable')
    if (snapshot.executionIdentity && (current.requester !== snapshot.executionIdentity.requester || current.executionPrincipal !== snapshot.executionIdentity.executionPrincipal || current.outputOwner !== snapshot.executionIdentity.outputOwner || current.botId !== snapshot.executionIdentity.botId || current.botOwner !== snapshot.executionIdentity.botOwner || current.workspaceId !== snapshot.executionIdentity.workspaceId)) throw new ActionFailureError('executionAccountUnavailable')
  }
  return definition
}

/** Keep the device and worktree for a local run or a retained Thread machine. */
async function queueDeviceContinuation(tx: Pick<Tx, 'insert'>, query: Query, run: Run, key: RunApiKey | null, creditsModel?: string): Promise<string> {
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
    agentDefinition: await continuationDefinition(run, prompt, key, undefined, creditsModel), deviceId: run.deviceId, deviceRepoId: run.deviceRepoId,
    status: 'queued', kind: run.kind, baseBranch: run.baseBranch, ...copied, attempt: run.attempt, retryOf: run.id,
  })
  await runListChanged(tx, id)
  await runChanged(tx, id)
  return id
}

/** A cloud run's continuation goes through the cloud queue (like a lost run's), keyed so a repeat finds the same run. */
export async function queueCloudQuotaContinuation(hint: Run, cloud: CloudBinding, key: RunApiKey | null, creditsModel?: string): Promise<string> {
  if (!hint.workspaceId || cloud.workspaceId !== hint.workspaceId) throw new ActionFailureError('executionAccountUnavailable')
  return withQuotaRunWorkspace(hint.userId, hint.id, async workspaceId => {
    if (workspaceId !== hint.workspaceId || workspaceId !== cloud.workspaceId) throw new ActionFailureError('executionAccountUnavailable')
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await withDatabaseClient(client, async () => {
        // Match cloud/Factory cancellation order before freezing the source.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${workspaceId}`])
        const { rows: [request] } = await client.query<{ sourceEventId: string }>(`SELECT t."sourceEventId" FROM factory_tasks t
          JOIN factory_attempts a ON a.id=t."attemptId" AND a."taskId"=t.id
          WHERE t."userId"=$1 AND a."runId"=$2 AND t."workspaceId"=$3 FOR UPDATE OF t`, [hint.userId, hint.id, workspaceId])
        const locked = await lockPaused(db, hint.userId, hint.id, workspaceId)
        if ('continuation' in locked) return locked.continuation
        const run = locked.run
        const scope = await quotaScope(client, run)
        if (!scope?.cloud || scope.cloud.workspaceId !== workspaceId || scope.cloud.botId !== cloud.botId)
          throw new ActionFailureError('executionAccountUnavailable')
        // A queued cloud child commits before its paused parent is settled.
        // Opposing resume modes must still return that one existing child.
        const [prior] = await db.select({ id: agentRuns.id }).from(agentRuns)
          .where(and(eq(agentRuns.retryOf, run.id), eq(agentRuns.userId, run.userId), eq(agentRuns.workspaceId, workspaceId)))
          .orderBy(asc(agentRuns.createdAt)).limit(1)
        if (prior) return prior.id
        if (!run.deviceRepoId) throw new ActionFailureError('runInvalid')
        if (!run.issueId) {
          // A standalone retry needs its original journal. Only transfer a
          // machine bound to the same coordinator, tenant and checkout.
          const retained = await client.query(`SELECT 1 FROM thread_machines m
            JOIN coordinator_bots c ON c."botId"=m."botId" AND c."ownerId"=m."ownerId" AND c."workspaceId"=m."workspaceId"
            WHERE m."runId"=$1 AND m."ownerId"=$2 AND m."workspaceId"=$3 AND m."botId"=$4
              AND m."deviceId"=$5 AND m."repoId"=$6 AND m."issueId" IS NULL
              AND m."sandboxId" IS NOT NULL AND m.state IN ('paused','running') FOR SHARE OF m,c`,
          [run.id, run.userId, workspaceId, cloud.botId, run.deviceId, run.deviceRepoId])
          if (!retained.rowCount) throw new ActionFailureError('runInvalid')
          const runId = await queueDeviceContinuation(db, client, run, key, creditsModel)
          const { bindCloudMachine } = await import('@/lib/computer/queue-run')
          await bindCloudMachine(client, { userId: run.userId, workspaceId }, runId, cloud.botId, null)
          return runId
        }
        const [issue] = await db.select({ title: issues.title, content: issues.content }).from(issues)
          .where(and(eq(issues.id, run.issueId), eq(issues.workspaceId, workspaceId), eq(issues.ownershipState, 'bound'))).limit(1)
        if (!issue) throw new ActionFailureError('issueNotFound')
        const [{ queueCloudRun }, { threadRunModel }] = await Promise.all([import('@/lib/computer/queue-run'), import('@/lib/computer/run-model')])
        const actor = { userId: run.userId, workspaceId }
        const { rows: [target] } = await pool.query(`SELECT runtime."agentId",runtime."repoId",a."deviceId",repo."remoteUrl"
          FROM bot_cloud_runtimes runtime JOIN agents a ON a.id=runtime."agentId" JOIN device_repos repo ON repo.id=$4 AND repo."userId"=$2
          WHERE runtime."botId"=$1 AND runtime."ownerId"=$2 AND runtime.harness=$3`, [cloud.botId, run.userId, run.agentDefinition!.harness, run.deviceRepoId])
        if (!target) throw new ActionFailureError('runInvalid')
        const repoId = target.remoteUrl ? (await (await import('@/lib/device-repositories')).ensureDeviceRepository(run.userId, target.deviceId, target.remoteUrl, client)).id : target.repoId
        const { runId } = await queueCloudRun(pool, actor, { botId: cloud.botId, issueId: run.issueId, agentId: target.agentId, deviceRepoId: repoId, readOnly: run.agentDefinition?.readOnly, title: issue.title, body: tiptapToText(issue.content),
          // The quota continuation keeps the paused run's entry; a legacy run
          // keeps the host's automatic recovery as its origin, never 'web'.
          ...resolveRunOrigin({ sourceRun: run, defaultOrigin: 'automation' }),
          allowLocalRecovery: run.agentDefinition?.allowLocalRecovery, sourceEventId: run.agentDefinition?.allowLocalRecovery ? request?.sourceEventId : undefined,
          executionNote: quotaContinuationNote(), withoutBot: run.botId === null, idempotencyKey: `quota:${run.id}:${key ? 'api_key' : creditsModel ? 'credits' : 'original'}`, threadRunId: run.id,
          // Preserve the selected model and credential; tenant admission grants neither.
          ...(key ? { apiKey: key, model: key.model } : creditsModel ? { credits: { model: creditsModel }, model: creditsModel } : { ...threadRunModel(run.agentDefinition), model: run.agentDefinition?.model ?? '' }) }, client)
        const [queued] = await db.select().from(agentRuns).where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, run.userId), eq(agentRuns.workspaceId, workspaceId))).limit(1)
        if (!queued) throw new ActionFailureError('runNotFound')
        await db.update(agentRuns).set({ retryOf: run.id, attempt: run.attempt, kind: run.kind, baseBranch: run.baseBranch,
          agentDefinition: await continuationDefinition(run, queued.prompt, key, queued, creditsModel), updatedAt: new Date() }).where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, run.userId), eq(agentRuns.workspaceId, workspaceId)))
        await runListChanged(client, runId)
        await runChanged(client, runId)
        return runId
      })
      await client.query('COMMIT')
      return result
    } catch (error) { await client.query('ROLLBACK'); throw error }
    finally { client.release() }
  })
}

/** Ends a quota-paused run once its continuation exists; false when something else ended it first. */
async function endPausedRun(tx: Tx, runId: string, userId: string, workspaceId: string): Promise<Run | undefined> {
  const [ended] = await tx.update(agentRuns).set({ status: 'failed', pauseReason: null, failureDetails: serverRunFailure(runId, new Date(), new CodedError('run_quota_exceeded')), finishedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId), eq(agentRuns.workspaceId, workspaceId), eq(agentRuns.status, 'paused'), eq(agentRuns.pauseReason, 'quota_exhausted'))).returning()
  if (ended) { await runListChanged(tx, runId); await runChanged(tx, runId) }
  return ended
}

/**
 * In the completion transaction, after the run row was written: the device
 * run's continuation and the event. A cloud run with a key returns `cloud`:
 * its continuation is queued after commit (`continueCloudQuotaRun`).
 */
export async function settleQuotaExhausted(tx: Tx, run: Run, plan: QuotaPlan, resetsAt: string | null, query: Query): Promise<{ cloud: boolean; deviceId?: string | null }> {
  if (plan.resourceRefusal) {
    const event = runBlockedEvent(run, `Quota continuation requires unchanged, currently authorized project resources (${plan.resourceRefusal}). No continuation was created; review the project configuration before retrying.`)
    await recordCoordinatorEvent(tx, { ...event, dedupeKey: `quota_resources_blocked:${run.id}`,
      payload: { ...event.payload, reasonCode: plan.resourceRefusal, resetsAt } })
    return { cloud: false }
  }
  if (plan.key && plan.cloud) return { cloud: true }
  if (plan.key) {
    const retryRunId = await queueDeviceContinuation(tx, query, run, plan.key)
    await recordCoordinatorEvent(tx, runCredentialSwitchedEvent(run, plan.from, plan.key, retryRunId, resetsAt))
    return { cloud: false, deviceId: run.deviceId }
  }
  const pausedThreadIds = await quotaPausedThreadIds(tx, run.userId)
  const event = runQuotaPausedEvent(run, plan.from, resetsAt, plan.why)
  await recordCoordinatorEvent(tx, { ...event, payload: { ...event.payload, pausedThreadIds } })
  return { cloud: false }
}

/** After the completion commit: a paused cloud run goes on with its key, or stays paused with its card. */
export async function continueCloudQuotaRun(run: Run, plan: QuotaPlan, resetsAt: string | null) {
  if (!plan.key || !plan.cloud) return
  const key = plan.key, cloud = plan.cloud
  try {
    await withQuotaRunWorkspace(run.userId, run.id, async workspaceId => {
      if (run.workspaceId !== workspaceId || cloud.workspaceId !== workspaceId) throw new ActionFailureError('executionAccountUnavailable')
      try {
        const retryRunId = await queueCloudQuotaContinuation(run, cloud, key)
        await db.transaction(async tx => {
          const ended = await endPausedRun(tx, run.id, run.userId, workspaceId)
          if (ended) await recordCoordinatorEvent(tx, runCredentialSwitchedEvent(ended, plan.from, key, retryRunId, resetsAt))
        })
        await (await import('@/lib/run-completion-effects')).afterRunEnded(run.userId, run.id)
        await (await import('@/lib/run-leases')).startThreadMachine({ userId: run.userId, workspaceId }, retryRunId)
      } catch (error) {
        // A genuine queue failure keeps the existing paused card. Recheck its
        // locked source; a denied tenant or a stopped run creates no new event.
        const client = await pool.connect()
        try {
          await withDatabaseClient(client, () => db.transaction(async tx => {
            const locked = await lockPaused(tx, run.userId, run.id, workspaceId)
            if ('continuation' in locked) return
            const current = await quotaScope(client, locked.run)
            if (!current?.cloud || current.cloud.workspaceId !== workspaceId || current.cloud.botId !== cloud.botId) return
            if (isProjectExecutionRefusal(error)) {
              const event = runBlockedEvent(locked.run, `Quota continuation requires unchanged, currently authorized project resources (${error.code}). No continuation was created; review the project configuration before retrying.`)
              await recordCoordinatorEvent(tx, { ...event, dedupeKey: `quota_resources_blocked:${run.id}`,
                payload: { ...event.payload, reasonCode: error.code, resetsAt } })
            } else await recordCoordinatorEvent(tx, { ...runQuotaPausedEvent(locked.run, current.from, resetsAt, 'noApiKey'),
              payload: { ...runQuotaPausedEvent(locked.run, current.from, resetsAt, 'noApiKey').payload, pausedThreadIds: await quotaPausedThreadIds(tx, run.userId) } })
          }))
        } finally { client.release() }
      }
    })
  } catch (error) {
    if (!(error instanceof ActionFailureError) || !['workspaceAccessDenied', 'runNotFound', 'runNotActive', 'runInvalid', 'executionAccountUnavailable'].includes(error.code)) throw error
  }
}

/** The run, locked, when it is the owner's and paused on its quota; else its existing continuation, or an error. */
async function lockPaused(tx: Pick<Tx, 'select' | 'execute'>, userId: string, runId: string, workspaceId: string): Promise<{ run: Run } | { continuation: string }> {
  const [run] = await tx.select().from(agentRuns).where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId), eq(agentRuns.workspaceId, workspaceId))).for('update')
  if (!run) throw new ActionFailureError('runNotFound')
  if (run.status === 'paused' && run.pauseReason === 'quota_exhausted') return { run }
  // Already resumed or retried: the same answer again.
  const [next] = await tx.select({ id: agentRuns.id }).from(agentRuns).where(and(eq(agentRuns.retryOf, runId), eq(agentRuns.userId, userId), eq(agentRuns.workspaceId, workspaceId))).orderBy(asc(agentRuns.createdAt)).limit(1)
  if (next && run.stopReason === 'quota_exhausted') return { continuation: next.id }
  if (run.stopReason === 'quota_exhausted') {
    const { sql } = await import('drizzle-orm')
    const eventId = (await import('@/lib/factory/event-id')).factoryEventId('quota-check-continuation',run.id)
    const receipt = await tx.execute(sql`SELECT child.id FROM factory_events e JOIN factory_tasks t ON t.id=e."taskId" JOIN agent_runs child ON child.id::text=e.result->>'runId' AND child."userId"=t."userId" AND child."workspaceId"=t."workspaceId" WHERE t."userId"=${userId} AND t."workspaceId"=${workspaceId}::uuid AND e."eventId"=${eventId}::uuid`)
    if (receipt.rows[0]?.id) return { continuation: String(receipt.rows[0].id) }
  }
  throw new ActionFailureError('runNotActive')
}

/**
 * Goes on with a quota-paused run: `apiKey` on the person's key (after they
 * added one; emits `run_credential_switched`), `original` with the run's own
 * subscription or login (if the quota is still out, it pauses again).
 * Owner only; a repeat returns the continuation already queued.
 */
async function continuePausedRun(userId: string, runId: string, mode: 'apiKey' | 'original' | 'credits', creditsModel?: string): Promise<{ runId: string }> {
  return withQuotaRunWorkspace(userId, runId, async workspaceId => {
  const client = await pool.connect()
  let cloud: { run: Run; plan: QuotaScope; key: QuotaApiKey | null; creditsModel?: string } | null = null
  let result: { runId: string } | null = null
  let wake: string | null | undefined
  try {
    await withDatabaseClient(client, () => db.transaction(async tx => {
      const locked = await lockPaused(tx, userId, runId, workspaceId)
      if ('continuation' in locked) { result = { runId: locked.continuation }; return }
      const { run } = locked
      const scope = await quotaScope(client, run)
      if (!scope) throw new ActionFailureError('runInvalid')
      const key = mode === 'apiKey' ? await quotaKey(client, run, scope) ?? null : null
      if (mode === 'apiKey' && !key) throw new ActionFailureError('apiKeyNotFound')
      if (scope.cloud) { cloud = { run, plan: scope, key, creditsModel }; return }
      if (!await endPausedRun(tx, run.id, userId, workspaceId)) throw new ActionFailureError('runNotActive')
      const retryRunId = await queueDeviceContinuation(tx, client, run, key, mode === 'credits' ? creditsModel : undefined)
      if (key) await recordCoordinatorEvent(tx, runCredentialSwitchedEvent(run, scope.from, key, retryRunId, run.quotaResetsAt?.toISOString() ?? null))
      wake = run.deviceId
      result = { runId: retryRunId }
    }))
  } finally { client.release() }
  if (wake) notifyDeviceWork(wake)
  if (result) return afterContinue(userId, result)
  const pending = cloud as { run: Run; plan: QuotaScope; key: QuotaApiKey | null; creditsModel?: string } | null
  if (!pending) throw new ActionFailureError('runNotActive')
  let retryRunId: string
  try { retryRunId = await queueCloudQuotaContinuation(pending.run, pending.plan.cloud!, pending.key, pending.creditsModel) }
  catch (cause) {
    if (cause instanceof ActionFailureError) throw cause
    throw new ActionFailureError('runInvalid', undefined, undefined, { cause })
  }
  await db.transaction(async tx => {
    const ended = await endPausedRun(tx, pending.run.id, userId, workspaceId)
    if (ended && pending.key)
      await recordCoordinatorEvent(tx, runCredentialSwitchedEvent(ended, pending.plan.from, pending.key, retryRunId, ended.quotaResetsAt?.toISOString() ?? null))
  })
  await (await import('@/lib/run-completion-effects')).afterRunEnded(userId, pending.run.id)
  await (await import('@/lib/run-leases')).startThreadMachine({ userId, workspaceId: pending.plan.cloud!.workspaceId }, retryRunId)
  return afterContinue(userId, { runId: retryRunId })
  })
}

async function afterContinue(userId: string, result: { runId: string }) {
  const [next] = await db.select({ retryOf: agentRuns.retryOf }).from(agentRuns).where(and(eq(agentRuns.id, result.runId),eq(agentRuns.userId,userId))).limit(1)
  if (next?.retryOf) await (await import('@/lib/run-completion-effects')).afterRunEnded(userId, next.retryOf)
  const { wakeCoordinator } = await import('@/lib/coordinator/wake')
  await wakeCoordinator(userId).catch(() => undefined)
  return result
}

/** For the quota card: resume a quota-paused run on the person's key, after they added one. */
export function resumeQuotaPausedRunOnApiKey(userId: string, runId: string) {
  return continuePausedRun(userId, runId, 'apiKey')
}

/** For the quota card: retry a quota-paused run with its original credential (after the reset). */
export function retryQuotaPausedRun(userId: string, runId: string) {
  return continuePausedRun(userId, runId, 'original')
}

/** For the quota card: move a quota-paused run onto a Mikka 额度 model. */
export function resumeQuotaPausedRunOnCredits(userId: string, runId: string, model: string) {
  return continuePausedRun(userId, runId, 'credits', model)
}

/** #2938 (5): every quota-paused run the owner has — the bulk switch's candidates. */
/** Chain-root ids of the person's quota-paused runs: the ids the paused cards use (#2938 (4)). */
async function quotaPausedThreadIds(query: Tx, userId: string): Promise<string[]> {
  const { sql } = await import('drizzle-orm')
  const { rows } = await query.execute(sql`
    SELECT DISTINCT root.id::text AS id FROM agent_runs p
    JOIN LATERAL (
      WITH RECURSIVE up AS (
        SELECT id,"retryOf","continuesRunId" FROM agent_runs WHERE id=p.id
        UNION ALL
        SELECT r.id,r."retryOf",r."continuesRunId" FROM agent_runs r JOIN up ON up."retryOf"=r.id OR up."continuesRunId"=r.id)
      SELECT id FROM up WHERE "retryOf" IS NULL AND "continuesRunId" IS NULL LIMIT 1) root ON true
    WHERE p."userId"=${userId} AND p.status='paused' AND p."pauseReason"='quota_exhausted'`)
  return rows.map(row => String((row as { id: string }).id))
}

export async function pausedQuotaRuns(userId: string): Promise<string[]> {
  return (await pool.query<{ id: string }>(
    `SELECT id::text AS id FROM agent_runs WHERE "userId"=$1 AND status='paused' AND "pauseReason"='quota_exhausted' ORDER BY "createdAt"`,
    [userId])).rows.map(row => row.id)
}

/** #2938 (5): bulk-switch all quota-paused threads to Mikka 额度; per-run failures are skipped. */
export async function resumeAllQuotaPausedOnCredits(userId: string, model: string): Promise<{ runId: string; continued: string | null }[]> {
  const results: { runId: string; continued: string | null }[] = []
  for (const runId of await pausedQuotaRuns(userId)) {
    try { results.push({ runId, continued: (await continuePausedRun(userId, runId, 'credits', model)).runId }) }
    catch { results.push({ runId, continued: null }) }
  }
  return results
}

/** For the quota card: whether a key the paused run could go on with exists now (added since it paused). */
export async function quotaKeyReady(query: Query, run: Run): Promise<boolean> {
  const scope = await quotaScope(query, run)
  return Boolean(scope && await quotaKey(query, run, scope))
}
