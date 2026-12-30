import { createHash } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import { splitChatFiles } from '@mikka/protocol/chat-attachments'
import { ActionFailureError } from '../../lib/action-error'
import { messageReferences } from '../../lib/composer-references'
import { ensureCoordinatorBot } from '../../lib/computer/auto-runtime'
import { assertCredentialSafeChat } from '../../lib/credentials/chat-guard'
import { pool } from '../../lib/db'
import { agentRuns } from '../../lib/db/schema'
import { admitDirectTurn } from '../../lib/factory/direct-turn-store'
import { unavailableReferences } from '../../lib/message-references'
import { writeTransaction } from '../../lib/operations/write-transaction'
import { withProjectResourceLease } from '../../lib/project-resources/store'
import { readOwnedBotEnvironment, readOwnedBotForEnvironment } from '../../lib/tenant-data/bot-ownership'
import { queueStandaloneDevice } from '../../lib/threads/queue-device'
import { wakeThreadExecution } from '../../lib/threads/standalone'
import { startThreadInput, type StartThreadInput } from '../../lib/threads/standalone-input'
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

/** Seed a worker using a real Foreman grant and the native queue. */
export async function seedNativeThread(reader: { id: string }, workspaceId: string, input: StartThreadInput) {
  const parsed = startThreadInput.safeParse(input)
  if (!parsed.success) throw new ActionFailureError('validationGeneric')
  const { expectedOwnerId, expectedWorkspaceId, requestId, message, machine,
    botId = null, environmentId = null, model, repositoryKey } = parsed.data
  if (machine?.kind !== 'device') throw new ActionFailureError('validationGeneric')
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
    botId: requestedBotId ?? undefined }
  const fingerprint = createHash('sha256').update(JSON.stringify(request)).digest('hex')
  const receipt = await admissionReceipt(pool, userId, workspaceId, key, fingerprint)
  if (receipt) return receipt
  const binding = await resolveStartThreadBinding(userId, workspaceId, requestedBotId, requestedEnvironmentId)
  const params = {
    userId, workspaceId, botId: binding.botId, message, machine,
    environmentId: binding.environmentId, model, repositoryKey,
  }
  const result = await withProjectResourceLease(reader, workspaceId, () => writeTransaction(pool, async client => {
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
    await authorizeForemanDelegation(client, scope, attemptId, { outcome: 'deliverable', needsSpec: false })
    await settleForemanTurn(client, scope, attemptId, 'execution')
    const { runId } = await queueStandaloneDevice(client, { ...params, threadId: thread.id, foremanAttemptId: attemptId })
    await tx.update(agentRuns).set({ dispatchKey: key, dispatchFingerprint: fingerprint }).where(and(
      eq(agentRuns.id, runId), eq(agentRuns.userId, userId), eq(agentRuns.workspaceId, workspaceId), eq(agentRuns.threadId, thread.id),
    ))
    await admitDirectTurn(client, runId, userId, workspaceId, attemptId)
    return { threadId: thread.id, runId, duplicate: false as const }
  }))
  if (!result.duplicate) await wakeThreadExecution(userId, workspaceId, result.runId, machine.deviceId)
  return { threadId: result.threadId, duplicate: result.duplicate }
}
