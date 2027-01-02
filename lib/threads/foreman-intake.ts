import { boundWorkerContext, firstWorkerAnchor } from '../tenant-data/foreman-work'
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
import { notifyDeviceWork } from '../device-gateway-notify'
import { foremanAvailable, saveDeviceModel } from '../tenant-data/device-turns'
import type { ThreadForemanInput } from '../eve/foreman/contract'
import { admitForemanTurn, type ForemanScope } from '../factory/foreman'
import type { HostedRuntimeSnapshot } from '../hosted-model-selection'
import { unavailableReferences } from '../message-references'
import { withPoolTransaction } from '../db/pool-transaction'
import { writeTransaction } from '../operations/write-transaction'
import { readThreadRepositories } from '../project-resources/thread-repositories'
import { withProjectResourceLease } from '../project-resources/store'
import { admitDeviceHome, threadTitle } from './foreman-home'
import { authorizeSubscriptionWorkspace, subscriptionRuntime } from '../subscription-runtime'
import { readOwnedBotEnvironment } from '../tenant-data/bot-ownership'
import { validateThreadAttachments } from '../thread-continue-runs'
import { readOwnedThread } from '../thread-lifecycle-owner'
import {
  factoryThreadStart,
  foremanAutomation,
  foremanBranchContext,
  foremanReply,
  foremanSettings,
  type ForemanBranchContext,
  type ForemanSettings,
} from './foreman-input'
import { createThread } from './store'
import { threadModelKey, type ThreadModelChoice } from '../thread-model-choice'
import { assertHostedStart, deviceModelForTurn, type ForemanHost } from './device-models'
import { frozenForemanModel } from './foreman-model'
import { pinnedThreadRepositories, validateReferencedFiles } from './repo-file-mentions-query'
import { enqueueThreadCheckout, resolveCheckoutDevice } from './thread-checkout'
import { SubscriptionRefusal } from '@mikka/protocol/subscription'

type Owner = { ownerId: string; workspaceId: string }
type Request = {
  owner: Owner
  requestId: string
  message: string
  attachmentDraftId?: string
  hash: string
  expectedUnavailableDeviceId?: string
}
type Target = ForemanScope & { environmentId: string }
type Previous = Target & { attemptId: string | null; settings: ForemanSettings; outcome: string | null; host?: ForemanHost }
type Receipt = { input: ThreadForemanInput; duplicate: boolean; settled: boolean; deviceId?: string | null; checkoutDeviceId?: string | null }

function request(owner: Owner, data: { expectedOwnerId: string; expectedWorkspaceId: string; requestId: string; source?: 'queue'; attachmentDraftId?: string; surface?: 'bot' }, message: string): Request {
  if (data.expectedOwnerId !== owner.ownerId) throw new ActionFailureError('authRequired')
  if (data.expectedWorkspaceId.toLowerCase() !== owner.workspaceId) throw new ActionFailureError('workspaceAccessDenied')
  const attachmentDraftId = data.attachmentDraftId?.toLowerCase()
  if (data.source !== 'queue' && (Boolean(splitChatFiles(message).files.length) !== Boolean(attachmentDraftId) ||
      (attachmentDraftId && data.surface))) throw new ActionFailureError('messageRequired')
  return { owner, message, attachmentDraftId, requestId: data.requestId.toLowerCase(), hash: createHash('sha256').update(JSON.stringify(data)).digest('hex') }
}

async function replay(client: Pick<PoolClient,'query'>, req: Request): Promise<Receipt | undefined> {
  const { rows: [row] } = await client.query<{
    attempt_id: string; thread_id: string; bot_id: string; request_hash: string; same: boolean; settled: boolean
    execution_device_id: string | null; checkout_device_id: string | null
  }>(`SELECT f.attempt_id,f.thread_id,f.bot_id,f.request_hash,f.outcome IS NOT NULL AS settled, f.execution_device_id,
      c.device_id AS checkout_device_id,
      f.workspace_id=$3 AND t.owner_id=f.owner_id AND t.bot_id=f.bot_id AND t.workspace_id=f.workspace_id
      AND t.archived_at IS NULL AND t.environment_id=f.environment_id AS same
    FROM factory_thread_turns f JOIN threads t ON t.id=f.thread_id
    LEFT JOIN thread_checkout_attempts c ON c.attempt_id=f.attempt_id AND c.state='pending'
    WHERE f.owner_id=$1 AND f.request_id=$2`, [req.owner.ownerId,req.requestId,req.owner.workspaceId])
  if (!row) return
  if (!row.same || row.request_hash !== req.hash) throw new ActionFailureError('submissionConflict')
  return {
    input: { ...req.owner, botId: row.bot_id, threadId: row.thread_id, attemptId: row.attempt_id },
    duplicate: true, settled: row.settled, deviceId: row.execution_device_id, checkoutDeviceId: row.checkout_device_id,
  }
}

