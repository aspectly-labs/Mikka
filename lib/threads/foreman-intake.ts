import 'server-only'
import { createHash, randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import { splitChatFiles } from '@mikka/protocol/chat-attachments'
import { ActionFailureError } from '../action-error'
import { freezeBotModel } from '../bot-model-selection'
import { messageReferences } from '../composer-references'
import { assertCredentialSafeChat } from '../credentials/chat-guard'
import { pool } from '../db'
import type { ThreadForemanInput } from '../eve/foreman/contract'
import { admitForemanTurn, type ForemanScope } from '../factory/foreman'
import type { HostedRuntimeSnapshot } from '../hosted-model-selection'
import { unavailableReferences } from '../message-references'
import { writeTransaction } from '../operations/write-transaction'
import { withProjectResourceLease } from '../project-resources/store'
import { admitDeviceHome, threadTitle } from './foreman-home'
import { authorizeSubscriptionWorkspace, subscriptionRuntime } from '../subscription-runtime'
import { readOwnedBotEnvironment } from '../tenant-data/bot-ownership'
import { readOwnedThread } from '../thread-lifecycle-owner'
import { factoryThreadStart, foremanReply, foremanSettings, type ForemanSettings } from './foreman-input'
import { createThread } from './store'
import { deviceModelForTurn } from './device-models'

type Owner = { ownerId: string; workspaceId: string }
type Request = {
  owner: Owner
  requestId: string
  message: string
  hash: string
}
type Target = ForemanScope & { environmentId: string }
type Previous = Target & { attemptId: string; settings: ForemanSettings; outcome: string | null }
type Receipt = { input: ThreadForemanInput; duplicate: boolean; settled: boolean; device?:boolean }

function request(owner: Owner, data: { expectedOwnerId: string; expectedWorkspaceId: string; requestId: string }, message: string): Request {
  if (data.expectedOwnerId !== owner.ownerId) throw new ActionFailureError('authRequired')
  if (data.expectedWorkspaceId.toLowerCase() !== owner.workspaceId) throw new ActionFailureError('workspaceAccessDenied')
  if (splitChatFiles(message).files.length) throw new ActionFailureError('messageRequired')
  return { owner, message, requestId: data.requestId.toLowerCase(), hash: createHash('sha256').update(JSON.stringify(data)).digest('hex') }
}

async function replay(client: Pick<PoolClient,'query'>, req: Request): Promise<Receipt | undefined> {
  const { rows: [row] } = await client.query<{
    attempt_id: string; thread_id: string; bot_id: string; request_hash: string; same: boolean; settled: boolean; device:boolean
  }>(`SELECT f.attempt_id,f.thread_id,f.bot_id,f.request_hash,f.outcome IS NOT NULL AS settled, f.execution_device_id IS NOT NULL AS device,
      f.workspace_id=$3 AND t.owner_id=f.owner_id AND t.bot_id=f.bot_id AND t.workspace_id=f.workspace_id
      AND t.archived_at IS NULL AND t.environment_id=f.environment_id AS same
    FROM factory_thread_turns f JOIN threads t ON t.id=f.thread_id
    WHERE f.owner_id=$1 AND f.request_id=$2`, [req.owner.ownerId,req.requestId,req.owner.workspaceId])
  if (!row) return
  if (!row.same || row.request_hash !== req.hash) throw new ActionFailureError('submissionConflict')
  return { input: { ...req.owner, botId: row.bot_id, threadId: row.thread_id, attemptId: row.attempt_id }, duplicate: true, settled: row.settled, device:row.device }
}

async function latest(client: Pick<PoolClient,'query'>, owner: Owner, threadId: string): Promise<Previous> {
  const { rows: [row] } = await client.query<Previous>(`SELECT f.attempt_id AS "attemptId",f.bot_id AS "botId",f.thread_id AS "threadId",
      f.environment_id AS "environmentId",f.settings,f.outcome
    FROM factory_thread_turns f JOIN threads t ON t.id=f.thread_id AND t.owner_id=f.owner_id
      AND t.workspace_id=f.workspace_id AND t.bot_id=f.bot_id AND t.environment_id=f.environment_id
    WHERE f.thread_id=$1 AND f.owner_id=$2 AND f.workspace_id=$3 AND t.archived_at IS NULL AND t.kind='work'
    ORDER BY f.created_at DESC,f.attempt_id DESC LIMIT 1`, [threadId,owner.ownerId,owner.workspaceId])
  if (!row) throw new ActionFailureError('runNotFound')
  return { ...row, ...owner }
}

async function prepare(req: Request, botId: string, settings: ForemanSettings) {
  const { ownerId, workspaceId } = req.owner
  await assertCredentialSafeChat(ownerId, req.message)
  if (messageReferences(req.message).length &&
      (await unavailableReferences({ userId: ownerId, workspaceId }, req.message)).length) throw new ActionFailureError('referenceBroken')
  const device = await deviceModelForTurn(req.owner,botId,settings)
  if(device) return { runtime: { harness: 'ai_sdk' as const, model:device.model }, deviceId:device.deviceId }
  const runtime = await freezeBotModel({ ownerId, workspaceId, botId }, {
    service: () => subscriptionRuntime(), workspace: authorizeSubscriptionWorkspace,
  }, settings.foremanModel)
  if (runtime.harness !== 'ai_sdk' || !runtime.model) throw new ActionFailureError('threadModelUnavailable')
  return { runtime,deviceId:undefined }
}

async function admit(req: Request, settings: ForemanSettings, selection:{runtime:HostedRuntimeSnapshot;deviceId?:string},
  target: { botId: string; surface?:'bot'; environmentId?: string | null; threadId?: string; expectedTurnId?: string; expectedLatestRunId?: string }): Promise<Receipt> {
  const { ownerId, workspaceId } = req.owner
  return withProjectResourceLease(ownerId, workspaceId, () => writeTransaction(pool, async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [ownerId + ':foreman:' + req.requestId])
    const known = await replay(client, req)
    if (known) return known
    const bot = await readOwnedBotEnvironment(client, req.owner, target.botId, 'share')
    if (!bot) throw new ActionFailureError('botNotFound')
    if (!bot.environmentId || (target.environmentId && bot.environmentId !== target.environmentId))
      throw new ActionFailureError('botEnvironmentUnavailable')
    const {runtime,deviceId}=selection
    if(deviceId){
      const checked=await client.query(`SELECT 1 FROM device_foremen f JOIN devices d ON d.id=f.device_id
        WHERE f.device_id=$1 AND f.owner_id=$2 AND d."ownerId"=f.owner_id AND d.kind='local'
          AND d.enabled AND d."removedAt" IS NULL AND $3=ANY(f.models)
          AND f.seen_at > clock_timestamp()-interval '60 seconds' FOR SHARE OF f,d`,[deviceId,ownerId,runtime.model])
      if(!checked.rowCount)throw new ActionFailureError('threadModelUnavailable')
    }
    const binding = { ownerId, workspaceId, botId: target.botId, environmentId: bot.environmentId }
    if (target.surface && (!deviceId || settings.machine?.kind !== 'device')) throw new ActionFailureError('threadModelUnavailable')
    const home = target.surface && settings.machine
      ? await admitDeviceHome(client,binding,req.requestId,req.message,settings.machine) : null
    const threadId = home?.threadId ?? target.threadId ?? (await createThread(drizzle(client), {
      ...binding, title: threadTitle(req.message),
    })).id
    if (target.threadId) {
      await client.query('SELECT id FROM threads WHERE id=$1 AND owner_id=$2 AND workspace_id=$3 FOR UPDATE', [threadId,ownerId,workspaceId])
      const current = await latest(client, req.owner, threadId)
      if (current.attemptId !== target.expectedTurnId || current.botId !== binding.botId || current.environmentId !== binding.environmentId)
        throw new ActionFailureError('threadReplaced')
      if (!current.outcome) throw new ActionFailureError('threadCannotContinue')
      const chain = await readOwnedThread(client, { ownerId, workspaceId, threadId })
      if (chain?.latestRunId !== target.expectedLatestRunId) throw new ActionFailureError('threadReplaced')
      if (chain) {
        const active = await client.query('SELECT 1 FROM agent_runs WHERE id=$1 AND ("issueId" IS NOT NULL OR "finishedAt" IS NULL)', [chain.latestRunId])
        if (active.rowCount) throw new ActionFailureError('threadCannotContinue')
      }
    }
    const scope = { ...binding, threadId }
    const { attemptId } = await admitForemanTurn(client, scope, home?.eventId ?? randomUUID())
    await client.query(`INSERT INTO factory_thread_turns (
      attempt_id,thread_id,owner_id,workspace_id,bot_id,environment_id,request_id,request_hash,message,settings,runtime,execution_device_id,home_event_id,created_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13,clock_timestamp())`,
    [attemptId,threadId,ownerId,workspaceId,scope.botId,scope.environmentId,req.requestId,req.hash,req.message,settings,runtime,deviceId??null,home?.eventId??null])
    return { input: { ownerId, workspaceId, botId: target.botId, threadId, attemptId }, duplicate: false, settled: false,device:!!deviceId }
  }))
}

