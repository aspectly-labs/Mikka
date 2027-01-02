import 'server-only'
import { isDeepStrictEqual } from 'node:util'
import { drizzle } from 'drizzle-orm/node-postgres'
import { splitChatFiles } from '@mikka/protocol/chat-attachments'
import { ownerReferences } from '../factory/worker-input'
import { FactoryError } from '../factory/contract'
import { AgentProfileError } from '../factory/agent-profile-definition'
import type { PoolClient } from 'pg'
import { ActionFailureError } from '../action-error'
import { ScheduleError } from '../schedules/contract'
import { WorkspaceError } from '../workspace-error'
import { pool, withDatabaseClient } from '../db'
import { afterDatabaseCommit } from '../db/commit-effects'
import { notifyDeviceWork } from '../device-gateway-notify'
import { foremanAvailable } from '../tenant-data/device-turns'
import type { ForemanStreamChunk, ThreadForemanInput, ThreadForemanResult } from '../eve/foreman/contract'
import { authorizeForemanDelegation, settleForemanTurn } from '../factory/foreman'
import { withFactoryTransaction } from '../factory/transaction'
import type { HostedRuntimeSnapshot } from '../hosted-model-selection'
import { publishThreadStream } from '../interop/thread-stream'
import { foremanStreamChanged } from '../live/factory'
import { threadReadChanged } from '../live/lists'
import { assertCredentialSafeChat, credentialChatFingerprints } from '../credentials/chat-guard'
import { assertNoSecret } from '../credentials/fingerprint'
import { credentialMasker, maskDeep } from '../secrets/mask'
import { writeTransaction } from '../operations/write-transaction'
import { withProjectResourceLease } from '../project-resources/store'
import { readThreadRepositories } from '../project-resources/thread-repositories'
import { requireTaskWorkspace } from '../task-workspace'
import { copyThreadOrganization } from '../tenant-data/work-thread-state'
import { failRemainingReplies } from '../tenant-data/standalone-replies'
import { acceptedWorkerResult, boundWorkerContext, previousWorkerReport } from '../tenant-data/foreman-work'
import { readOwnedThread } from '../thread-lifecycle-owner'
import { maskFactoryNote } from '../factory/note-mask'
import { runSecretMasker } from '../secrets/runtime'
import { foremanSettings } from './foreman-input'
import { admitChildThread, projectHomeResult } from './foreman-home'
import { extractValidForemanCards, reduceForemanStream } from './foreman-stream'
import { enqueueChildThreadCheckout } from './thread-checkout'
import { enqueueForemanWork, type WorkerRequest } from './foreman-work'
import { mergeReferenceContext, pinnedThreadRepositories } from './repo-file-mentions-query'

type Turn = WorkerRequest & {
  runtime: HostedRuntimeSnapshot
  home_event_id: string | null
  session_id: string | null
  execution_device_id: string | null
  execution_token_id: string | null
  continuation: Awaited<ReturnType<typeof boundWorkerContext>> | null
  outcome: string | null
  active: boolean
  stop_requested_at: Date | null
}