async function latest(client: Pick<PoolClient,'query'>, owner: Owner, threadId: string, runId?: string, purpose: 'reply' | 'menu' | 'revalidate' = 'reply'): Promise<Previous> {
  const { rows: [row] } = await client.query<Previous & { runtime: HostedRuntimeSnapshot; execution_device_id: string | null }>(`SELECT f.attempt_id AS "attemptId",f.bot_id AS "botId",f.thread_id AS "threadId",
      f.environment_id AS "environmentId",f.settings,f.outcome,f.runtime,f.execution_device_id
    FROM factory_thread_turns f JOIN threads t ON t.id=f.thread_id AND t.owner_id=f.owner_id
      AND t.workspace_id=f.workspace_id AND t.bot_id=f.bot_id AND t.environment_id=f.environment_id
    WHERE f.thread_id=$1 AND f.owner_id=$2 AND f.workspace_id=$3 AND t.archived_at IS NULL AND t.kind='work'
    ORDER BY f.created_at DESC,f.attempt_id DESC LIMIT 1`, [threadId,owner.ownerId,owner.workspaceId])
  if (row) {
    row.settings.foremanModel ??= frozenForemanModel({ ...owner, botId: row.botId }, row.runtime, row.execution_device_id)
    const host: ForemanHost = row.execution_device_id
      ? { kind:'device', deviceId:row.execution_device_id, optionId:row.settings.foremanModel?.id ?? null }
      : { kind:'hosted' }
    return { ...row, ...owner, host }
  }
  if (purpose === 'menu') runId = (await readOwnedThread(client, { ...owner, threadId }))?.latestRunId
  const first = runId && await firstWorkerAnchor(client, owner.ownerId, threadId, runId)
  if (!first || first.workspaceId !== owner.workspaceId) throw new ActionFailureError(purpose === 'revalidate' ? 'threadReplaced' : 'runNotFound')
  if (first.question) throw new ActionFailureError('factoryQuestionNeedsAnswerTool')
  return { ...first, attemptId:null, outcome:null,
    host: { kind:'worker', deviceId:first.deviceId } }
}

/** The owner's thread menu and admission use the same persisted binding.
 * A Worker-originated thread has no private Foreman selection yet. */
export async function threadForemanHost(owner: Owner, botId: string, threadId: string) {
  const previous = await latest(pool, owner, threadId, undefined, 'menu')
  if (previous.botId !== botId) throw new ActionFailureError('runNotFound')
  return previous.host
}

async function prepare(req: Request, botId: string, settings: ForemanSettings, host?: ForemanHost) {
  const { ownerId, workspaceId } = req.owner
  await assertCredentialSafeChat(ownerId, req.message)
  if (messageReferences(req.message).length &&
      (await unavailableReferences({ userId: ownerId, workspaceId }, req.message)).length) throw new ActionFailureError('referenceBroken')
  const device = await deviceModelForTurn(req.owner,botId,settings,host,req.expectedUnavailableDeviceId)
  if(device) return { runtime: { harness: 'ai_sdk' as const, model:device.model }, deviceId:device.deviceId }
  const runtime = await freezeBotModel({ ownerId, workspaceId, botId }, {
    service: () => subscriptionRuntime(), workspace: authorizeSubscriptionWorkspace,
  }, settings.foremanModel).catch(error => {
    if (error instanceof SubscriptionRefusal || (error instanceof ActionFailureError && error.code === 'executionModelUnknown'))
      throw new ActionFailureError('threadModelUnavailable', undefined, undefined, { cause: error })
    throw error
  })
  settings.foremanModel ??= frozenForemanModel({ ownerId, workspaceId, botId }, runtime)
  if (!settings.foremanModel || runtime.harness !== 'ai_sdk' || !runtime.model) throw new ActionFailureError('threadModelUnavailable')
  return { runtime,deviceId:undefined }
}

