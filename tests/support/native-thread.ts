import assert from 'node:assert/strict'
import { deviceForemanCommand } from '@mikka/protocol/device'
import { createHash } from 'node:crypto'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import { splitChatFiles } from '@mikka/protocol/chat-attachments'
import { ActionFailureError } from '../../lib/action-error'
import { messageReferences } from '../../lib/composer-references'
import { ensureCoordinatorBot } from '../../lib/computer/auto-runtime'
import { assertCredentialSafeChat } from '../../lib/credentials/chat-guard'
import { pool } from '../../lib/db'
import { agentRuns, agents, bots } from '../../lib/db/schema'
import { readOrder } from '../../lib/model-order-candidates'
import { unavailableReferences } from '../../lib/message-references'
import { factoryEventId } from '../../lib/factory/event-id'
import { withFactoryTransaction } from '../../lib/factory/transaction'
import { withProjectResourceLease } from '../../lib/project-resources/store'
import { readOwnedBotEnvironment } from '../../lib/tenant-data/bot-ownership'
import { enqueueThreadWorker, wakeThreadExecution } from '../../lib/threads/standalone'
import { seedWorkerAssignments } from './worker-routing'
import type { TaskDestination } from '../../lib/task-destination'
import type { TaskRunSettings } from '../../lib/task-run-settings-schema'
import type { FactoryThreadStart } from '../../lib/threads/foreman-input'
import { createThread } from '../../lib/threads/store'

async function resolveStartThreadBinding(
  userId: string,
  workspaceId: string,
  requestedBotId: string | null,
  requestedEnvironmentId: string | null,
): Promise<{ botId: string; environmentId: string }> {
  const owner = { ownerId: userId, workspaceId }
  if (requestedBotId !== null) {
    const bot = await readOwnedBotEnvironment(pool, owner, requestedBotId)
    if (!bot) throw new ActionFailureError('botNotFound')
    if (!bot.environmentId) throw new ActionFailureError('botEnvironmentUnavailable')
    const boundEnv = bot.environmentId.toLowerCase()
    if (requestedEnvironmentId !== null && requestedEnvironmentId !== boundEnv) {
      throw new ActionFailureError('validationGeneric')
    }
    return { botId: requestedBotId, environmentId: boundEnv }
  }
  if (requestedEnvironmentId !== null) {
    const [bot, another] = await drizzle(pool)
      .select({ id: bots.id, environmentId: bots.environmentId })
      .from(bots)
      .where(and(
        eq(bots.ownerId, owner.ownerId),
        eq(bots.workspaceId, owner.workspaceId),
        eq(bots.environmentId, requestedEnvironmentId),
        isNull(bots.archivedAt),
      ))
      .limit(2)
    if (!bot || another) throw new ActionFailureError('botNotFound')
    return { botId: bot.id.toLowerCase(), environmentId: requestedEnvironmentId }
  }
  // Default Coordinator bootstrap can create the workspace's default Environment.
  // That write must finish before the read/admission resource lease exists.
  const defaultBotId = (await ensureCoordinatorBot(pool, { userId, workspaceId })).toLowerCase()
  const bot = await readOwnedBotEnvironment(pool, owner, defaultBotId)
  if (!bot) throw new ActionFailureError('botNotFound')
  if (!bot.environmentId) throw new ActionFailureError('botEnvironmentUnavailable')
  return { botId: defaultBotId, environmentId: bot.environmentId.toLowerCase() }
}

async function admissionReceipt(database: typeof pool | PoolClient, userId: string, workspaceId: string, key: string, fingerprint: string) {
  const [prior] = await drizzle(database).select({
    fingerprint: agentRuns.dispatchFingerprint, threadId: agentRuns.threadId,
    workspaceId: agentRuns.workspaceId, deletedAt: agentRuns.deletedAt,
  }).from(agentRuns).where(and(eq(agentRuns.userId, userId), eq(agentRuns.dispatchKey, key)))
  if (!prior) return
  if (prior.workspaceId !== workspaceId || prior.fingerprint !== fingerprint || !prior.threadId || prior.deletedAt)
    throw new ActionFailureError('submissionConflict')
  return { threadId: prior.threadId, duplicate: true as const }
}

type NativeThreadFixture = Pick<FactoryThreadStart,
  'expectedOwnerId' | 'expectedWorkspaceId' | 'requestId' | 'message' | 'environmentId' | 'repositoryKey'> & {
  botId?: string | null
  research?:boolean
  machine: Extract<TaskDestination, { kind: 'device' }>
  model?: TaskRunSettings['model']
}