async function deliver(receipt: Receipt) {
  if (!receipt.settled && !receipt.device) {
    const { driveThreadForeman } = await import('../eve/foreman/driver')
    try { await driveThreadForeman(receipt.input) }
    catch {
      // The session may have been accepted before HTTP disconnected. Close
      // only a provably unopened turn, leaving a bound delivery replayable.
      await (await import('./foreman-runtime')).failUnopenedForeman(receipt.input)
    }
  }
  return { threadId: receipt.input.threadId, duplicate: receipt.duplicate }
}

export async function startFactoryThread(owner: Owner, input: unknown) {
  const parsed = factoryThreadStart.safeParse(input)
  if (!parsed.success) throw new ActionFailureError('validationGeneric')
  const { message, botId, environmentId, machine, delivery, repositoryKey, foremanModel } = parsed.data
  const req = request(owner, parsed.data, message)
  const existing = await replay(pool, req)
  if (existing) return deliver(existing)
  const settings = { machine, delivery, repositoryKey, foremanModel }
  const runtime = await prepare(req, botId, settings)
  return deliver(await admit(req, settings, runtime, { botId, environmentId, surface:parsed.data.surface }))
}

export async function replyFactoryThread(owner: Owner, input: unknown) {
  const parsed = foremanReply.safeParse(input)
  if (!parsed.success) throw new ActionFailureError('validationGeneric')
  const { threadId, expectedTurnId, expectedLatestRunId, text, foremanModel } = parsed.data
  const req = request(owner, parsed.data, text)
  const existing = await replay(pool, req)
  if (existing) return deliver(existing)
  const previous = await latest(pool, owner, threadId)
  if (previous.attemptId !== expectedTurnId) throw new ActionFailureError('threadReplaced')
  const settings = foremanSettings.parse(previous.settings)
  if (parsed.data.machine) {
    if (expectedLatestRunId) throw new ActionFailureError('threadCannotContinue')
    settings.machine = parsed.data.machine
  }
  if (foremanModel !== undefined) settings.foremanModel = foremanModel ?? undefined
  const runtime = await prepare(req, previous.botId, settings)
  return deliver(await admit(req, settings, runtime, {
    threadId, expectedTurnId, expectedLatestRunId, botId: previous.botId, environmentId: previous.environmentId,
  }))
}