async function admit(req: Request, settings: ForemanSettings, selection:{runtime:HostedRuntimeSnapshot;deviceId?:string},
  target: { botId: string; repositoryKeys?: string[]; surface?:'bot'; expectedQuestionId?: string | null; environmentId?: string | null; threadId?: string; expectedTurnId?: string | null; expectedLatestRunId?: string }): Promise<Receipt> {
  const { ownerId, workspaceId } = req.owner
  return withProjectResourceLease(ownerId, workspaceId, () => writeTransaction(pool, async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [ownerId + ':foreman:' + req.requestId])
    const known = await replay(client, req)
    if (known) return known
    const bot = await readOwnedBotEnvironment(client, req.owner, target.botId, 'share')
    if (!bot) throw new ActionFailureError('botNotFound')
    if (!bot.environmentId || (target.environmentId && bot.environmentId !== target.environmentId))
      throw new ActionFailureError('botEnvironmentUnavailable')
    let checkoutDeviceId: string | null = null
    let resolvedRepositories = false
    if (!target.threadId && !target.surface && !settings.automation) {
      const scope = await readThreadRepositories(ownerId, workspaceId, bot.environmentId, target.repositoryKeys, settings.repositoryKey,
        Boolean(settings.delivery || settings.needsSpec))
      if (scope) {
        Object.assign(settings, scope)
        resolvedRepositories = true
      }
    }
    if (!target.threadId && !target.surface && settings.referencedFiles?.length) {
      const { assertReferencedFilesAdmitted } = await import('./repo-file-mentions')
      await assertReferencedFilesAdmitted(ownerId, workspaceId, settings.referencedFiles, pinnedThreadRepositories(settings), {
        checkGitHubAccess: !resolvedRepositories,
      })
    }
    const {runtime,deviceId}=selection
    if (!deviceId && !target.threadId) await assertHostedStart(client, req.owner, target.botId, req.expectedUnavailableDeviceId)
    let deviceTokenId: string | null = null
    if (deviceId) {
      // Serialize admissions on the advertised model so commands can return
      // the oldest pending turn without claiming on a read.
      const { rows: [current] } = await client.query<{token_id: string}>(`SELECT f.token_id
        FROM device_foremen f JOIN devices d ON d.id=f.device_id
        WHERE f.device_id=$1 AND f.owner_id=$2 AND d."ownerId"=f.owner_id AND d.kind='local'
          AND d."removedAt" IS NULL AND $3=ANY(f.models) AND ${foremanAvailable}
        FOR SHARE OF d FOR UPDATE OF f`, [deviceId,ownerId,runtime.model])
      if (!current) throw new ActionFailureError('threadModelUnavailable')
      deviceTokenId = current.token_id
      if (target.surface) {
        const saved = await saveDeviceModel(client, req.owner, target.botId, deviceId, runtime.model!, true)
        if (!saved.rowCount) throw new ActionFailureError('threadModelUnavailable')
      }
    }
    if (!target.threadId && !target.surface && !settings.automation && settings.repositories?.length) {
      checkoutDeviceId = await resolveCheckoutDevice(client, { ownerId, workspaceId, botId: target.botId }, settings)
    }
    const binding = { ownerId, workspaceId, botId: target.botId, environmentId: bot.environmentId }
    const home = target.surface
      ? await admitDeviceHome(client,binding,req.requestId,req.message,target.expectedQuestionId) : null
    const threadId = home?.threadId ?? target.threadId ?? (await createThread(drizzle(client), {
      ...binding, title: threadTitle(req.message),
    })).id
    let continuation: Awaited<ReturnType<typeof boundWorkerContext>> | undefined
    let expectedQuestionId: string | null = null
    if (target.threadId) {
      await client.query('SELECT id FROM threads WHERE id=$1 AND owner_id=$2 AND workspace_id=$3 FOR UPDATE', [threadId,ownerId,workspaceId])
      const current = await latest(client, req.owner, threadId, target.expectedLatestRunId, 'revalidate')
      if (current.attemptId !== target.expectedTurnId || current.botId !== binding.botId || current.environmentId !== binding.environmentId)
        throw new ActionFailureError('threadReplaced')
      if (settings.referencedFiles?.length) {
        const { assertReferencedFilesAdmitted } = await import('./repo-file-mentions')
        await assertReferencedFilesAdmitted(ownerId, workspaceId, settings.referencedFiles, pinnedThreadRepositories(current.settings))
      }
      if (current.outcome === 'question') expectedQuestionId = current.attemptId
      const pinnedDevice = current.host?.kind === 'hosted' ? undefined : current.host?.deviceId
      if ((current.attemptId || deviceId) && pinnedDevice !== deviceId) throw new ActionFailureError('threadReplaced')
      if (current.attemptId && !current.outcome) throw new ActionFailureError('threadCannotContinue')
      const chain = await readOwnedThread(client, { ownerId, workspaceId, threadId })
      if (chain?.latestRunId !== target.expectedLatestRunId) throw new ActionFailureError('threadReplaced')
      if (chain) {
        if (!req.attachmentDraftId && splitChatFiles(req.message).files.length) {
          const claim = await client.query(`SELECT 1 FROM thread_queued_messages
            WHERE id=$1 AND "userId"=$2 AND "workspaceId"=$3 AND "rootRunId"=$4 AND "claimRunId"=$5
              AND "claimMode"='afterRun' AND "systemEvent" IS NULL AND status='delivering' AND text=$6 FOR SHARE`,
            [req.requestId, ownerId, workspaceId, chain.rootRunId, chain.latestRunId, req.message])
          if (!claim.rowCount) throw new ActionFailureError('threadDeliveryUnavailable')
          await validateThreadAttachments(ownerId, chain.latestRunId, req.message, client)
        }
        continuation = await boundWorkerContext(client,{...binding,threadId},chain.latestRunId)
        if (continuation.accepted && settings.workerModel) throw new ActionFailureError('threadModelUnavailable')
      }
    }
    if (req.attachmentDraftId) {
      const { validateChatFileIds } = await import('../chat-attachments/store')
      const { ChatFileError } = await import('../chat-attachments/extract')
      const names = new Map(splitChatFiles(req.message).files.map(file => [file.id, file.name]))
      try {
        await validateChatFileIds(ownerId, { kind: 'bot', id: target.botId }, [...names.keys()], {
          executor: client, workspaceId, foreman: { draftId: req.attachmentDraftId, threadId, reply: !!target.threadId, names },
        })
      } catch (error) {
        if (error instanceof ChatFileError) throw new ActionFailureError('messageRequired', undefined, undefined, { cause: error })
        throw error
      }
    }
    const scope = { ...binding, threadId, expectedQuestionId }
    const { attemptId } = home ?? await admitForemanTurn(client, scope, randomUUID(), continuation)
    await client.query(`INSERT INTO factory_thread_turns (
      attempt_id,thread_id,owner_id,workspace_id,bot_id,environment_id,request_id,request_hash,message,settings,runtime,execution_device_id,home_event_id,execution_token_id,created_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13,$14,clock_timestamp())`,
    [attemptId,threadId,ownerId,workspaceId,scope.botId,scope.environmentId,req.requestId,req.hash,req.message,settings,runtime,deviceId??null,home?.eventId??null,deviceTokenId])
    if (checkoutDeviceId && settings.repositories?.length) {
      await enqueueThreadCheckout(client, {
        attemptId,
        threadId,
        ownerId,
        workspaceId,
        botId: scope.botId,
        environmentId: scope.environmentId,
        deviceId: checkoutDeviceId,
        repositories: settings.repositories,
      })
    }
    return { input: { ownerId, workspaceId, botId: target.botId, threadId, attemptId }, duplicate: false, settled: false, deviceId, checkoutDeviceId }
  }))
}

