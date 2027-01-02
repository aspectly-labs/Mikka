import type { z } from 'zod'
import { createBotSchema } from '@mikka/protocol/computer'
import { ActionFailureError } from '@/lib/action-error'
import { deriveScopedBotRequestUuid } from '@/lib/bot-idempotency'
import { ComputerError, ComputerStore } from '@/lib/computer/store'
import { pool } from '@/lib/db'
import { defineRoute, routeError, routeJson } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
import { E2BKeyError } from '@/lib/secrets/flag'
import { WorkspaceError } from '@/lib/workspace-error'
import { workspaceIdQuery } from '@/lib/workspace-selection'

type CreateBotBody = z.infer<typeof createBotSchema>

let cachedStore: ComputerStore | undefined

function getStore(): ComputerStore {
  cachedStore ??= new ComputerStore(pool)
  return cachedStore
}

function invalidQueryParam(request: Request) {
  const query = new URL(request.url).searchParams
  for (const key of query.keys()) {
    if (key !== 'workspaceId') return key
  }
  return workspaceIdQuery(query) === null ? 'workspaceId' : undefined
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
    workspaceId: workspaceIdQuery,
  },
  async ({ request, user, workspace, requestId }) => {
    const param = invalidQueryParam(request)
    if (param !== undefined) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param })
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
    workspaceId: workspaceIdQuery,
    idempotency: 'optional',
    maxBodyBytes: 16_384,
    bodySchema: createBotSchema,
  },
  async ({ request, user, workspace, body, requestId, idempotencyKey }) => {
    const param = invalidQueryParam(request)
    if (param !== undefined) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param })
    }
    const actor = { userId: user.id, workspaceId: workspace.id }
    const derivedId = idempotencyKey ? deriveScopedBotRequestUuid(user.id, workspace.id, idempotencyKey) : undefined
    try {
      const created = await getStore().createBot(actor, body.name, {
        environmentId: body.environmentId, id: derivedId, visibility: body.visibility,
      })
      return routeJson(created, 201)
    } catch (error) {
      return handleStoreError(error, requestId)
    }
  },
)
