import 'server-only'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { ActionFailureError } from '@/lib/action-error'
import { pool } from '@/lib/db'
import { workspacePool } from '@/lib/workspace-db'
import { taskDestinationSchema, type TaskDestination } from '@/lib/task-destination'
import { taskRunSettingsSchema } from '@/lib/task-run-settings-schema'
import { chatBotId } from '@/lib/coordinator/coordinator-bot'
import { environmentConfiguration, environmentRepositories, projectRepositoryKey } from '@/lib/project-resources/contracts'
import { environmentRepositoryRows } from '@/lib/project-resources/environment-persistence'
import { readOwnedBotEnvironment } from '@/lib/tenant-data/bot-ownership'
import { startFactoryThreadWithAttempt } from '@/lib/threads/foreman-intake'
import { ThreadInvariantError } from '@/lib/threads/invariants'
import { InteropError } from './errors'
import { admitPrincipal, type InteropPrincipal } from './principal'

const normalizedUuid = z.uuid().transform(value => value.toLowerCase())

function normalizeMachine(machine?: TaskDestination): TaskDestination | undefined {
  if (!machine) return undefined
  if (machine.kind === 'cloud') return machine
  return {
    kind: 'device',
    deviceId: machine.deviceId.toLowerCase(),
    ...(machine.agentId ? { agentId: machine.agentId.toLowerCase() } : {}),
  }
}

/**
 * Direct Thread creation payload for `POST /api/v1/threads` (#4072 / #4066).
 * Requires only a user message; no mandatory `taskId`/`issueId` is needed.
 */
const createThreadInputSchema = z.strictObject({
  message: z.string().trim().min(1).max(10_000),
  requestId: normalizedUuid.optional(),
  environmentId: normalizedUuid.optional(),
  botId: normalizedUuid.optional(),
  repositoryKeys: z.array(projectRepositoryKey).min(1).max(100)
    .refine(keys => new Set(keys).size === keys.length)
    .optional(),
  repositoryKey: projectRepositoryKey.optional(),
  needsSpec: z.boolean().optional(),
  model: taskRunSettingsSchema.shape.model,
  machine: taskDestinationSchema.transform(normalizeMachine).optional(),
}).refine(input => !input.repositoryKeys || !input.repositoryKey || input.repositoryKeys.includes(input.repositoryKey))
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

function mapStartThreadError(error: unknown): never {
  if (error instanceof InteropError) throw error
  if (error instanceof ThreadInvariantError) throw new InteropError('interop_invalid_request', { cause: error })
  if (error instanceof ActionFailureError) {
    if (error.code === 'botNotFound' || error.code === 'workspaceAccessDenied' || error.code === 'authRequired')
      throw new InteropError('interop_not_found', { cause: error })
    if (error.code === 'threadModelUnavailable' || error.code === 'coordinatorUnavailable' || error.code === 'executionPlaceInvalid')
      throw new InteropError('interop_send_unavailable', { detail: 'bot_unavailable', cause: error })
    if (error.code === 'threadCannotContinue')
      throw new InteropError('interop_send_unavailable', { detail: 'thread_cannot_continue', cause: error })
    throw new InteropError('interop_invalid_request', { cause: error })
  }
  throw error
}

async function resolveDefaultPlanRepositoryKey(userId: string, workspaceId: string, environmentId: string): Promise<string | undefined> {
  const { rows: [row] } = await workspacePool.query<{ configuration: unknown; repositories: unknown }>(
    `SELECT configuration, repositories FROM workspace_environments WHERE id=$1 AND "workspaceId"=$2 AND "archivedAt" IS NULL
      AND (scope='workspace' OR "ownerId"=$3)`,
    [environmentId, workspaceId, userId],
  )
  const config = environmentConfiguration.safeParse(row?.configuration)
  if (!row || !config.success || !environmentRepositories.safeParse(row.repositories ?? []).success) return undefined
  const startRepos = environmentRepositoryRows({ configuration: config.data, repositories: row.repositories })
    .filter(repo => repo.clone === 'start')
  return startRepos.find(repo => repo.primary)?.key ?? (startRepos.length === 1 ? startRepos[0]!.key : undefined)
}

export async function createDirectThread(
  principal: Extract<InteropPrincipal, { kind: 'account' }>,
  input: CreateThreadInput,
) {
  await admitPrincipal(principal)
  const { userId, workspaceId } = principal
  const { message, model, repositoryKeys, needsSpec } = input
  const requestId = (input.requestId ?? randomUUID()).toLowerCase()
  const environmentId = input.environmentId?.toLowerCase()
  const requestedBotId = input.botId?.toLowerCase()
  const machine = normalizeMachine(input.machine)

  if (machine?.kind === 'cloud' && machine.provider === 'cloudflare')
    throw new InteropError('interop_invalid_request')

  let botId: string
  try {
    botId = (await chatBotId(userId, requestedBotId, workspaceId)).toLowerCase()
  } catch (error) {
    mapStartThreadError(error)
  }

  if (environmentId) {
    const environment = await workspacePool.query(
      `SELECT 1 FROM workspace_environments WHERE id=$1 AND "workspaceId"=$2 AND "archivedAt" IS NULL
        AND (scope='workspace' OR "ownerId"=$3)`, [environmentId, workspaceId, userId])
    if (!environment.rowCount) throw new InteropError('interop_not_found')
  }
  if (machine?.kind === 'device') {
    const device = await pool.query(
      `SELECT 1 FROM devices d WHERE d.id=$1 AND d."ownerId"=$2 AND d.kind='local' AND d.enabled AND d."removedAt" IS NULL
        AND ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM agents a
          WHERE a.id=$3 AND a."deviceId"=d.id AND a."userId"=d."ownerId"))`,
      [machine.deviceId, userId, machine.agentId ?? null])
    if (!device.rowCount) throw new InteropError('interop_not_found')
  }

  // Fail closed on foreign/missing Bot or mismatched Environment before model resolution.
  const owner = { ownerId: userId, workspaceId }
  const bot = await readOwnedBotEnvironment(pool, owner, botId)
  if (!bot) throw new InteropError('interop_not_found')
  if (!bot.environmentId || (environmentId && environmentId !== bot.environmentId.toLowerCase()))
    throw new InteropError('interop_invalid_request')

  let effectiveRepositoryKey = input.repositoryKey ?? (needsSpec && repositoryKeys?.length === 1 ? repositoryKeys[0] : undefined)
  if (needsSpec && !effectiveRepositoryKey && !repositoryKeys) {
    effectiveRepositoryKey = await resolveDefaultPlanRepositoryKey(userId, workspaceId, bot.environmentId)
  }

  let started: { threadId: string; attemptId: string; duplicate: boolean }
  try {
    started = await startFactoryThreadWithAttempt(
      owner,
      {
        expectedOwnerId: userId,
        expectedWorkspaceId: workspaceId,
        requestId,
        botId,
        environmentId: environmentId ?? (needsSpec ? bot.environmentId.toLowerCase() : null),
        message,
        ...(repositoryKeys ? { repositoryKeys } : {}),
        ...(effectiveRepositoryKey ? { repositoryKey: effectiveRepositoryKey } : {}),
        ...(needsSpec !== undefined ? { needsSpec } : {}),
      },
      machine || model ? { machine, model } : undefined,
    )
  } catch (error) {
    mapStartThreadError(error)
  }

  return {
    threadId: started.threadId,
    eventId: started.attemptId,
    duplicate: started.duplicate,
    botId,
    workspaceId,
    requestId,
    status: 'accepted' as const,
    environmentId: environmentId ?? null,
    model: model ?? null,
    machine: machine ?? null,
  }
}
