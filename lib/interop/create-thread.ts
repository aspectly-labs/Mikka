import 'server-only'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { ActionFailureError } from '@/lib/action-error'
import { db, pool } from '@/lib/db'
import { workspacePool } from '@/lib/workspace-db'
import { SubmissionConflictError } from '@/lib/coordinator/record-submission'
import { recordPersonalSubmission } from '@/lib/coordinator-submission'
import { taskDestinationSchema, type TaskDestination } from '@/lib/task-destination'
import { taskRunSettingsSchema, type TaskRunSettings } from '@/lib/task-run-settings-schema'
import { InteropError } from './errors'
import { admitPrincipal, principalReader, type InteropPrincipal } from './principal'
import { startThreadInput } from '@/lib/threads/standalone-input'

const normalizedUuid = z.uuid().transform(value => value.toLowerCase())

/**
 * Direct Thread creation payload for `POST /api/v1/threads` (#4072 / #4066).
 * Requires only a user message; no mandatory `taskId`/`issueId` is needed.
 */
export const createThreadInputSchema = z.strictObject({
  message: z.string().trim().min(1).max(10_000),
  requestId: normalizedUuid.optional(),
  environmentId: normalizedUuid.optional(),
  botId: normalizedUuid.optional(),
  model: taskRunSettingsSchema.shape.model,
  machine: taskDestinationSchema.optional(),
})
export type CreateThreadInput = z.infer<typeof createThreadInputSchema>

// Omitted botId retains the existing Coordinator submission. Explicit null
// requests a work Thread and requires a replay key, just like the browser.
const standaloneInput = startThreadInput.omit({ expectedOwnerId: true, expectedWorkspaceId: true })
  .extend({ botId: z.null(), requestId: normalizedUuid })
type StandaloneInput = z.infer<typeof standaloneInput>

export const createThreadResultSchema = z.strictObject({
  eventId: z.uuid(),
  botId: z.uuid(),
  workspaceId: z.uuid(),
  requestId: z.uuid(),
  duplicate: z.boolean(),
  status: z.literal('accepted'),
  environmentId: z.uuid().nullable(),
  model: taskRunSettingsSchema.shape.model.unwrap().nullable(),
  machine: taskDestinationSchema.nullable(),
})
export type CreateThreadResult = z.infer<typeof createThreadResultSchema>

/**
 * Resolve `requestId` from the request body or the `Idempotency-Key` header.
 * Rejects mismatched keys or malformed payloads fail-closed.
 */
export function extractCreateThreadInput(
  body: Record<string, unknown>,
  idempotencyHeader?: string | null,
): CreateThreadInput | StandaloneInput {
  const headerKey = typeof idempotencyHeader === 'string' && idempotencyHeader.trim().length > 0
    ? idempotencyHeader.trim()
    : undefined
  if (headerKey !== undefined && body.requestId !== undefined) {
    const parsedHeader = normalizedUuid.safeParse(headerKey)
    const parsedBody = normalizedUuid.safeParse(body.requestId)
    if (!parsedHeader.success || !parsedBody.success || parsedHeader.data !== parsedBody.data) {
      throw new InteropError('interop_invalid_request')
    }
  }
  const merged = body.requestId === undefined && headerKey !== undefined
    ? { ...body, requestId: headerKey }
    : body
  const parsed = (body.botId === null ? standaloneInput : createThreadInputSchema).safeParse(merged)
  if (!parsed.success) throw new InteropError('interop_invalid_request', { cause: parsed.error })
  return parsed.data
}

