import { withFactoryBackgroundWorkspace } from './background-workspace'
import 'server-only'
import { wakeCoordinatorAfterCommit } from '../coordinator/wake-after-commit'
import { createHash, randomUUID } from 'node:crypto'
import { escapeLiteral, type Pool, type PoolClient, type QueryResult } from 'pg'
import { FactoryError } from './contract'
import { checkFactoryRepairBudget } from './check-recovery-evidence'
import { factoryBinding, createFactoryDispatch, defaultFactoryDispatchAdapters, type FactoryQueue } from './dispatch'
import { factoryEventId } from './event-id'
import { factoryLifecycleEnabled, factoryRuntimeForBot } from './runtime'
import { notifyQueuedLocalRun } from '../device-gateway-notify'
import { linkReplyVersionResult } from '../thread-reply-versions'
import { advanceFactoryRequest, factoryContinuationSource } from './request-epoch'
import { assertFactoryTransaction, factoryDispatchDatabase } from './transaction'
import { afterCommit } from '../db/commit-effects'
import { ActionFailureError } from '../action-error'
import { UNFINISHED_RUN_STATUSES } from '../agent-run-statuses'
import { lockPrimaryTaskRun, linkThreadReplacement } from '../tenant-data/thread-bindings'
import type { ThreadReplacement } from '../thread-dispatch'
import { runListChanged } from '../live/lists'
import { runChanged } from '../live/panels'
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
  /** Host-only attachment, after the exact attempt exists and before queue/configure/freeze. */
  prepareAttempt?: (tx: PoolClient, task: FactoryTask) => Promise<void> }

// Task -> Run, after the receipt check. A fork may be the newest Factory
// task without being the primary the owner agreed to replace.
async function stopPrimary(tx: PoolClient, userId: string, issueId: string, task: FactoryTask | undefined, observed: ThreadReplacement) {
  const prior = await lockPrimaryTaskRun(tx, userId, issueId)
  if (prior?.id !== observed.runId || prior.threadId !== observed.threadId || (prior.taskId ?? undefined) !== task?.id)
    throw new ActionFailureError('threadReplaced')
  if (!UNFINISHED_RUN_STATUSES.some(status => status === prior.status)) return false
  const { stopOwnedRun } = await import('../run-control')
  const ended = await stopOwnedRun(factoryDispatchDatabase(tx), userId, prior.id, true)
  afterCommit(tx, `replacement:${prior.id}`, async () => {
    const { afterRunStop, stopThreadSubscription } = await import('../agent-runs')
    await afterRunStop(userId, prior.id, ended)
    await stopThreadSubscription(userId, prior.id, prior)
  })
  // A machine with custody must acknowledge the stop. Admission still checks
  // the new source and queue, but only the stop may commit until that ACK.
  if (!ended) await tx.query('SAVEPOINT pending_stop')
  return !ended
}

/** The initial Profile follows the existing route. The queue rechecks it under lock. */
export async function factoryTaskNeedsSpec(pool: Pool, userId: string, input: {
  issueId: string; botId: string | null; needsSpec?: boolean; replacement?: ThreadReplacement
}) {
  if (input.needsSpec) return true
  const { rows: [task] } = await pool.query<{ stage: string; status: string }>(`SELECT stage,status FROM factory_tasks t
    WHERE "userId"=$1 AND "issueId"=$2 AND "botId" IS NOT DISTINCT FROM $3::uuid
      AND ($4::uuid IS NULL OR EXISTS (SELECT 1 FROM factory_attempts a WHERE a."taskId"=t.id AND a."runId"=$4))
    ORDER BY "createdAt" DESC,id DESC LIMIT 1`, [userId, input.issueId, input.botId, input.replacement?.runId ?? null])
  return task?.stage === 'spec' && !['cancelled','revoked'].includes(task.status)
}

type FactoryTaskRequest = {
  issueId: string; botId: string | null; agentId: string; deviceRepoId: string; note?: string
  key?: string; sourceEventId?: string; previousRunId?: string; needsSpec?: boolean; ownerRequested?: boolean
  replacement?: ThreadReplacement & { cloudWorkspaceId?: string }
  selection?: unknown
  /** An explicit Fork starts its own Factory task without replacing a sibling. */
  fork?: { workspaceId: string; parentRunId: string }
  queue: FactoryQueue
}

