import 'server-only'
import { FactoryError } from '../factory/contract'
import { AgentProfileError } from '../factory/agent-profile-definition'
import type { PoolClient } from 'pg'
import { ActionFailureError } from '../action-error'
import { pool, withDatabaseClient } from '../db'
import type { ThreadForemanInput, ThreadForemanResult } from '../eve/foreman/contract'
import { authorizeForemanDelegation, settleForemanTurn } from '../factory/foreman'
import { withFactoryTransaction } from '../factory/transaction'
import type { HostedRuntimeSnapshot } from '../hosted-model-selection'
import { threadReadChanged } from '../live/lists'
import { writeTransaction } from '../operations/write-transaction'
import { withProjectResourceLease } from '../project-resources/store'
import { requireTaskWorkspace } from '../task-workspace'
import { copyThreadOrganization } from '../tenant-data/work-thread-state'
import { failRemainingReplies } from '../tenant-data/standalone-replies'
import { previousWorkerReport } from '../tenant-data/foreman-work'
import { maskFactoryNote } from '../factory/note-mask'
import { runSecretMasker } from '../secrets/runtime'
import { foremanSettings } from './foreman-input'
import { admitChildThread, projectHomeResult } from './foreman-home'
import { enqueueForemanWork, type WorkerRequest } from './foreman-work'

type Turn = WorkerRequest & {
  runtime: HostedRuntimeSnapshot
  home_event_id: string | null
  session_id: string | null
  execution_device_id: string | null
  lease_token_id: string | null
  lease_valid: boolean
  previous_run_id: string | null
  outcome: string | null
  active: boolean
  stop_requested_at: Date | null
}

async function turn(client: Pick<PoolClient, 'query'>, input: ThreadForemanInput, lock = false): Promise<Turn> {
  const { ownerId, workspaceId, botId, threadId, attemptId } = input
  const { rows: [row] } = await client.query<Turn>(`SELECT f.*,a.output#>>'{continuation,runId}' AS previous_run_id,f.lease_until > clock_timestamp() AS lease_valid,
      ft."attemptId"=a.id AND a."runId" IS NULL AND a.stage='clarify' AS active
    FROM factory_thread_turns f JOIN threads t ON t.id=f.thread_id AND t.owner_id=f.owner_id AND t.bot_id=f.bot_id
      AND t.workspace_id=f.workspace_id AND t.environment_id=f.environment_id AND t.archived_at IS NULL
      AND ((t.kind='work' AND f.home_event_id IS NULL) OR (t.kind='bot_home' AND f.home_event_id=f.attempt_id))
    JOIN bots b ON b.id=t.bot_id AND b."ownerId"=t.owner_id AND b."workspaceId"=t.workspace_id
      AND b."environmentId"=t.environment_id AND b."archivedAt" IS NULL
    JOIN factory_attempts a ON a.id=f.attempt_id
    JOIN factory_tasks ft ON ft.id=a."taskId" AND ft."threadId"=t.id AND ft."userId"=t.owner_id
      AND ft."workspaceId"=t.workspace_id AND ft."botId"=t.bot_id AND ft."issueId" IS NULL
    WHERE f.owner_id=$1 AND f.workspace_id=$2 AND f.bot_id=$3 AND f.thread_id=$4 AND f.attempt_id=$5
    ${lock ? 'FOR UPDATE OF f,t,ft,a' : ''}`, [ownerId,workspaceId,botId,threadId,attemptId])
  if (!row) throw new ActionFailureError('runNotFound')
  if (!row.active && !row.outcome) throw new ActionFailureError('threadReplaced')
  return row
}

export async function previousWorkForEve(client: Pick<PoolClient,'query'>, input:ThreadForemanInput, quote?: string | null) {
  if (quote != null) return { quote }
  const report = await previousWorkerReport(client,input)
  if (!report) return {}
  const {runId,stage,status,summary}=report
  const masked = maskFactoryNote(summary,await runSecretMasker(runId))
  return {previousWork:{stage,status,summary:masked.slice(0,6_000)}}
}

export async function readForemanTurn(input: ThreadForemanInput) {
  await requireTaskWorkspace(input.ownerId, input.workspaceId)
  const row = await turn(pool, input)
  if (row.execution_device_id || row.outcome || row.runtime.harness !== 'ai_sdk' || !row.runtime.model) throw new ActionFailureError('threadCannotContinue')
  return { ...await previousWorkForEve(pool,input,foremanSettings.parse(row.settings).reference?.quote), message: row.message, runtime: row.runtime, sessionId: row.session_id, stopRequested: !!row.stop_requested_at }
}