export async function startAccountThread(principal: Extract<InteropPrincipal, { kind: 'account' }>, input: StandaloneInput) {
  await admitPrincipal(principal)
  const reader = principalReader(principal)
  if (!reader) throw new InteropError('interop_scope_required')
  const { startStandaloneThread } = await import('@/lib/threads/standalone')
  const { actAs } = await import('@/lib/acting-user')
  try {
    return await actAs(reader, () => startStandaloneThread(reader, principal.workspaceId, {
      ...input, expectedOwnerId: principal.userId, expectedWorkspaceId: principal.workspaceId,
    }))
  } catch (cause) {
    if (!(cause instanceof ActionFailureError)) throw cause
    if (cause.code === 'submissionConflict' || cause.code === 'validationGeneric')
      throw new InteropError('interop_invalid_request', { cause })
    throw new InteropError('interop_send_unavailable', { cause })
  }
}

type QueryExecutor = {
  query: (text: string, values?: readonly unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>
}

type DirectSubmissionOptions = {
  botId: string
  submissionId: string
  filesValidated: true
  taskDestination?: TaskDestination
  threadRunSettings?: TaskRunSettings
}

export type CreateDirectThreadDeps = {
  admit?: (principal: InteropPrincipal) => Promise<void>
  pool?: QueryExecutor
  workspacePool?: QueryExecutor
  resolveOwnedBotId?: (principal: Extract<InteropPrincipal, { kind: 'account' }>, botId: string) => Promise<string>
  resolveDefaultBotId?: (userId: string, workspaceId: string) => Promise<string>
  assertCredentialSafe?: (ownerId: string, text: string) => Promise<void>
  recordSubmission?: typeof recordDirectSubmission
  wake?: (userId: string) => Promise<void>
  generateRequestId?: () => string
}

async function recordDirectSubmission(
  userId: string,
  message: string,
  options: DirectSubmissionOptions,
  workspaceId: string,
) {
  const { ensureDirectThreadHome } = await import('@/lib/threads/runtime-wiring')
  const { submissionId, botId } = options
  return db.transaction(async tx => {
    // The coordinator deduplicates per Bot. Serialize the API's account-wide
    // request key before checking whether a different Bot already claimed it.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'direct-thread:' + userId + ':' + submissionId}, 0))`)
    const crossBot = await tx.execute(sql`SELECT 1 FROM coordinator_events
      WHERE "userId"=${userId} AND kind='user_message' AND payload->>'submissionId'=${submissionId}
      AND "botId" IS DISTINCT FROM ${botId}::uuid LIMIT 1`)
    if (crossBot.rows.length) throw new InteropError('interop_invalid_request')

    const receipt = await recordPersonalSubmission(tx, userId, message, options)
    if (!receipt.duplicate) {
      const home = await ensureDirectThreadHome(tx, { workspaceId, ownerId: userId, botId })
      const requested = options.threadRunSettings?.environmentId
      if (requested && home.environmentId && requested !== home.environmentId) {
        throw new InteropError('interop_invalid_request')
      }
    }
    return receipt
  })
}

/**
 * Create and dispatch a direct Thread through the existing Eve personal
 * submission + coordinator wake path (no second scheduler).
 *
 * - Authenticated account principal pinned to one workspace.
 * - Strict idempotency on `requestId` via `recordPersonalSubmission`.
 * - Fail-closed tenant/ownership verification for optional `botId`,
 *   `environmentId`, and local `machine` device/agent targets.
 */
export async function createDirectThread(
  principal: InteropPrincipal,
  rawInput: unknown,
  deps: CreateDirectThreadDeps = {},
): Promise<CreateThreadResult> {
  if (principal.kind !== 'account') throw new InteropError('interop_scope_required')
  const parsed = createThreadInputSchema.safeParse(rawInput)
  if (!parsed.success) throw new InteropError('interop_invalid_request', { cause: parsed.error })

  const admit = deps.admit ?? admitPrincipal
  await admit(principal)

  const dbPool: QueryExecutor = deps.pool ?? pool
  const envPool: QueryExecutor = deps.workspacePool ?? workspacePool
  const { userId, workspaceId } = principal
  const { message, environmentId, model, machine } = parsed.data
  const requestId = parsed.data.requestId ?? (deps.generateRequestId ?? randomUUID)().toLowerCase()

  // Resolve and authorize target Bot (explicit owned bot in workspace via canonical owner reader, else workspace Coordinator).
  let botId: string
  if (parsed.data.botId) {
    const resolveOwned = deps.resolveOwnedBotId ?? (async (p, id) => {
      const { listOwnerBots } = await import('@/lib/coordinator/coordinator-bot')
      const owned = await listOwnerBots(p.userId, p.workspaceId)
      const match = owned.find(row => row.id === id)
      if (!match) throw new InteropError('interop_not_found')
      return match.id
    })
    botId = await resolveOwned(principal, parsed.data.botId)
  } else {
    const resolveDefault = deps.resolveDefaultBotId ?? (async (uid: string, wid: string) => {
      const { chatBotId } = await import('@/lib/coordinator/coordinator-bot')
      return chatBotId(uid, null, wid)
    })
    botId = await resolveDefault(userId, workspaceId)
  }

  // Authorize optional Environment within the principal's workspace (workspace-scoped or owned personal).
  if (environmentId) {
    const envCheck = await envPool.query(
      'SELECT 1 FROM workspace_environments WHERE id=$1 AND "workspaceId"=$2 AND "archivedAt" IS NULL AND (scope=\'workspace\' OR "ownerId"=$3)',
      [environmentId, workspaceId, userId],
    )
    if (!envCheck.rowCount && envCheck.rows.length === 0) throw new InteropError('interop_not_found')
  }

  // Authorize optional local device (and optional agent on that device).
  if (machine?.kind === 'device') {
    const devCheck = await dbPool.query(
      'SELECT 1 FROM devices WHERE id=$1 AND "ownerId"=$2 AND kind=\'local\' AND enabled=true',
      [machine.deviceId, userId],
    )
    if (!devCheck.rowCount && devCheck.rows.length === 0) throw new InteropError('interop_not_found')
    if (machine.agentId) {
      const agentCheck = await dbPool.query(
        'SELECT 1 FROM agents WHERE id=$1 AND "userId"=$2 AND "deviceId"=$3',
        [machine.agentId, userId, machine.deviceId],
      )
      if (!agentCheck.rowCount && agentCheck.rows.length === 0) throw new InteropError('interop_not_found')
    }
  }

  const assertCredentialSafe = deps.assertCredentialSafe ?? (async (uid: string, text: string) => {
    const { assertCredentialSafeChat } = await import('@/lib/credentials/chat-guard')
    await assertCredentialSafeChat(uid, text)
  })
  try {
    await assertCredentialSafe(userId, message)
  } catch (error) {
    if (error instanceof ActionFailureError) throw new InteropError('interop_invalid_request', { cause: error })
    throw error
  }

  const threadRunSettings: TaskRunSettings | undefined = environmentId || model
    ? { ...(environmentId ? { environmentId } : {}), ...(model ? { model } : {}) }
    : undefined

  const record = deps.recordSubmission ?? recordDirectSubmission
  let recorded: { eventId: string; duplicate: boolean }
  try {
    recorded = await record(userId, message, {
      botId,
      submissionId: requestId,
      filesValidated: true,
      ...(machine ? { taskDestination: machine } : {}),
      ...(threadRunSettings ? { threadRunSettings } : {}),
    }, workspaceId)
  } catch (error) {
    if (error instanceof SubmissionConflictError || error instanceof ActionFailureError) {
      throw new InteropError('interop_invalid_request', { cause: error })
    }
    throw error
  }

  if (!recorded.duplicate) {
    const wake = deps.wake ?? (async (uid: string) => {
      const { wakeCoordinator } = await import('@/lib/coordinator/wake')
      await wakeCoordinator(uid)
    })
    await wake(userId)
  }

  return createThreadResultSchema.parse({
    eventId: recorded.eventId,
    botId,
    workspaceId,
    requestId,
    duplicate: recorded.duplicate,
    status: 'accepted',
    environmentId: environmentId ?? null,
    model: model ?? null,
    machine: machine ?? null,
  })
}