async function turn(client: Pick<PoolClient, 'query'>, input: ThreadForemanInput, lock = false): Promise<Turn> {
  const { ownerId, workspaceId, botId, threadId, attemptId } = input
  const { rows: [row] } = await client.query<Turn>(`SELECT f.*,a.output->'continuation' AS continuation,
      ft."attemptId"=a.id AND a."runId" IS NULL AND a.stage='clarify' AS active
    FROM factory_thread_turns f JOIN threads t ON t.id=f.thread_id AND t.owner_id=f.owner_id AND t.bot_id=f.bot_id
      AND t.workspace_id=f.workspace_id AND t.environment_id=f.environment_id AND t.archived_at IS NULL
      AND ((t.kind='work' AND f.home_event_id IS NULL) OR (t.kind='bot_home' AND f.home_event_id=f.attempt_id AND f.runtime->>'harness'='ai_sdk'))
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
  return {previousWork:{stage,status,summary:masked}}
}

export async function readForemanTurn(input: ThreadForemanInput) {
  await requireTaskWorkspace(input.ownerId, input.workspaceId)
  const row = await turn(pool, input)
  if (row.execution_device_id || row.outcome || row.runtime.harness !== 'ai_sdk' || !row.runtime.model) throw new ActionFailureError('threadCannotContinue')
  const parsed = foremanSettings.parse(row.settings)
  const automation = parsed.automation
  const [reference] = automation ? [] : await ownerReferences(input.ownerId, input.workspaceId, row.message)
  const referencedFilesText = automation || !parsed.referencedFiles?.length
    ? null
    : await (await import('./repo-file-mentions')).formatReferencedFilesContext(
        input.ownerId,
        input.workspaceId,
        parsed.referencedFiles,
        pinnedThreadRepositories(parsed),
        { fetchSnippets: true },
      )
  const referenceContext = mergeReferenceContext([reference?.text, referencedFilesText])
  return {
    ...(referenceContext ? { referenceContext } : {}),
    ...(parsed.branchContext ? { branchContext: parsed.branchContext.transcript } : {}),
    ...await previousWorkForEve(pool, input, parsed.reference?.quote),
    ...(automation?.event ? { event: automation.event, eventSource: automation.source } : {}),
    ...(automation ? {
      factoryExecution: automation.factoryExecution,
      ...(automation.codeReview ? { codeReview: true as const } : {}),
      ...(automation.readOnly || automation.codeReview || automation.factoryExecution.readOnly ? { readOnly: true as const } : {}),
    } : {}),
    message: row.message, runtime: row.runtime, sessionId: row.session_id, stopRequested: !!row.stop_requested_at,
  }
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

/** Acquire device and device_foremen locks in the same total order as foreman-intake before locking thread/turn rows. */
async function lockLiveDeviceForeman(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  device: Exclude<Authority, 'stop'>,
): Promise<string[] | null> {
  const { rows: [live] } = await client.query<{ models: string[] }>(`SELECT f.models FROM devices d
    JOIN device_foremen f ON f.device_id=d.id AND f.owner_id=d."ownerId"
    WHERE d.id=$1 AND d."ownerId"=$2 AND d.kind='local' AND d."removedAt" IS NULL
      AND f.token_id=$3 AND ${foremanAvailable}
    FOR SHARE OF d,f`, [device.deviceId, ownerId, device.tokenId])
  return live?.models ?? null
}

/** Persist bounded incremental streaming chunks on the active Foreman attempt and push live thread invalidation. */
function notifyInteropForeman(client: PoolClient, input: ThreadForemanInput, kind: 'delta' | 'status', workerRunId?: string) {
  afterDatabaseCommit(client, `interop-foreman-${kind}:${input.threadId}`, () =>
    publishThreadStream(input.threadId, { kind, runId: input.attemptId, extraKeys: workerRunId ? [workerRunId] : undefined }),
  )
}

export async function recordForemanStream(
  input: ThreadForemanInput,
  sessionId: string | null,
  chunks: readonly ForemanStreamChunk[],
  device?: Exclude<Authority, 'stop'>,
): Promise<boolean> {
  if ((!sessionId && !device) || !chunks.length) return false
  await requireTaskWorkspace(input.ownerId, input.workspaceId)
  // Load vault fingerprints outside row locks so no nested pool connection is held inside the transaction.
  const fingerprints = await credentialChatFingerprints(input.ownerId)
  return writeTransaction(pool, async client => {
    const liveModels = device ? await lockLiveDeviceForeman(client, input.ownerId, device) : null
    if (device && !liveModels) return false
    const row = await turn(client, input, true)
    if (row.outcome || row.stop_requested_at || row.session_id !== sessionId) return false
    if ((device?.deviceId ?? null) !== row.execution_device_id) return false
    if (device && (device.tokenId !== row.execution_token_id || !row.runtime.model || !liveModels!.includes(row.runtime.model))) {
      return false
    }
    const { rows: [attempt] } = await client.query<{ stream: unknown }>(
      `SELECT output->'foremanStream' AS stream FROM factory_attempts WHERE id=$1`, [input.attemptId])
    // Mask and check the accumulated stream state (not just the single batch) so tokens split across chunk boundaries cannot persist.
    const next = maskDeep(reduceForemanStream(attempt?.stream, chunks), credentialMasker)
    assertNoSecret(input.ownerId, next, fingerprints)
    await client.query(
      `UPDATE factory_attempts SET output=output || jsonb_build_object('foremanStream', $2::jsonb) WHERE id=$1`,
      [input.attemptId, JSON.stringify(next)],
    )
    await foremanStreamChanged(client, input.threadId, input.ownerId, input.workspaceId)
    notifyInteropForeman(client, input, 'delta')
    return true
  })
}

async function persistSettledForemanOutput(
  client: PoolClient,
  input: ThreadForemanInput,
  kind: string,
  result: ThreadForemanResult,
) {
  // Always clear ephemeral streaming deltas on settlement so the settled reply is never duplicated
  // and any streamed cards on a turn settling as execution/failed/cancelled never persist.
  const settledCards = (kind === 'answer' || kind === 'question') && 'cards' in result
    ? extractValidForemanCards(maskDeep(result.cards, credentialMasker), kind)
    : []
  if (settledCards.length) {
    await assertCredentialSafeChat(input.ownerId, settledCards, drizzle(client))
    await client.query(
      `UPDATE factory_attempts SET output=(output - 'foremanStream') || jsonb_build_object('foremanCards', $2::jsonb) WHERE id=$1`,
      [input.attemptId, JSON.stringify(settledCards)],
    )
    return
  }
  await client.query(`UPDATE factory_attempts SET output=output - 'foremanStream' WHERE id=$1`, [input.attemptId])
}

async function prepareChildThreadSettings(input: ThreadForemanInput, row: Turn): Promise<Record<string, unknown>> {
  const stripped = row.settings && typeof row.settings === 'object'
    ? Object.fromEntries(Object.entries(row.settings as Record<string, unknown>).filter(([key]) => key !== 'machine' && key !== 'model'))
    : {}
  if (row.home_event_id && !stripped.repositories) {
    const parsed = foremanSettings.parse(stripped)
    const scope = await readThreadRepositories(input.ownerId, input.workspaceId, row.environment_id, undefined,
      parsed.repositoryKey, Boolean(parsed.delivery || parsed.needsSpec))
    if (scope) Object.assign(stripped, scope)
  }
  return stripped
}

async function settle(client: PoolClient, input: ThreadForemanInput, sessionId: string | null,
  result: ThreadForemanResult, authority?: Authority, failureCode?: string) {
  const liveModels = authority && authority !== 'stop'
    ? await lockLiveDeviceForeman(client, input.ownerId, authority)
    : null
  const row = await turn(client, input, true)
  if (row.session_id !== sessionId) throw new ActionFailureError('threadReplaced')
  if (authority !== 'stop') {
    if ((authority?.deviceId ?? null) !== row.execution_device_id ||
        (authority && authority.tokenId !== row.execution_token_id))
      throw new ActionFailureError('threadReplaced')
    if (authority && !row.outcome && (!row.runtime.model || !liveModels?.includes(row.runtime.model))) {
      throw new ActionFailureError('threadReplaced')
    }
  }
  if (row.outcome) return
  const { delivery, needsSpec, reference, automation } = foremanSettings.parse(row.settings)
  const sealedReadOnly = Boolean(automation?.codeReview || automation?.readOnly || automation?.factoryExecution.readOnly)
  const { kind: outcome } = result
  // A device result must respect the same limits as Eve's structured reply.
  const { text, files } = splitChatFiles(row.message)
  const directReply = outcome === 'answer' || outcome === 'question'
  const readOnlyEscalation = sealedReadOnly && (outcome === 'execution' || outcome === 'question')
  const research = outcome === 'research' || (files.length > 0 && !text.trim())
  const kind = row.stop_requested_at ? 'cancelled'
    : (files.length && directReply) || readOnlyEscalation ? 'failed' : outcome === 'research' ? 'execution' : outcome
  const effectiveFailureCode = kind === 'failed'
    ? failureCode ?? (readOnlyEscalation ? 'threadCannotContinue' : 'coordinatorUnavailable')
    : null
  if ((kind === 'question' || kind === 'answer' || kind === 'execution') && !result.text.trim())
    throw new ActionFailureError('validationGeneric')
  const previous = row.continuation
  if (kind === 'execution' && previous?.issueId) {
    // A merge may have arrived during triage without changing the task's
    // revision. Recheck the original worker and the receipt under lock.
    const source = await readOwnedThread(client,input)
    if (previous.runId !== source?.latestRunId) throw new ActionFailureError('threadReplaced')
    const current = await boundWorkerContext(client,{...input,environmentId:row.environment_id},previous.runId,true)
    if (!isDeepStrictEqual(previous,current)) throw new ActionFailureError('threadReplaced')
  }
  if (reference && kind === 'execution') throw new ActionFailureError('threadCannotContinue')
  const automationOutcome = automation?.factoryExecution.outcome === 'detect'
    ? (automation.factoryExecution.githubWriteAllowed ? 'pull_request' : 'deliverable')
    : automation?.factoryExecution.outcome
  const delegationOutcome = research || sealedReadOnly || delivery === 'report' ? 'answer'
    : delivery === 'pull_request' ? 'pull_request'
    : automationOutcome ?? 'deliverable'
  const decision = kind === 'execution' ? await authorizeForemanDelegation(client, input, input.attemptId, {
    outcome: delegationOutcome,
    needsSpec: !research && !sealedReadOnly && needsSpec === true,
  }) : null
  await settleForemanTurn(client, input, input.attemptId, kind)
  await persistSettledForemanOutput(client, input, kind, result)
  const work = decision && (row.home_event_id || (previous && !decision.continuation))
    ? await admitChildThread(client,input,row.environment_id,row.message,decision) : input
  const child = work.threadId !== input.threadId
  // Worker selection and queueing must observe one snapshot and must not
  // wait for a second connection while holding the parent's task locks.
  let childSettings: Record<string, unknown> | undefined
  const worker = decision ? await withDatabaseClient(client, async () => {
    if (child && previous?.accepted) {
      const {issueId,runId,title,summary} = await acceptedWorkerResult(client,input,previous)
      const mask = await runSecretMasker(runId)
      row.acceptedWork = {issueId,runId,title:maskFactoryNote(title,mask),
        ...(summary ? {summary:maskFactoryNote(summary,mask)} : {})}
    }
    if (child) childSettings = await prepareChildThreadSettings(input, row)
    return enqueueForemanWork(client, work, child && childSettings ? { ...row, settings: childSettings } : row, decision, result.text)
  }) : null
  if (worker) await client.query(...copyThreadOrganization(work, worker.runId))
  const response = kind === 'answer' || kind === 'question' ? result.text : null
  await client.query(`UPDATE factory_thread_turns SET outcome=$2,response=$3,worker_run_id=$4,failure_code=$5,finished_at=clock_timestamp()
    WHERE attempt_id=$1`, [input.attemptId,kind,response,worker?.runId ?? null,effectiveFailureCode])
  // Publish the new device snapshot after commit. A cancelled turn disappears
  // and the next queued conversation, if any, becomes visible.
  if (row.execution_device_id) afterDatabaseCommit(client, 'foreman:' + row.execution_device_id,
    () => notifyDeviceWork(row.execution_device_id))
  // The queue may have acknowledged receipt before asynchronous device
  // dispatch. Record the worker once it actually exists, on this claim only.
  await client.query(`UPDATE thread_queued_messages q SET status='sent',"sentRunId"=$4
    WHERE q.id=$1 AND q."userId"=$2 AND q."workspaceId"=$3 AND q."claimMode"='afterRun'
      AND q.status IN ('delivering','sent') AND q."sentRunId" IS NULL AND q."systemEvent" IS NULL
      AND EXISTS (SELECT 1 FROM factory_attempts a WHERE a.id=$5
        AND a.output#>>'{continuation,runId}'=q."claimRunId"::text)`,
    [row.request_id,input.ownerId,input.workspaceId,worker?.runId ?? null,input.attemptId])
  if (child && worker) {
    const persistedSettings = childSettings ?? {}
    await client.query(`INSERT INTO factory_thread_turns (attempt_id,thread_id,owner_id,workspace_id,bot_id,environment_id,
        request_id,request_hash,message,settings,runtime,execution_device_id,outcome,worker_run_id,created_at,finished_at)
      SELECT $2,$3,owner_id,workspace_id,bot_id,environment_id,$2,request_hash,message,$5::jsonb,runtime,execution_device_id,
        'execution',$4,created_at,finished_at FROM factory_thread_turns WHERE attempt_id=$1`,
    [input.attemptId,work.attemptId,work.threadId,worker.runId,JSON.stringify(persistedSettings)])
    await enqueueChildThreadCheckout(client, {
      attemptId: work.attemptId, threadId: work.threadId, ownerId: input.ownerId, workspaceId: input.workspaceId,
      botId: input.botId, environmentId: row.environment_id, workerDeviceId: worker.deviceId, settings: persistedSettings,
    })
  }
  if(row.home_event_id) await projectHomeResult(client,input,
    kind==='cancelled'?{kind,text:''}:kind==='execution'?{kind,text:result.text}:result, row.runtime.model, worker?.runId, effectiveFailureCode ?? undefined)
  await client.query('UPDATE threads SET updated_at=clock_timestamp() WHERE id=$1', [input.threadId])
  await threadReadChanged(client, input.ownerId, input.workspaceId)
  notifyInteropForeman(client, input, 'status', worker?.runId)
  if (previous) {
    if (kind === 'failed' || kind === 'cancelled') await failRemainingReplies(client, input)
    // Neither an answer nor a separate assignment will produce another
    // completion on the original thread to drain its remaining messages.
    if (kind === 'answer' || child) return {
      wake: async () => {
        await worker?.wake()
        await (await import('../run-completion-effects')).wakeThreadDelivery(input.ownerId, previous.runId)
      },
    }
  }
  return worker
}

function threadFailureCode(error: unknown) {
  if (error instanceof ActionFailureError) return error.code
  if (error instanceof ScheduleError) return error.code
  if (error instanceof WorkspaceError) return error.code === 'workspaceAccessDenied' ? error.code : 'threadCannotContinue'
  if (error instanceof FactoryError) return 'threadCannotContinue'
  if (error instanceof AgentProfileError) {
    if (error.code === 'agentHarnessMissing' || error.code === 'executionPlaceInvalid' ||
        error.code === 'workerSetupRequired' || error.code === 'executionReviewDeviceMismatch') return error.code
    if (error.code === 'agentProfilePinConflict') return 'executionPlaceInvalid'
    if (error.code !== 'agentProfileModelUnavailable') return 'threadCannotContinue'
    if (error.detail && ['missing','removed','expired','paused','key_refused','quota','balance'].includes(error.detail))
      return 'executionAccountUnavailable'
    return 'threadModelUnavailable'
  }
  throw error
}

export async function finishForemanTurn(input: ThreadForemanInput, sessionId: string | null, result: ThreadForemanResult,
  device?: Exclude<Authority, 'stop'>) {
  if (!sessionId && !device) throw new ActionFailureError('validationGeneric')
  const committed = await withProjectResourceLease(input.ownerId, input.workspaceId, async () => {
    if (result.kind !== 'execution' && result.kind !== 'research') return writeTransaction(pool, client => settle(client, input, sessionId, result, device))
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