export async function bindForemanSession(input: ThreadForemanInput, sessionId: string) {
  if (!sessionId) throw new ActionFailureError('validationGeneric')
  await requireTaskWorkspace(input.ownerId, input.workspaceId)
  await writeTransaction(pool, async client => {
    const row = await turn(client, input, true)
    if (row.execution_device_id || row.outcome || (row.session_id && row.session_id !== sessionId)) throw new ActionFailureError('threadReplaced')
    await client.query('UPDATE factory_thread_turns SET session_id=$2 WHERE attempt_id=$1', [input.attemptId, sessionId])
  })
}

type Authority = { deviceId: string; tokenId: string } | 'stop'

async function settle(client: PoolClient, input: ThreadForemanInput, sessionId: string | null,
  result: ThreadForemanResult, authority?: Authority, failureCode?: string) {
  if (authority && authority !== 'stop') {
    // Configuration and lease completion take the device lock first.
    await client.query('SELECT id FROM devices WHERE id=$1 AND "ownerId"=$2 FOR SHARE', [authority.deviceId,input.ownerId])
  }
  const row = await turn(client, input, true)
  if (row.session_id !== sessionId) throw new ActionFailureError('threadReplaced')
  if (authority !== 'stop') {
    if ((authority?.deviceId ?? null) !== row.execution_device_id ||
        (authority && (authority.tokenId !== row.lease_token_id || (!row.outcome && !row.lease_valid))))
      throw new ActionFailureError('threadReplaced')
    if (authority && !row.outcome) {
      const { rowCount } = await client.query(`SELECT 1 FROM devices d
        JOIN device_foremen p ON p.device_id=d.id AND p.owner_id=d."ownerId"
        WHERE d.id=$1 AND d."ownerId"=$2 AND d.kind='local' AND d.enabled AND d."removedAt" IS NULL
          AND $3=ANY(p.models) FOR SHARE OF d,p`, [authority.deviceId,input.ownerId,row.runtime.model])
      if (!rowCount) throw new ActionFailureError('threadReplaced')
    }
  }
  if (row.outcome) return
  const kind = row.stop_requested_at ? 'cancelled' : result.kind
  if ((kind === 'question' || kind === 'answer' || kind === 'execution') && !result.text.trim())
    throw new ActionFailureError('validationGeneric')
  const {delivery, reference}=foremanSettings.parse(row.settings)
  if (reference && kind === 'execution') throw new ActionFailureError('threadCannotContinue')
  const decision=kind==='execution'?await authorizeForemanDelegation(client,input,input.attemptId,{
    outcome:delivery?'pull_request':'deliverable',needsSpec:delivery==='plan',
  }):null
  await settleForemanTurn(client, input, input.attemptId, kind)
  const work = decision && row.home_event_id
    ? await admitChildThread(client,input,row.environment_id,row.message,decision) : input
  // Worker selection and queueing must observe one snapshot and must not
  // wait for a second connection while holding the parent's task locks.
  const worker = decision ? await withDatabaseClient(client, () => enqueueForemanWork(client, work, row, result.text, decision)) : null
  if (worker) await client.query(...copyThreadOrganization(work, worker.runId))
  const response = kind === 'answer' || kind === 'question' ? result.text : null
  await client.query(`UPDATE factory_thread_turns SET outcome=$2,response=$3,worker_run_id=$4,failure_code=$5,finished_at=clock_timestamp()
    WHERE attempt_id=$1`, [input.attemptId,kind,response,worker?.runId ?? null,kind === 'failed' ? failureCode ?? 'coordinatorUnavailable' : null])
  // The queue may have acknowledged receipt before asynchronous device
  // dispatch. Record the worker once it actually exists, on this claim only.
  await client.query(`UPDATE thread_queued_messages q SET status='sent',"sentRunId"=$4
    WHERE q.id=$1 AND q."userId"=$2 AND q."workspaceId"=$3 AND q."claimMode"='afterRun'
      AND q.status IN ('delivering','sent') AND q."sentRunId" IS NULL AND q."systemEvent" IS NULL
      AND EXISTS (SELECT 1 FROM factory_attempts a WHERE a.id=$5
        AND a.output#>>'{continuation,runId}'=q."claimRunId"::text)`,
    [row.request_id,input.ownerId,input.workspaceId,worker?.runId ?? null,input.attemptId])
  if (row.home_event_id && worker) {
    await client.query(`INSERT INTO factory_thread_turns (attempt_id,thread_id,owner_id,workspace_id,bot_id,environment_id,
        request_id,request_hash,message,settings,runtime,execution_device_id,outcome,worker_run_id,created_at,finished_at)
      SELECT $2,$3,owner_id,workspace_id,bot_id,environment_id,$2,request_hash,message,settings,runtime,execution_device_id,
        'execution',$4,created_at,finished_at FROM factory_thread_turns WHERE attempt_id=$1`,
    [input.attemptId,work.attemptId,work.threadId,worker.runId])
  }
  if(row.home_event_id) await projectHomeResult(client,input,
    kind==='cancelled'?{kind,text:''}:result, row.runtime.model, worker?.runId, failureCode)
  await client.query('UPDATE threads SET updated_at=clock_timestamp() WHERE id=$1', [input.threadId])
  await threadReadChanged(client, input.ownerId, input.workspaceId)
  if (row.previous_run_id) {
    const runId = row.previous_run_id
    if (kind === 'failed' || kind === 'cancelled') await failRemainingReplies(client, input)
    // Answers have no new worker whose completion would drain the queue.
    // A question, on the other hand, must wait for the owner's own reply.
    if (kind === 'answer') return {
      wake: async () => (await import('../run-completion-effects')).wakeThreadDelivery(input.ownerId, runId),
    }
  }
  return worker
}