async function lockDispatchTask(tx: PoolClient, userId: string, input: FactoryTaskRequest) {
  // A continuation with a Factory-bound Run must target that attempt's task,
  // not whichever sibling happened to enter the Factory most recently.
  const task: FactoryTask | undefined = input.fork ? undefined : (await tx.query<FactoryTask>(`SELECT * FROM factory_tasks t
    WHERE t."userId"=$1 AND t."issueId"=$2 AND t."botId" IS NOT DISTINCT FROM $3::uuid
      AND ($5::uuid IS NULL OR EXISTS (SELECT 1 FROM factory_attempts a WHERE a."taskId"=t.id AND a."runId"=$5))
    ORDER BY EXISTS (SELECT 1 FROM factory_attempts a WHERE a."taskId"=t.id AND a."runId"=$4::uuid) DESC,t."createdAt" DESC,t.id DESC
    LIMIT 1 FOR UPDATE OF t`, [userId, input.issueId, input.botId, input.previousRunId ?? null, input.replacement?.runId ?? null])).rows[0]
  const firstOwnerRequest = input.ownerRequested && !input.previousRunId &&
    (!task || task.sourceEventId === input.sourceEventId && task.status === 'pending' && ['spec','execute'].includes(task.stage))
  const initializeDelegate = firstOwnerRequest
    ? await (await import('../dispatch-delegate')).admitDispatchDelegate(tx,userId,input.issueId,
      input.sourceEventId ? { eventId: input.sourceEventId, botId: input.botId } : undefined)
    : null
  const pendingSpec = task?.stage === 'spec' && task.status === 'pending' && !input.previousRunId
  if (input.needsSpec && task && task.stage !== 'spec' && !['cancelled','revoked'].includes(task.status)) throw new FactoryError('factoryStale')
  if (task?.stage === 'spec' && !['cancelled','revoked'].includes(task.status)) {
    // A generic dispatch cannot replace a plan or act as its human approval.
    if (!pendingSpec) throw new FactoryError('factoryRunStillActive')
    if (input.sourceEventId && input.sourceEventId !== task.sourceEventId) throw new FactoryError('factorySourceMismatch')
    if (!input.needsSpec) throw new FactoryError('factoryStale')
  }
  return { task, initializeDelegate, pendingSpec }
}