async function deliver(receipt: Receipt) {
  if (receipt.checkoutDeviceId && (receipt.settled || receipt.checkoutDeviceId !== receipt.deviceId)) {
    notifyDeviceWork(receipt.checkoutDeviceId)
  }
  if (!receipt.settled && receipt.deviceId) notifyDeviceWork(receipt.deviceId)
  else if (!receipt.settled) {
    const { driveThreadForeman } = await import('../eve/foreman/driver')
    try { await driveThreadForeman(receipt.input) }
    catch {
      // The session may have been accepted before HTTP disconnected. Close
      // only a provably unopened turn, leaving a bound delivery replayable.
      await (await import('./foreman-runtime')).failUnopenedForeman(receipt.input)
    }
  }
  return { threadId: receipt.input.threadId, attemptId: receipt.input.attemptId, duplicate: receipt.duplicate }
}

const threadReceipt = ({ threadId, duplicate }: { threadId: string; duplicate: boolean }) => ({ threadId, duplicate })

export async function startFactoryThreadWithAttempt(
  owner: Owner,
  input: unknown,
  options?: {
    reference?: NonNullable<ForemanSettings['reference']> & { sourceRunId: string; messageId: string | null }
    branchContext?: ForemanBranchContext
    machine?: ForemanSettings['machine']
    model?: ForemanSettings['model']
    automation?: ForemanSettings['automation']
    afterCommit?: (fn: () => Promise<void>) => void
  },
) {
  const parsed = factoryThreadStart.safeParse(input)
  if (!parsed.success) throw new ActionFailureError('validationGeneric')
  const { message, botId, environmentId, delivery, needsSpec, repositoryKey, foremanModel, referencedFiles } = parsed.data
  const source = options?.reference
  const parsedBranchContext = options?.branchContext !== undefined ? foremanBranchContext.safeParse(options.branchContext) : undefined
  const parsedMachine = options?.machine !== undefined ? foremanSettings.shape.machine.safeParse(options.machine) : undefined
  const parsedModel = options?.model !== undefined ? foremanSettings.shape.model.safeParse(options.model) : undefined
  if ((parsedBranchContext && !parsedBranchContext.success) || (source && parsedBranchContext?.data) ||
      (parsedMachine && !parsedMachine.success) || (parsedModel && !parsedModel.success))
    throw new ActionFailureError('validationGeneric')
  const branchContext = parsedBranchContext?.data
  const machine = parsedMachine?.data
  const model = parsedModel?.data
  const parsedAutomation = options?.automation ? foremanAutomation.parse(options.automation) : undefined
  // Replay binds to the chosen source, branch anchor, automation trigger, and authorized overrides, even when two messages have the same text.
  const data = {
    ...parsed.data,
    ...(source ? { sourceRunId: source.sourceRunId, messageId: source.messageId, threadId: source.threadId } : {}),
    ...(branchContext ? { branchSourceThreadId: branchContext.sourceThreadId, branchAnchor: branchContext.anchor } : {}),
    ...(machine ? { machine } : {}),
    ...(model ? { model } : {}),
    ...(parsedAutomation ? { automation: parsedAutomation } : {}),
  }
  const req = { ...request(owner, data, message), expectedUnavailableDeviceId: parsed.data.expectedUnavailableDeviceId }
  if (req.attachmentDraftId && (source || branchContext || parsedAutomation)) throw new ActionFailureError('messageRequired')
  const existing = await replay(pool, req)
  const reference = source && { threadId: source.threadId, quote: source.quote }
  const settings: ForemanSettings = {
    delivery, needsSpec, repositoryKey, foremanModel, reference,
    ...(referencedFiles ? { referencedFiles } : {}),
    ...(branchContext ? { branchContext } : {}),
    ...(machine ? { machine } : {}),
    ...(model ? { model } : {}),
    ...(parsedAutomation ? { automation: parsedAutomation } : {}),
  }
  const receipt = existing ?? await admit(req, settings, await prepare(req, botId, settings), {
    botId, environmentId, repositoryKeys: parsed.data.repositoryKeys, surface: parsed.data.surface, expectedQuestionId: parsed.data.expectedQuestionId,
  })
  if (options?.afterCommit) {
    options.afterCommit(async () => { await deliver(receipt) })
    return { threadId: receipt.input.threadId, attemptId: receipt.input.attemptId, duplicate: receipt.duplicate }
  }
  return deliver(receipt)
}

