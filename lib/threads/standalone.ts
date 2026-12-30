import 'server-only'
import { createHash, randomUUID } from 'node:crypto'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import { splitChatFiles } from '@mikka/protocol/chat-attachments'
import { ActionFailureError } from '@/lib/action-error'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { messageReferences } from '@/lib/composer-references'
import { assertCredentialSafeChat } from '@/lib/credentials/chat-guard'
import { pool, withDatabaseClient } from '@/lib/db'
import { admitDirectTurn } from '@/lib/factory/direct-turn-store'
import { withFactoryTransaction } from '@/lib/factory/transaction'
import { agentRuns, devices, runMessages, threads } from '@/lib/db/schema'
import { notifyDeviceWork } from '@/lib/device-gateway-notify'
import { ensureCoordinatorBot } from '@/lib/computer/auto-runtime'
import { runListChanged } from '@/lib/live/lists'
import { runChanged } from '@/lib/live/panels'
import { unavailableReferences } from '@/lib/message-references'
import { writeTransaction } from '@/lib/operations/write-transaction'
import { withProjectResourceLease } from '@/lib/project-resources/store'
import { readOwnedBotEnvironment, readOwnedBotForEnvironment } from '@/lib/tenant-data/bot-ownership'
import { readOwnedThread } from '@/lib/thread-lifecycle-owner'
import { StandaloneMachineBusy, startThreadInput, type StandaloneAdmission, type StartThreadInput } from './standalone-input'
import { createThread } from './store'

type Run = typeof agentRuns.$inferSelect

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
    const bot = await readOwnedBotForEnvironment(pool, owner, requestedEnvironmentId)
    if (!bot) throw new ActionFailureError('botNotFound')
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

async function enqueue(client: PoolClient, input: StandaloneAdmission, dispatchKey: string, fingerprint: string) {
  const queue = input.machine.kind === 'cloud'
    ? (await import('./queue-cloud')).queueStandaloneCloud
    : (await import('./queue-device')).queueStandaloneDevice
  const { runId } = await queue(client, input)
  const [saved] = await drizzle(client).update(agentRuns).set({
    dispatchKey, dispatchFingerprint: fingerprint, continuesRunId: input.sourceRun?.id ?? null,
  }).where(and(
    eq(agentRuns.id, runId), eq(agentRuns.userId, input.userId), eq(agentRuns.workspaceId, input.workspaceId),
    eq(agentRuns.threadId, input.threadId), isNull(agentRuns.issueId),
    eq(agentRuns.botId, input.botId),
    eq(agentRuns.status, 'queued'), eq(agentRuns.kind, 'implement'),
  )).returning({ id: agentRuns.id })
  if (!saved) throw new ActionFailureError('runInvalid')
  await admitDirectTurn(client, runId, input.userId, input.workspaceId)
  return runId
}

async function wake(userId: string, workspaceId: string, runId: string, deviceId: string | null,
  mode: 'standalonePending' | 'factoryPending' = 'standalonePending') {
  if (deviceId) notifyDeviceWork(deviceId)
  // The Factory queues already register their live updates on commit.
  if (mode === 'standalonePending') {
    await runListChanged(pool, runId)
    await runChanged(pool, runId)
  }
  if (deviceId) return
  const { startThreadMachine } = await import('@/lib/run-leases')
  await startThreadMachine({ userId, workspaceId }, runId, true, mode)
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

export async function startStandaloneThread(reader: { id: string }, workspaceId: string, input: StartThreadInput) {
  const parsed = startThreadInput.safeParse(input)
  if (!parsed.success) throw new ActionFailureError('validationGeneric')
  const { expectedOwnerId, expectedWorkspaceId, requestId, message, machine = { kind: 'cloud' },
    botId = null, environmentId = null, model, repositoryKey, delivery } = parsed.data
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
    botId: requestedBotId ?? undefined, delivery }
  const fingerprint = createHash('sha256').update(JSON.stringify(request)).digest('hex')
  const receipt = await admissionReceipt(pool, userId, workspaceId, key, fingerprint)
  if (receipt) return receipt
  const binding = await resolveStartThreadBinding(userId, workspaceId, requestedBotId, requestedEnvironmentId)
  const params = {
    userId, workspaceId, botId: binding.botId, message, machine,
    environmentId: binding.environmentId, model, repositoryKey,
  }
  const admit = async (client: PoolClient) => {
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
    if (delivery) {
      const { queueRepositoryThread } = await import('./queue-repository')
      return withDatabaseClient(client, () => queueRepositoryThread(client, {
        ...params, repositoryKey: repositoryKey!, delivery, key, fingerprint,
      }))
    }
    const thread = await createThread(tx, {
      workspaceId, ownerId: userId, botId: params.botId, environmentId: params.environmentId,
    })
    const runId = await enqueue(client, { ...params, threadId: thread.id }, key, fingerprint)
    return { threadId: thread.id, runId, duplicate: false as const }
  }
  const result = await withProjectResourceLease(reader, workspaceId, () =>
    delivery ? withFactoryTransaction(pool, admit) : writeTransaction(pool, admit))
  if (!result.duplicate) await wake(userId, workspaceId, result.runId, machine.kind === 'device' ? machine.deviceId : null,
    delivery ? 'factoryPending' : 'standalonePending')
  return { threadId: result.threadId, duplicate: result.duplicate }
}