function threadFailureCode(error: unknown) {
  if (error instanceof ActionFailureError) return error.code
  if (error instanceof FactoryError) return 'threadCannotContinue'
  if (error instanceof AgentProfileError) {
    if (error.code === 'agentHarnessMissing') return error.code
    if (error.code !== 'agentProfileModelUnavailable') return 'threadCannotContinue'
    if (error.detail && ['missing','removed','expired','paused','key_refused','quota','balance'].includes(error.detail))
      return 'executionAccountUnavailable'
    return 'threadModelUnavailable'
  }
  throw error
}

export async function finishForemanTurn(input: ThreadForemanInput, sessionId: string, result: ThreadForemanResult,
  device?: Exclude<Authority, 'stop'>) {
  if (!sessionId) throw new ActionFailureError('validationGeneric')
  const committed = await withProjectResourceLease(input.ownerId, input.workspaceId, async () => {
    if (result.kind !== 'execution') return writeTransaction(pool, client => settle(client, input, sessionId, result, device))
    try {
      return await withFactoryTransaction(pool, client => settle(client, input, sessionId, result, device))
    } catch (error) {
      // Dispatch, including the issue and its repository claim, rolled back.
      // Persist the failure only against this exact still-current attempt.
      const failure = threadFailureCode(error)
      return writeTransaction(pool, client => settle(client, input, sessionId, { kind: 'failed', text: '' },device,failure))
    }
  })
  if (committed) await committed.wake()
}

export async function failUnopenedForeman(input: ThreadForemanInput) {
  await writeTransaction(pool, async client => {
    const row = await turn(client, input, true)
    if (!row.execution_device_id && !row.session_id && !row.outcome) await settle(client, input, null, { kind: 'failed', text: '' })
  })
}

export async function cancelPendingTurn(client: PoolClient, ownerId: string, workspaceId: string, threadId: string, attemptId: string) {
    const { rows: [target] } = await client.query<{ bot_id: string }>(
      'SELECT bot_id FROM factory_thread_turns WHERE thread_id=$1 AND owner_id=$2 AND workspace_id=$3 AND attempt_id=$4',
      [threadId,ownerId,workspaceId,attemptId])
    if (!target) throw new ActionFailureError('runNotFound')
    const scope = { ownerId, workspaceId, botId: target.bot_id, threadId, attemptId }
    const row = await turn(client, scope, true)
    if (row.outcome) throw new ActionFailureError('threadReplaced')
    await client.query('UPDATE factory_thread_turns SET stop_requested_at=coalesce(stop_requested_at,now()) WHERE attempt_id=$1', [attemptId])
    if (row.session_id && !row.execution_device_id) return scope
    await settle(client, scope, row.session_id, { kind: 'cancelled', text: '' }, 'stop')
}

export async function stopForemanTurn(ownerId: string, workspaceId: string, threadId: string, attemptId: string) {
  const input = await writeTransaction(pool, client => cancelPendingTurn(client,ownerId,workspaceId,threadId,attemptId))
  if (input) {
    const { stopThreadForeman } = await import('../eve/foreman/driver')
    try { await stopThreadForeman(input) }
    catch (error) {
      // A callback can commit the requested cancellation before Eve reads
      // the attempt. Only that exact committed result acknowledges Stop.
      if ((await turn(pool, input)).outcome !== 'cancelled') throw error
    }
  }
  return { stoppedRunIds: [], stoppedTurnId: attemptId }
}