export async function startFactoryThread(
  owner: Owner,
  input: unknown,
  options?: Parameters<typeof startFactoryThreadWithAttempt>[2],
) {
  return threadReceipt(await startFactoryThreadWithAttempt(owner, input, options))
}

function carryAutomationPolicy(settings: ForemanSettings) {
  const prior = settings.automation
  if (!prior) return
  if (prior.codeReview || prior.readOnly || prior.factoryExecution.readOnly) {
    const { event: _staleEvent, ...sealed } = prior
    settings.automation = sealed
  } else {
    delete settings.automation
  }
}

// A parallel retry can commit the first private turn between the receipt and
// the worker-anchor lookup. Read them together, release the snapshot before
// model resolution, then let admit serialize and recheck the request.
function replySource(req: Request, threadId: string, runId?: string) {
  return withPoolTransaction(pool, async client => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
    const existing = await replay(client, req)
    return existing ? { existing } : { previous: await latest(client, req.owner, threadId, runId) }
  })
}

/** A queued owner message waits for the current worker to finish. The queue
 * item owns the idempotency key. Reclaims recover the original turn even
 * when the host stopped after the database commit and before the wake. */
export async function deliverQueuedForemanMessage(owner: Owner, threadId:string, runId:string, requestId:string, text:string) {
  const input = {expectedOwnerId:owner.ownerId, expectedWorkspaceId:owner.workspaceId,
    requestId,threadId,runId,text,source:'queue' as const}
  const req = request(owner, input, text)
  const { existing, previous: prior } = await replySource(req,threadId,runId)
  if (existing) return threadReceipt(await deliver(existing))
  if (prior.attemptId && (!prior.outcome || prior.outcome === 'question')) return null
  const settings = foremanSettings.parse(prior.settings)
  delete settings.workerModel
  delete settings.branchContext
  delete settings.referencedFiles
  carryAutomationPolicy(settings)
  delete settings.machine
  delete settings.model
  if (prior.attemptId && !settings.foremanModel) throw new ActionFailureError('threadModelUnavailable')
  const runtime = await prepare(req,prior.botId,settings,prior.host)
  return threadReceipt(await deliver(await admit(req, settings, runtime, {
    threadId, expectedTurnId:prior.attemptId, expectedLatestRunId:runId, botId:prior.botId, environmentId:prior.environmentId,
  })))
}

