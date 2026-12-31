import 'server-only'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { ActionFailureError } from '@/lib/action-error'
import { db, pool } from '@/lib/db'
import { workspacePool } from '@/lib/workspace-db'
import { SubmissionConflictError } from '@/lib/coordinator/record-submission'
import { recordPersonalSubmission } from '@/lib/coordinator-submission'
import { taskDestinationSchema } from '@/lib/task-destination'
import { taskRunSettingsSchema } from '@/lib/task-run-settings-schema'
import { chatBotId } from '@/lib/coordinator/coordinator-bot'
import { assertCredentialSafeChat } from '@/lib/credentials/chat-guard'
import { ThreadInvariantError } from '@/lib/threads/invariants'
import { admitForemanTurn } from '@/lib/factory/foreman'
import { botChatLockSql } from '@/lib/eve/submission'
import { ensureBotHomeThread } from '@/lib/threads/store'
import { InteropError } from './errors'
import { admitPrincipal, type InteropPrincipal } from './principal'

const normalizedUuid = z.uuid().transform(value => value.toLowerCase())

/**
 * Direct Thread creation payload for `POST /api/v1/threads` (#4072 / #4066).
 * Requires only a user message; no mandatory `taskId`/`issueId` is needed.
 */
const createThreadInputSchema = z.strictObject({
  message: z.string().trim().min(1).max(10_000),
  requestId: normalizedUuid.optional(),
  environmentId: normalizedUuid.optional(),
  botId: normalizedUuid.optional(),
  model: taskRunSettingsSchema.shape.model,
  machine: taskDestinationSchema.optional(),
})
type CreateThreadInput = z.infer<typeof createThreadInputSchema>

/** Body and header identify the same submission, even with different UUID casing. */
export function extractCreateThreadInput(
  body: Record<string, unknown>,
  idempotencyHeader?: string | null,
): CreateThreadInput {
  const key = idempotencyHeader?.trim()
  const parsed = createThreadInputSchema.safeParse(body.requestId === undefined && key ? { ...body, requestId: key } : body)
  if (!parsed.success) throw new InteropError('interop_invalid_request', { cause: parsed.error })
  if (key && parsed.data.requestId !== key.toLowerCase()) throw new InteropError('interop_invalid_request')
  return parsed.data
}

export async function createDirectThread(
  principal: Extract<InteropPrincipal, { kind: 'account' }>,
  input: CreateThreadInput,
) {
  await admitPrincipal(principal)
  const { userId, workspaceId } = principal
  const { message, environmentId, model, machine, requestId = randomUUID() } = input
  const botId = await chatBotId(userId, input.botId, workspaceId)

  if (environmentId) {
    const environment = await workspacePool.query(
      `SELECT 1 FROM workspace_environments WHERE id=$1 AND "workspaceId"=$2 AND "archivedAt" IS NULL
        AND (scope='workspace' OR "ownerId"=$3)`, [environmentId, workspaceId, userId])
    if (!environment.rowCount) throw new InteropError('interop_not_found')
  }
  if (machine?.kind === 'device') {
    const device = await pool.query(
      `SELECT 1 FROM devices d WHERE d.id=$1 AND d."ownerId"=$2 AND d.kind='local' AND d.enabled
        AND ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM agents a
          WHERE a.id=$3 AND a."deviceId"=d.id AND a."userId"=d."ownerId"))`,
      [machine.deviceId, userId, machine.agentId ?? null])
    if (!device.rowCount) throw new InteropError('interop_not_found')
  }

  let recorded
  try {
    await assertCredentialSafeChat(userId, message)
    recorded = await db.transaction(async tx => {
      // Personal submissions deduplicate per Bot. The request ID is account-wide.
      if (input.requestId) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'direct-thread:' + userId + ':' + requestId}, 0))`)
        const previous = await tx.execute(sql`SELECT 1 FROM coordinator_events
          WHERE "userId"=${userId} AND kind='user_message' AND payload->>'submissionId'=${requestId}
            AND "botId" IS DISTINCT FROM ${botId}::uuid LIMIT 1`)
        if (previous.rows.length) throw new InteropError('interop_invalid_request')
      }
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${botChatLockSql(userId, botId)},0))`)
      // The home writer locks the active, owned Bot in this Workspace until commit.
      const home = await ensureBotHomeThread(tx, { workspaceId, ownerId: userId, botId })
      if (!home) throw new InteropError('interop_not_found')
      if (environmentId && environmentId !== home.environmentId) throw new InteropError('interop_invalid_request')
      const submission = await recordPersonalSubmission(tx, userId, message, {
        botId, submissionId: requestId, filesValidated: true, taskDestination: machine,
        threadRunSettings: environmentId || model ? { ...(environmentId && { environmentId }), ...(model && { model }) } : undefined,
      })
      if (!submission.duplicate) await admitForemanTurn(tx, { ownerId: userId, workspaceId, botId, threadId: home.id }, submission.eventId)
      return submission
    })
  } catch (error) {
    if (error instanceof SubmissionConflictError || error instanceof ActionFailureError || error instanceof ThreadInvariantError)
      throw new InteropError('interop_invalid_request', { cause: error })
    throw error
  }
  if (!recorded.duplicate) {
    const { wakeCoordinator } = await import('@/lib/coordinator/wake')
    await wakeCoordinator(userId)
  }
  return {
    ...recorded, botId, workspaceId, requestId, status: 'accepted' as const,
    environmentId: environmentId ?? null, model: model ?? null, machine: machine ?? null,
  }
}