/** Seed a worker using a real Foreman grant and the native queue. */
export async function seedNativeThread(reader: { id: string }, workspaceId: string, input: NativeThreadFixture) {
  const { expectedOwnerId, expectedWorkspaceId, requestId, message, machine,
    botId = null, environmentId = null, model, repositoryKey } = input
  const userId = reader.id
  if (userId !== expectedOwnerId) throw new ActionFailureError('authRequired')
  if (workspaceId !== expectedWorkspaceId.toLowerCase()) throw new ActionFailureError('workspaceAccessDenied')
  if (splitChatFiles(message).files.length) throw new ActionFailureError('messageRequired')
  const requestedBotId = botId?.toLowerCase() ?? null
  const requestedEnvironmentId = environmentId?.toLowerCase() ?? null
  const key = 'standalone:' + requestId.toLowerCase()
  // Keep the original request serialization when no Bot was specified. An
  // accepted request must replay even if the default Bot has since changed.
  const request = { userId, workspaceId, message, machine, environmentId: requestedEnvironmentId, model, repositoryKey,
    research:input.research,botId: requestedBotId ?? undefined }
  const fingerprint = createHash('sha256').update(JSON.stringify(request)).digest('hex')
  const receipt = await admissionReceipt(pool, userId, workspaceId, key, fingerprint)
  if (receipt) return receipt
  const binding = await resolveStartThreadBinding(userId, workspaceId, requestedBotId, requestedEnvironmentId)
  const params = {
    userId, workspaceId, botId: binding.botId, message, machine,
    environmentId: binding.environmentId, repositoryKey,
  }
  const modelName = 'test-foreman'
  const result = await withProjectResourceLease(reader, workspaceId, () => withFactoryTransaction(pool, async client => {
    const tx = drizzle(client)
    // Serialize before creating the Thread. The existing owner/dispatch key
    // unique index also fences retries from another workspace.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${userId + ':' + key}, 0))`)
    const prior = await admissionReceipt(client, userId, workspaceId, key, fingerprint)
    if (prior) return prior
    const currentBot = await readOwnedBotEnvironment(client, { ownerId: userId, workspaceId }, params.botId, 'share')
    if (!currentBot) throw new ActionFailureError('botNotFound')
    if (currentBot.environmentId?.toLowerCase() !== params.environmentId) {
      throw new ActionFailureError('botEnvironmentUnavailable')
    }
    await assertCredentialSafeChat(userId, message)
    if (messageReferences(message).length && (await unavailableReferences({ userId, workspaceId }, message)).length)
      throw new ActionFailureError('referenceBroken')
    const thread = await createThread(tx, {
      workspaceId, ownerId: userId, botId: params.botId, environmentId: params.environmentId,
    })
    const { admitForemanTurn, authorizeForemanDelegation, settleForemanTurn } = await import('../../lib/factory/foreman')
    const scope = { threadId: thread.id, ownerId: userId, workspaceId, botId: params.botId }
    const { attemptId } = await admitForemanTurn(client, scope, crypto.randomUUID())
    await authorizeForemanDelegation(client, scope, attemptId, { outcome: input.research ? 'answer' : 'deliverable', needsSpec: false })
    await settleForemanTurn(client, scope, attemptId, 'execution')
    // The device and model are fixture setup, never Foreman message settings.
    // Every caller provides a single eligible registration and account.
    const registrations = await tx.select({ id: agents.id, harness: agents.harness }).from(agents).where(and(
      eq(agents.userId, userId), eq(agents.deviceId, machine.deviceId), machine.agentId ? eq(agents.id, machine.agentId) : undefined,
    ))
    assert.equal(registrations.length, 1)
    const [agent] = registrations
    const { entries } = await readOrder(client, scope)
    const eligible = entries.filter(entry => entry.harness === agent.harness && (!model || entry.model === model.id))
    assert.equal(eligible.length, 1)
    const [entry] = eligible
    await seedWorkerAssignments(client, scope, {
      place: 'device', deviceId: machine.deviceId, agentId: agent.id, harness: entry.harness,
      model: entry.model, source: entry.source, effort: model?.effort,
    })
    const runId = await enqueueThreadWorker(client, { ...params, threadId: thread.id }, key, fingerprint, attemptId)
    const settings = { repositoryKey,
      foremanModel:{id:'device:'+machine.deviceId+':'+modelName}}
    await client.query(`INSERT INTO factory_thread_turns (attempt_id,thread_id,owner_id,workspace_id,bot_id,environment_id,
      request_id,request_hash,message,settings,runtime,execution_device_id,outcome,worker_run_id,created_at,finished_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'execution',$13,clock_timestamp(),clock_timestamp())`,
    [attemptId,thread.id,userId,workspaceId,params.botId,params.environmentId,requestId,fingerprint,message,settings,
      {harness:'ai_sdk',model:modelName},machine.deviceId,runId])
    return { threadId: thread.id, runId, duplicate: false as const }
  }))
  if (!result.duplicate) {
    await pairForeman(userId, machine.deviceId, modelName)
    await wakeThreadExecution(userId, workspaceId, result.runId, machine.deviceId)
  }
  return { threadId: result.threadId, duplicate: result.duplicate }
}

