import { createHash } from 'node:crypto'
import type { z } from 'zod'
import { createBotSchema } from '@mikka/protocol/computer'
import { ActionFailureError } from '@/lib/action-error'
import { ComputerError, ComputerStore } from '@/lib/computer/store'
import { pool } from '@/lib/db'
import { defineRoute, routeError, routeJson } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
import { E2BKeyError } from '@/lib/secrets/flag'
import { WorkspaceError } from '@/lib/workspace-error'
import { selectedWorkspaceId } from '@/lib/workspace-selection'

type CreateBotBody = z.infer<typeof createBotSchema>

let cachedStore: ComputerStore | undefined

function getStore(): ComputerStore {
  cachedStore ??= new ComputerStore(pool)
  return cachedStore
}

/** Deterministic RFC 4122 UUID scoped to (userId, workspaceId, idempotencyKey) for durable Postgres ON CONFLICT idempotency. */
function deriveScopedRequestUuid(userId: string, workspaceId: string, key: string): string {
  const bytes = createHash('sha256')
    .update(`mikka:bot-create:v1\0${userId}\0${workspaceId.toLowerCase()}\0${key}`, 'utf8')
    .digest()
    .subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function extractWorkspaceId({ request }: { request: Request }): string | undefined {
  const all = new URL(request.url).searchParams.getAll('workspaceId')
  if (all.length !== 1) return undefined
  return selectedWorkspaceId(all[0]) ?? undefined
}

function validateQuery(request: Request): { ok: true } | { ok: false; param: string } {
  const searchParams = new URL(request.url).searchParams
  for (const key of searchParams.keys()) {
    if (key !== 'workspaceId') return { ok: false, param: key }
  }
  const all = searchParams.getAll('workspaceId')
  if (all.length === 0) return { ok: true }
  if (all.length > 1 || selectedWorkspaceId(all[0]) === null) return { ok: false, param: 'workspaceId' }
  return { ok: true }
}

function safeFailureCode(error: unknown): string {
  const { code, name } = (error && typeof error === 'object' ? error : {}) as { code?: unknown; name?: unknown }
  if (typeof code === 'string' && /^[a-z0-9_]{1,64}$/.test(code)) return code
  if (typeof name === 'string' && /^\w{1,64}$/.test(name)) return name
  return 'unknown'
}

const CONFLICT_ACTION_CODES = new Set(['submissionConflict', 'botDuplicateName', 'botAliasTaken'])
const VALIDATION_ACTION_CODES = new Set([
  'validationNameRequired',
  'validationGeneric',
  'botEnvironmentUnavailable',
  'botDefaultRepositoryUnavailable',
])

function handleStoreError(error: unknown, requestId: string): Response {
  if (error instanceof WorkspaceError) throw error
  if (error instanceof ActionFailureError) {
    if (CONFLICT_ACTION_CODES.has(error.code)) {
      return routeError(toMikkaErrorContract('RESOURCE_CONFLICT'), { requestId })
    }
    if (VALIDATION_ACTION_CODES.has(error.code)) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId })
    }
    return routeError(toMikkaErrorContract(error, { status: 403 }), { requestId })
  }
  if (error instanceof E2BKeyError) {
    return routeError(toMikkaErrorContract('UPSTREAM_UNAVAILABLE', { status: 503 }), { requestId })
  }
  if (error instanceof ComputerError) {
    return routeError(toMikkaErrorContract(error, { status: error.status }), { requestId })
  }
  console.error(JSON.stringify({ event: 'cloud_computer_failed', action: null, code: safeFailureCode(error) }))
  return routeError(toMikkaErrorContract('UPSTREAM_UNAVAILABLE', { status: 503 }), { requestId })
}

export const GET = defineRoute<'session', 'member'>(
  {
    auth: 'session',
    origin: 'any',
    workspace: 'member',
    workspaceId: extractWorkspaceId,
  },
  async ({ request, user, workspace, requestId }) => {
    const query = validateQuery(request)
    if (!query.ok) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: query.param })
    }
    try {
      const list = await getStore().listBots({ userId: user.id, workspaceId: workspace.id })
      return routeJson(list, 200)
    } catch (error) {
      return handleStoreError(error, requestId)
    }
  },
)

export const POST = defineRoute<'session', 'member', Record<string, string>, unknown, CreateBotBody, 'optional'>(
  {
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'member',
    workspaceId: extractWorkspaceId,
    write: true,
    idempotency: 'optional',
    maxBodyBytes: 16_384,
    bodySchema: createBotSchema,
  },
  async ({ request, user, workspace, body, requestId, idempotencyKey }) => {
    const query = validateQuery(request)
    if (!query.ok) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: query.param })
    }
    const actor = { userId: user.id, workspaceId: workspace.id }
    const derivedId = idempotencyKey ? deriveScopedRequestUuid(user.id, workspace.id, idempotencyKey) : undefined
    try {
      const created = derivedId === undefined && body.visibility === undefined
        ? await getStore().createBot(actor, body.name)
        : await getStore().createBot(actor, body.name, {
            ...(derivedId !== undefined ? { id: derivedId } : {}),
            ...(body.visibility !== undefined ? { visibility: body.visibility } : {}),
          })
      return routeJson(created, 201)
    } catch (error) {
      return handleStoreError(error, requestId)
    }
  },
)
