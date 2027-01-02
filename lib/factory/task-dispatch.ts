import { withFactoryBackgroundWorkspace } from './background-workspace'
import 'server-only'
import { wakeCoordinatorAfterCommit } from '../coordinator/wake-after-commit'
import { createHash, randomUUID } from 'node:crypto'
import { escapeLiteral, type Pool, type PoolClient, type QueryResult } from 'pg'
import { FactoryError, isFactoryStage, resolveFactoryOutcome } from './contract'
import { withPoolTransaction } from '../db/pool-transaction'
import type { TaskDispatchCommand } from './profile-request'
import { checkFactoryRepairBudget } from './check-recovery-evidence'
import { factoryBinding, createFactoryDispatch, defaultFactoryDispatchAdapters, type FactoryQueue } from './dispatch'
import { factoryEventId } from './event-id'
import { factoryLifecycleEnabled, factoryRuntimeForBot } from './runtime'
import { notifyQueuedLocalRun } from '../device-gateway-notify'
import { advanceFactoryRequest, factoryContinuationSource } from './request-epoch'
import { assertFactoryTransaction } from './transaction'
import { ActionFailureError } from '../action-error'
import { hostDispatchRunExists, readDispatchRun, readHostReceipt } from '../tenant-data/factory-dispatch'
import type { FactoryTask } from './store'

function isLockResult(value: unknown): value is Pick<QueryResult, 'command' | 'rows'> {
  if (!value || typeof value !== 'object') return false
  const result = value as Partial<QueryResult>
  return result.command === 'SELECT' && Array.isArray(result.rows) && result.rows.length === 1
    && result.rows[0] !== null && typeof result.rows[0] === 'object' && !Array.isArray(result.rows[0])
}

/** The same host-dispatch lock order is reusable by a transaction that must
 * atomically accept another existing domain's request with the queued Run. */