/** Placement is already decided. Route, attempt, queue and receipt share one commit. */
export async function queueFactoryTask(pool: Pool, userId: string, input: FactoryTaskRequest, existing?: FactoryTaskTransaction) {
  if (!factoryLifecycleEnabled()) throw new FactoryError('factoryLifecycleUnavailable')
  if ((input.needsSpec && input.previousRunId) || (input.fork && (input.previousRunId || input.sourceEventId))) throw new FactoryError('factoryTransition')
  const { replacement } = input
  if (replacement && (existing || input.previousRunId || input.fork || !input.sourceEventId)) throw new FactoryError('factoryTransition')
  const admit = () => withFactoryBackgroundWorkspace(pool, userId, { kind: 'issue', id: input.issueId, botId: input.botId }, async () => {
  const runtime = factoryRuntimeForBot(input.botId)
  const tx = existing?.client ?? await pool.connect()
  const key = input.key ?? randomUUID()
  const receiptId = factoryEventId('host-dispatch', `${userId}:${key}`)
  const digest = createHash('sha256').update(JSON.stringify([input.agentId, input.deviceRepoId, input.note ?? null, input.previousRunId ?? null, input.sourceEventId ?? null, input.selection ?? null, ...(input.needsSpec ? [{ needsSpec: true }] : []), ...(input.fork ? [input.fork] : [])])).digest('hex')
  try {
    if (existing) assertFactoryTransaction(tx)
    else await tx.query('BEGIN')
    // Native simple-query keeps two statements and the original lock order.
    // BEGIN stays separate; no policy snapshot moves ahead of a waiting lock.
    await lockFactoryHostDispatch(tx, userId, input.issueId)
    const { rows: [receipt] } = await tx.query(`SELECT e.result,e.request->>'digest'=$5 AS same,t.status,t.id AS "taskId" FROM factory_events e JOIN factory_tasks t ON t.id=e."taskId" WHERE t."userId"=$1 AND t."issueId"=$2 AND t."botId" IS NOT DISTINCT FROM $3::uuid AND e."eventId"=$4`, [userId, input.issueId, input.botId, receiptId, digest])
    if (receipt) {
      if (!receipt.same) throw new FactoryError('factoryReplayMismatch')
      if (['cancelled','revoked'].includes(receipt.status)) throw new FactoryError('factoryStopped')
      await runtime.store.lockTask(tx, userId, receipt.taskId)
      if (!existing) await tx.query('COMMIT')
      const result = receipt.result as { runId: string }
      return replacement ? { ...result, replayed: true as const } : result
    }
    const machineWorkspace = input.fork?.workspaceId ?? replacement?.cloudWorkspaceId
    const machine = machineWorkspace && { userId, workspaceId: machineWorkspace }
    if (machine) await (await import('../cloud-computer/thread-machines')).lockTaskMachine(tx, machine, input.issueId)
    const { task: current, initializeDelegate, pendingSpec } = await lockDispatchTask(tx, userId, input)
    let task = current
    let sourceEventId = input.sourceEventId ?? (pendingSpec ? task?.sourceEventId : undefined)
    if (!sourceEventId) {
      sourceEventId = factoryEventId('dispatch-source', `${userId}:${key}`)
      await tx.query(`INSERT INTO coordinator_events (id,"userId","botId","issueId",kind,"dedupeKey",payload) VALUES ($1,$2,$3,$4,'user_message',$5,$6) ON CONFLICT DO NOTHING`, [sourceEventId, userId, input.botId, input.issueId, `factory-dispatch:${key}`, JSON.stringify({ text: input.note?.trim() || 'Run this task.', source: 'host_dispatch' })])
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
    const awaitingStop = replacement && await stopPrimary(tx, userId, input.issueId, task, replacement)
    // The acknowledged Run's sandbox can still be running. A new root cannot
    // adopt a different thread's machine, so wait for it to park before admission.
    if (machine) await (await import('../cloud-computer/thread-machines')).assertTaskMachineAvailable(
      tx, machine, input.issueId, awaitingStop ? replacement.runId : undefined)
    if (task && !input.previousRunId && !pendingSpec && !['cancelled','revoked'].includes(task.status)) {
      await runtime.store.apply(userId, factoryBinding(task), factoryEventId('replace-thread', key), { action: 'cancel', reason: 'The person requested a new thread.', internal: true }, tx)
      task = undefined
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
      else if (['review','verify','monitor','approval'].includes(task.stage) && ['failed','blocked','waiting','pending'].includes(task.status)) {
        // Generic thread dispatch shares the host lifecycle's repair budget.
        // An authenticated new owner epoch already advanced to execute above.
        task = await runtime.store.lockTask(tx, userId, task.id)
        await checkFactoryRepairBudget(tx, task)
        task = (await runtime.store.apply(userId, factoryBinding(task), factoryEventId('continue-repair', key), { action: 'repair', reason: input.note?.slice(0, 4000) || 'Revise the candidate.' }, tx)).task
      } else if (task.status === 'passed') task = undefined
      if (task && (task.stage !== 'execute' || task.status !== 'pending')) throw new FactoryError('factoryRunStillActive')
    } else if (!pendingSpec) task = undefined
    if (!task) task = (await runtime.store.route(userId, { issueId: input.issueId, eventId: factoryEventId('host-route', key), sourceEventId, needsSpec: Boolean(input.needsSpec), rationale: 'Authenticated task dispatch; placement and model selected by the host.' }, tx)).task
    await existing?.prepareAttempt?.(tx, task)
    const dispatch = createFactoryDispatch(pool, runtime.store, input.queue, { ...defaultFactoryDispatchAdapters, previousRunId: input.previousRunId })
    const result = await dispatch(userId, { binding: factoryBinding(task), agentId: input.agentId, deviceRepoId: input.deviceRepoId, ...(input.note ? { note: input.note } : {}) }, tx)
      .catch(error => {
        if (awaitingStop && error instanceof ActionFailureError && error.code === 'runAlreadyActive' && error.params?.runId === replacement.runId) return null
        throw error
      })
    if (awaitingStop || !result) {
      await tx.query('ROLLBACK TO SAVEPOINT pending_stop')
      await tx.query('COMMIT')
      return null
    }
    if (replacement) {
      if (!await linkThreadReplacement(tx, userId, input.issueId, replacement, result.runId)) throw new ActionFailureError('threadReplaced')
      await runListChanged(tx, replacement.rootRunId)
      await runChanged(tx, replacement.rootRunId)
    }
    if (initializeDelegate) await initializeDelegate(result.runId)
    const threadRequestKey = `thread:${input.previousRunId}:${sourceEventId}`
    if (input.previousRunId && (input.key === threadRequestKey || input.key === `coordinator:${threadRequestKey}`))
      await linkReplyVersionResult(tx, { sourceEventId, admissionRunId: input.previousRunId, userId, resultRunId: result.runId, issueId: input.issueId })
    await tx.query('INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4)', [task.id, receiptId, JSON.stringify({ key, digest, sourceEventId }), JSON.stringify({ runId: result.runId })])
    if (!existing) {
      await tx.query('COMMIT')
      await notifyQueuedLocalRun(tx, userId, result.runId)
    }
    return { runId: result.runId }
  } catch (error) { if (!existing) await tx.query('ROLLBACK'); throw error } finally { if (!existing) tx.release() }
  })
  const admitted = replacement ? await (await import('../task-dispatch-lock')).withTaskDispatchLock(userId, input.issueId, admit) : await admit()
  if (!admitted) throw new ActionFailureError('threadStopping')
  return admitted
}