async function assertWorkerOffer(owner:Owner, threadId:string, runId:string, choice:ThreadModelChoice) {
  const chain = await readOwnedThread(pool, {...owner,threadId})
  if (chain?.latestRunId !== runId) throw new ActionFailureError('threadReplaced')
  const { threadModelMenu } = await import('../thread-model-menu')
  const { rows:[source] } = await pool.query<{issue_id:string|null}>(
    'SELECT issue_id FROM threads WHERE id=$1 AND owner_id=$2 AND workspace_id=$3 AND archived_at IS NULL',
    [threadId,owner.ownerId,owner.workspaceId])
  if (!source) throw new ActionFailureError('threadCannotContinue')
  const menu = await threadModelMenu(owner.ownerId,owner.workspaceId,source.issue_id,chain)
  const offered = menu?.options.find(option => threadModelKey(option) === threadModelKey(choice))
  if (!offered || (choice.effort && !offered.efforts.includes(choice.effort)))
    throw new ActionFailureError('threadModelUnavailable')
}

export async function replyFactoryThread(owner: Owner, input: unknown) {
  const parsed = foremanReply.safeParse(input)
  if (!parsed.success) throw new ActionFailureError('validationGeneric')
  const { threadId, expectedTurnId, expectedLatestRunId, text, foremanModel, referencedFiles } = parsed.data
  const req = request(owner, parsed.data, text)
  const { existing, previous } = await replySource(req,threadId,expectedLatestRunId)
  if (existing) return threadReceipt(await deliver(existing))
  if (previous.attemptId !== expectedTurnId) throw new ActionFailureError('threadReplaced')
  const settings = foremanSettings.parse(previous.settings)
  delete settings.reference
  delete settings.branchContext
  delete settings.referencedFiles
  if (referencedFiles) {
    validateReferencedFiles(referencedFiles, pinnedThreadRepositories(settings))
    settings.referencedFiles = referencedFiles
  }
  carryAutomationPolicy(settings)
  if (previous.outcome !== 'question') {
    delete settings.machine
    delete settings.model
  }
  // The worker choice is private to this submission. No funding source is
  // handed to Eve, or copied to an unrelated answer or a later stage.
  settings.workerModel = parsed.data.workerModel
  if (settings.workerModel && expectedLatestRunId)
    await assertWorkerOffer(owner,threadId,expectedLatestRunId,settings.workerModel)
  if (foremanModel) settings.foremanModel = foremanModel
  if (previous.attemptId && !settings.foremanModel) throw new ActionFailureError('threadModelUnavailable')
  const runtime = await prepare(req, previous.botId, settings, previous.host)
  return threadReceipt(await deliver(await admit(req, settings, runtime, {
    threadId, expectedTurnId, expectedLatestRunId, botId: previous.botId, environmentId: previous.environmentId,
  })))
}