export async function lockFactoryHostDispatch(tx: PoolClient, userId: string, issueId: string) {
  const locks: unknown = await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended(${escapeLiteral(JSON.stringify(['factory-host-dispatch', userId, issueId]))},0));
    SELECT pg_advisory_xact_lock(hashtextextended(${escapeLiteral(JSON.stringify([userId, issueId]))},0))`)
  if (!Array.isArray(locks) || locks.length !== 2 || !locks.every(isLockResult)) throw new TypeError('Invalid Factory dispatch locks')
}

export type FactoryTaskTransaction = { client: PoolClient;
  threadRepositories?: import('../project-resources/contracts').ThreadRepository[]
  /** Host-only attachment, after the exact attempt exists and before queue/configure/freeze. */
  prepareAttempt?: (tx: PoolClient, task: FactoryTask) => Promise<void> }

/** The initial Profile follows the existing route. The queue rechecks it under lock. */
export async function factoryTaskNeedsSpec(pool: Pool, userId: string, input: {
  issueId: string; botId: string | null; needsSpec?: boolean
}) {
  if (input.needsSpec) return true
  const { rows: [task] } = await pool.query<{ stage: string; status: string }>(`SELECT stage,status FROM factory_tasks t
    WHERE "userId"=$1 AND "issueId"=$2 AND "botId" IS NOT DISTINCT FROM $3::uuid
    ORDER BY "createdAt" DESC,id DESC LIMIT 1`, [userId, input.issueId, input.botId])
  return task?.stage === 'spec' && !['cancelled','revoked'].includes(task.status)
}

type DesktopSuggestion = { id: string; workspaceId: string; botId: string }

type FactoryTaskRequest = {
  issueId: string; botId: string | null; agentId: string; deviceRepoId: string; note?: string
  suggestion?: DesktopSuggestion
  readOnly?: boolean
  command?: TaskDispatchCommand; key?: string; sourceEventId?: string; previousRunId?: string; needsSpec?: boolean; ownerRequested?: boolean
  selection?: unknown
  /** A fresh local request must not cancel the most recent task for its issue. */
  independent?: true
  queue: FactoryQueue
}

async function lockDispatchTask(tx: PoolClient, userId: string, input: FactoryTaskRequest) {
  // A continuation with a Factory-bound Run must target that attempt's task,
  // not whichever sibling happened to enter the Factory most recently.
  const task: FactoryTask | undefined = input.independent ? undefined : (await tx.query<FactoryTask>(`SELECT * FROM factory_tasks t
    WHERE t."userId"=$1 AND t."issueId"=$2 AND t."botId" IS NOT DISTINCT FROM $3::uuid
      AND ($4::uuid IS NULL OR EXISTS (SELECT 1 FROM factory_attempts a WHERE a."taskId"=t.id AND a."runId"=$4))
    ORDER BY t."createdAt" DESC,t.id DESC LIMIT 1 FOR UPDATE OF t`,
    [userId, input.issueId, input.botId, input.previousRunId ?? null])).rows[0]
  if (input.previousRunId && !task) throw new FactoryError('factorySourceMismatch')
  if (task && !isFactoryStage(task.stage)) throw new FactoryError('factoryNotFound')
  const firstOwnerRequest = input.ownerRequested && !input.previousRunId &&
    (!task || task.sourceEventId === input.sourceEventId && task.status === 'pending' && ['spec','execute'].includes(task.stage))
  const initializeDelegate = firstOwnerRequest
    ? await (await import('../dispatch-delegate')).admitDispatchDelegate(tx,userId,input.issueId,
      input.sourceEventId ? { eventId: input.sourceEventId, botId: input.botId } : undefined)
    : null
  const pendingSpec = task?.stage === 'spec' && task.status === 'pending' && !input.previousRunId
  const sameRequest = task?.stage === 'execute' && task.status === 'pending' && !input.previousRunId &&
    !!input.sourceEventId && input.sourceEventId === task.sourceEventId
  if (task && !input.previousRunId && !sameRequest && !pendingSpec &&
      ['pending','running','waiting'].includes(task.status)) throw new FactoryError('factoryRunStillActive')
  if (input.needsSpec && task && task.stage !== 'spec' && !['cancelled','revoked'].includes(task.status)) throw new FactoryError('factoryStale')
  if (task?.stage === 'spec' && !['cancelled','revoked'].includes(task.status)) {
    // A generic dispatch cannot replace a plan or act as its human approval.
    if (!pendingSpec) throw new FactoryError('factoryRunStillActive')
    if (input.sourceEventId && input.sourceEventId !== task.sourceEventId) throw new FactoryError('factorySourceMismatch')
    if (!input.needsSpec) throw new FactoryError('factoryStale')
  }
  return { task, initializeDelegate, keepPending: pendingSpec || sameRequest }
}

const startingSuggestion = `s."runId" IS NULL AND s.status='starting'`

async function attachSuggestion(tx: PoolClient, userId: string, suggestionId: string, runId: string) {
  const attached = await tx.query(`UPDATE suggestion_executions s SET "botId"=b."botId","runId"=b."runId",status='running'
    FROM computer_run_bindings b WHERE b."runId"=$3 AND b."ownerId"=$1 AND b."workspaceId"=s."workspaceId"
      AND s."suggestionId"=$2 AND s."ownerId"=$1 AND (s."botId" IS NULL OR s."botId"=b."botId")
      AND ((${startingSuggestion}) OR (s."runId"=b."runId" AND s.status='running'))`,
  [userId, suggestionId, runId])
  if (!attached.rowCount) throw new FactoryError('suggestionUnavailable')
}

const hostReceiptId = (userId: string, key: string) => factoryEventId('host-dispatch', `${userId}:${key}`)

/** The same command identifies a dispatch before and after placement. */
export async function factoryDispatchReceipt(pool: Pool, userId: string, issueId: string, botId: string | null, input:
  TaskDispatchCommand | { tx: PoolClient; key: string; digest: string; command?: TaskDispatchCommand }) {
  const admission = 'tx' in input ? input : undefined
  const command = 'tx' in input ? input.command : input
  if (command && command.botId !== botId) throw new FactoryError('factoryNotFound')
  const receipt = await readHostReceipt(admission?.tx ?? pool, userId, issueId, botId, hostReceiptId(userId, command?.key ?? input.key), command)
  if (!receipt) return
  const { request, result } = receipt
  if (command ? !receipt.sameCommand : request.command || request.digest !== admission?.digest)
    throw new FactoryError('factoryReplayMismatch')
  const read = async (tx: PoolClient) => {
    const task = await factoryRuntimeForBot(botId).store.lockTask(tx, userId, receipt.taskId)
    if (task.status === 'cancelled' || task.status === 'revoked') throw new FactoryError('factoryStopped')
    if (!command) {
      if (!await hostDispatchRunExists(tx, userId, issueId, task.id, result.runId)) throw new ActionFailureError('runNotFound')
      return { runId: result.runId as string, threadId: undefined, pending: false }
    }
    if (task.workspaceId !== command.workspaceId) throw new FactoryError('factoryNotFound')
    const run = await readDispatchRun(tx, { userId, issueId, ...command }, result.runId, command.eventId ?? request.sourceEventId)
    if (!run) throw new ActionFailureError('runNotFound')
    return { runId: result.runId as string, ...run }
  }
  return admission ? read(admission.tx) : withFactoryBackgroundWorkspace(pool, userId, { kind: 'task', id: receipt.taskId, botId },
    () => withPoolTransaction(pool, read))
}

// The requested result of a read-only job is an answer. A planner's
// temporary read-only sandbox alone never changes the task's result.
function hostRoute(input: FactoryTaskRequest, sourceEventId: string, key: string) {
  return {
    issueId: input.issueId, eventId: factoryEventId('host-route', key), sourceEventId,
    ...(input.readOnly ? { outcome: resolveFactoryOutcome({ entrypoint: 'thread', readOnly: true }) } : {}),
    needsSpec: Boolean(input.needsSpec), rationale: 'Authenticated task dispatch with host-selected placement and model.',
  }
}

/** Placement is already decided. Route, attempt, queue and receipt share one commit. */
export async function queueFactoryTask(pool: Pool, userId: string, input: FactoryTaskRequest, existing?: FactoryTaskTransaction) {
  if (!factoryLifecycleEnabled()) throw new FactoryError('factoryLifecycleUnavailable')
  if (input.needsSpec && input.previousRunId) throw new FactoryError('factoryTransition')
  return withFactoryBackgroundWorkspace(pool, userId, { kind: 'issue', id: input.issueId, botId: input.botId }, async () => {
  const runtime = factoryRuntimeForBot(input.botId)
  const tx = existing?.client ?? await pool.connect()
  let discard = false
  const key = input.key ?? randomUUID()
  const receiptId = hostReceiptId(userId, input.command?.key ?? key)
  const digest = createHash('sha256').update(JSON.stringify([input.agentId, input.deviceRepoId, input.note ?? null, input.previousRunId ?? null, input.sourceEventId ?? null, input.selection ?? null, ...(input.needsSpec ? [{ needsSpec: true }] : [])])).digest('hex')
  try {
    if (existing) assertFactoryTransaction(tx)
    else await tx.query('BEGIN')
    // Native simple-query keeps two statements and the original lock order.
    // BEGIN stays separate; no policy snapshot moves ahead of a waiting lock.
    await lockFactoryHostDispatch(tx, userId, input.issueId)
    const receipt = await factoryDispatchReceipt(pool, userId, input.issueId, input.botId,
      { tx, key, digest, command: input.command })
    if (receipt) {
      if (!existing) await tx.query('COMMIT')
      const result = { runId: receipt.runId }
      return input.command ? { ...result, replayed: true as const, pending: receipt.pending } : result
    }
    const { task: current, initializeDelegate, keepPending } = await lockDispatchTask(tx, userId, input)
    let task = current
    let sourceEventId = input.sourceEventId ?? (keepPending ? task?.sourceEventId : undefined)
    if (!sourceEventId) {
      // The coordinator deduplicates globally. Request keys are local to the owner.
      sourceEventId = factoryEventId('dispatch-source', `${userId}:${key}`)
      await tx.query(`INSERT INTO coordinator_events (id,"userId","botId","issueId",kind,"dedupeKey",payload) VALUES ($1,$2,$3,$4,'user_message',$5,$6) ON CONFLICT DO NOTHING`, [sourceEventId, userId, input.botId, input.issueId, `factory-dispatch:${sourceEventId}`, JSON.stringify({ text: input.note?.trim() || 'Run this task.', source: 'host_dispatch' })])
      wakeCoordinatorAfterCommit(tx, userId)
    }
    // A direct owner follow-up is a new request epoch. Automatic repairs
    // reuse the task/source and must never replace their acceptance target.
    if (input.previousRunId && input.sourceEventId && task?.sourceEventId !== input.sourceEventId) {
      sourceEventId = await factoryContinuationSource(tx, { userId, issueId: input.issueId, botId: input.botId }, input.sourceEventId, input.previousRunId)
      const { rows: [source] } = await tx.query(`SELECT e."userId",e."botId",e."issueId",e.kind,e.payload,
        EXISTS(SELECT 1 FROM agent_runs r WHERE r.id::text=$2 AND r."userId"=$3 AND r."issueId"=$4) AS "parentOwned"
        FROM coordinator_events e WHERE e.id=$1`, [sourceEventId, input.previousRunId, userId, input.issueId])
      if (source?.payload?.source === 'thread_continuation') {
        if (source.userId !== userId || source.botId !== input.botId || source.issueId !== input.issueId || source.kind !== 'user_message' ||
          source.payload.previousRunId !== input.previousRunId || !source.parentOwned) throw new FactoryError('factorySourceMismatch')
        if (task && task.sourceEventId !== sourceEventId) {
          task = await runtime.store.lockTask(tx, userId, task.id)
          task = await advanceFactoryRequest(tx, task, sourceEventId)
        }
      }
    }
    if (task && input.previousRunId && !['cancelled','revoked'].includes(task.status)) {
      if (task.stage === 'execute' && task.status === 'running') {
        const { rows: [prior] } = await tx.query(`SELECT r.status FROM factory_attempts a JOIN agent_runs r ON r.id=a."runId" WHERE a.id=$1`, [task.attemptId])
        if (prior && ['succeeded','completed','failed','stopped','cancelled'].includes(prior.status)) {
          task = (await runtime.store.apply(userId, factoryBinding(task), factoryEventId('continue-ended', key), { action: 'finish', status: 'blocked', reason: 'The person supplied more work after this execution ended.', evidence: [], output: {} }, tx)).task
        }
      }
      if (task.stage === 'execute' && ['failed','blocked','waiting'].includes(task.status))
        task = (await runtime.store.apply(userId, factoryBinding(task), factoryEventId('continue-retry', key), { action: 'retry', reason: input.note?.slice(0, 4000) || 'Continue the task.' }, tx)).task
      else if (['review','approval'].includes(task.stage) && ['failed','blocked','waiting','pending'].includes(task.status)) {
        // Generic thread dispatch shares the host lifecycle's repair budget.
        // An authenticated new owner epoch already advanced to execute above.
        task = await runtime.store.lockTask(tx, userId, task.id)
        await checkFactoryRepairBudget(tx, task)
        task = (await runtime.store.apply(userId, factoryBinding(task), factoryEventId('continue-repair', key), { action: 'repair', reason: input.note?.slice(0, 4000) || 'Revise the candidate.' }, tx)).task
      } else if (task.status === 'passed') task = undefined
      if (task && (task.stage !== 'execute' || task.status !== 'pending')) throw new FactoryError('factoryRunStillActive')
    } else if (!keepPending) task = undefined
    if (!task) task = (await runtime.store.route(userId, hostRoute(input, sourceEventId, key), tx)).task
    await existing?.prepareAttempt?.(tx, task)
    const dispatch = createFactoryDispatch(pool, runtime.store, input.queue, { ...defaultFactoryDispatchAdapters, previousRunId: input.previousRunId })
    const result = await dispatch(userId, { binding: factoryBinding(task), agentId: input.agentId, deviceRepoId: input.deviceRepoId, ...(input.note ? { note: input.note } : {}) }, tx)
    if (initializeDelegate) await initializeDelegate(result.runId)
    if (input.suggestion) await attachSuggestion(tx, userId, input.suggestion.id, result.runId)
    await tx.query('INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4)', [task.id, receiptId, JSON.stringify({ key, digest, sourceEventId, command: input.command }), JSON.stringify({ runId: result.runId })])
    if (!existing) {
      await tx.query('COMMIT')
      await notifyQueuedLocalRun(tx, userId, result.runId)
    }
    return { runId: result.runId }
  } catch (error) {
    if (!existing) try { await tx.query('ROLLBACK') } catch { discard = true }
    throw error
  } finally { if (!existing) tx.release(discard) }
  })

}