export async function continueStandaloneThread(previous: Run, text: string, message: string, eventId: string = randomUUID(), afterRun = false) {
  const { userId, workspaceId, threadId, botId } = previous
  if (!workspaceId || !threadId || !botId) throw new ActionFailureError('threadCannotContinue')
  const result = await withProjectResourceLease(userId, workspaceId, () => writeTransaction(pool, async client => {
    const tx = drizzle(client)
    // Lock bots FOR SHARE before threads FOR UPDATE to match deleteOwnedBot lock order.
    const boundBot = await readOwnedBotEnvironment(client, { ownerId: userId, workspaceId }, botId, 'share')
    if (!boundBot?.environmentId) throw new ActionFailureError('threadCannotContinue')
    const { environmentId } = boundBot
    const [thread] = await tx.select().from(threads).where(and(
      eq(threads.id, threadId), eq(threads.ownerId, userId), eq(threads.workspaceId, workspaceId),
      eq(threads.kind, 'work'), eq(threads.botId, botId), eq(threads.environmentId, environmentId),
      isNull(threads.issueId), isNull(threads.archivedAt),
    )).for('update')
    if (!thread) throw new ActionFailureError('threadCannotContinue')
    const chain = await readOwnedThread(client, { ownerId: userId, workspaceId, runId: threadId })
    if (chain?.latestRunId !== previous.id) throw new ActionFailureError('threadReplaced')
    const [current] = await tx.select({ run: agentRuns, kind: devices.kind }).from(agentRuns)
      .innerJoin(devices, and(eq(devices.id, agentRuns.deviceId), eq(devices.ownerId, userId), eq(devices.enabled, true)))
      .where(and(eq(agentRuns.id, previous.id), eq(agentRuns.threadId, threadId), eq(agentRuns.userId, userId),
        eq(agentRuns.workspaceId, workspaceId), isNull(agentRuns.deletedAt), isNull(agentRuns.issueId),
        eq(agentRuns.botId, botId)))
      .for('update', { of: agentRuns })
    if (!current || !current.run.deviceId || UNFINISHED_RUN_STATUSES.some(status => status === current.run.status))
      throw new ActionFailureError('threadCannotContinue')
    const [root] = await tx.select({ key: agentRuns.dispatchKey }).from(agentRuns)
      .where(and(eq(agentRuns.id, chain.rootRunId), eq(agentRuns.userId, userId), eq(agentRuns.workspaceId, workspaceId),
        eq(agentRuns.threadId, threadId), isNull(agentRuns.deletedAt))).for('share')
    if (!root?.key?.startsWith('standalone:')) throw new ActionFailureError('threadCannotContinue')
    const cloud = current.kind === 'cloud'
    if (afterRun) {
      if (current.run.status !== 'succeeded' || current.run.stopRequestedAt) throw new ActionFailureError('threadDeliveryUnavailable')
      // A lifecycle observation can complete after the wake's preflight.
      // Hold the machine through admission so its phase cannot change again.
      if (cloud) {
        const { rows: [machine] } = await client.query(`SELECT "workerLeaseId" IS NOT NULL OR "workerLeaseUntil">now()
          OR state='starting' OR (state='running' AND lifecycle->>'phase' IN ('pause_failed','needs_reconciliation','provisioning')) AS busy
          FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3
            AND "issueId" IS NULL AND state<>'ended' FOR UPDATE`, [previous.id, userId, workspaceId])
        if (machine?.busy) throw new StandaloneMachineBusy()
      }
    }
    const key = `thread:${previous.id}:${eventId}`
    const runId = await enqueue(client, {
      userId, workspaceId, threadId, botId, message, sourceRun: current.run, environmentId,
      machine: cloud ? { kind: 'cloud' } : { kind: 'device', deviceId: current.run.deviceId, agentId: current.run.agentId },
    }, key, createHash('sha256').update(text).digest('hex'))
    await tx.insert(runMessages).values({ id: eventId, runId, userId, text, origin: 'owner', mailboxWakeDepth: -1, deliveredAt: new Date() })
    // The claim, successor and display row commit together. Losing or
    // replacing the claim rolls back the new turn before any device wake.
    if (afterRun) {
      const confirmed = await client.query(`UPDATE thread_queued_messages q SET status='sent',"sentRunId"=$1
        FROM coordinator_events e WHERE e.id=$2 AND e."userId"=$3 AND e.payload#>>'{threadSubmission,requestId}'=q.id::text
          AND q."userId"=$3 AND q."workspaceId"=$4 AND q."rootRunId"=$5 AND q."claimRunId"=$6
          AND q.status='delivering' AND q."claimMode"='afterRun' AND q."systemEvent" IS NULL RETURNING q.text`,
      [runId, eventId, userId, workspaceId, chain.rootRunId, previous.id])
      // Draft edits preserve whitespace. Compare with the same normalization as sendThreadMessage.
      if (confirmed.rows[0]?.text.trim() !== text) throw new ActionFailureError('threadDeliveryUnavailable')
    }
    return { deviceId: cloud ? null : current.run.deviceId, runId }
  }))
  await wake(userId, workspaceId, result.runId, result.deviceId)
  return { runId: result.runId, continued: true }
}