// Queued replies can be delivered long after setup. Keep the same credential
// for configuration, reading the command and submitting its result.
function foremanActor(ownerId: string, deviceId: string) {
  return { ownerId, deviceId, tokenId: factoryEventId('test-foreman-token', deviceId) }
}

export async function pairForeman(ownerId: string, deviceId: string, model = 'test-foreman') {
  const { relayForeman } = await import('../../lib/threads/device-relay')
  const actor = foremanActor(ownerId, deviceId)
  assert.deepEqual(await relayForeman(actor, { action: 'configure', model }), { configured: true })
  return actor
}

export async function resumeNativeWorker(ownerId:string, runId:string, text:string, requestId:string=crypto.randomUUID(),
  workerModel?:import('../../lib/thread-model-choice').ThreadModelChoice, kind:'execution'|'research'='execution') {
  const {replyFactoryThread}=await import('../../lib/threads/foreman-intake')
  const {rows:[source]}=await drizzle(pool).execute<{thread_id:string;workspaceId:string;deviceId:string;attempt_id:string|null}>(sql`SELECT r.thread_id,r."workspaceId",r."deviceId",f.attempt_id
    FROM ${agentRuns} r LEFT JOIN factory_thread_turns f ON f.thread_id=r.thread_id AND f.owner_id=r."userId"
      AND f.workspace_id=r."workspaceId" AND f.bot_id=r."botId"
      AND f.created_at<COALESCE((SELECT submitted.created_at FROM factory_thread_turns submitted
        WHERE submitted.owner_id=f.owner_id AND submitted.request_id=${requestId}), 'infinity')
    WHERE r.id=${runId} AND r."userId"=${ownerId} ORDER BY f.created_at DESC LIMIT 1`)
  assert.ok(source)
  const {workspaceId,thread_id:threadId,deviceId,attempt_id:expectedTurnId}=source
  await pairForeman(ownerId,deviceId)
  const receipt = await replyFactoryThread({ownerId,workspaceId},{expectedOwnerId:ownerId,expectedWorkspaceId:workspaceId,
    threadId,expectedTurnId,expectedLatestRunId:runId,requestId,text,workerModel})
  if (receipt.duplicate) {
    const {rows:[known]}=await pool.query('SELECT worker_run_id FROM factory_thread_turns WHERE request_id=$1 AND owner_id=$2',[requestId,ownerId])
    assert.ok(known?.worker_run_id)
    return {runId:known.worker_run_id as string, continued:true}
  }
  return finishNativeDelegation(ownerId,threadId,deviceId,text,text,kind)
}

export async function finishNativeDelegation(ownerId:string,threadId:string,deviceId:string,text:string,brief = text,kind:'execution'|'research'='execution') {
  const { readDeviceForemanCommand, relayForeman } = await import('../../lib/threads/device-relay')
  const actor = foremanActor(ownerId, deviceId)
  const job = deviceForemanCommand.parse(await readDeviceForemanCommand(actor))
  assert.equal(job.ownerId, ownerId)
  assert.equal(job.threadId, threadId)
  assert.equal(job.message, text)
  const { attemptId } = job
  assert.deepEqual(await relayForeman(actor, { action: 'finish', attemptId, result: { kind, text: brief } }), { accepted: true })
  const {rows:[turn]}=await pool.query('SELECT outcome,failure_code,worker_run_id FROM factory_thread_turns WHERE attempt_id=$1',[attemptId])
  if(turn.outcome==='failed') throw new ActionFailureError(turn.failure_code)
  assert.equal(turn.outcome,'execution')
  assert.ok(turn.worker_run_id)
  return {runId:turn.worker_run_id as string,continued:true}
}
