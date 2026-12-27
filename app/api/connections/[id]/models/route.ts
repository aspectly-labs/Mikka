import { z } from 'zod'
import { ActionFailureError } from '@/lib/action-error'
import { connectionModels, setConnectionModels, type ConnectionModelEntry } from '@/lib/connection-models'
import { isPatSession, sameOriginMutationAllowed } from '@/lib/http-security'
import {
  defineRoute,
  NO_STORE_PRIVATE_HEADERS,
  routeError,
  routeJson,
  workspaceErrorResponse,
} from '@/lib/primitives/define-route'
import { attachErrorContract, toMikkaErrorContract, type MikkaErrorContract } from '@/lib/primitives/error-contract'
import { WorkspaceError } from '@/lib/workspace-error'

const RESPONSE_HEADERS = {
  ...NO_STORE_PRIVATE_HEADERS,
  'X-Content-Type-Options': 'nosniff',
} as const

const SAFE_PARAM_RE = /^[A-Za-z0-9_.-]{1,128}$/
const FORBIDDEN_MODEL_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_PATCH_MODELS = 200

const modelIdSchema = z
  .string()
  .min(1)
  .max(128)
  .refine(
    value =>
      value === value.trim()
      && !FORBIDDEN_MODEL_KEYS.has(value)
      && ![...value].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127),
  )

const patchModelsBodySchema = z.object({
  models: z
    .record(modelIdSchema, z.boolean())
    .refine(entries => {
      const count = Object.keys(entries).length
      return count >= 1 && count <= MAX_PATCH_MODELS
    }),
}).strict()

function withRequestId(contract: MikkaErrorContract, requestId: string): MikkaErrorContract {
  return { ...contract, requestId }
}

function firstSafeIssueParam(error: z.ZodError): string {
  const path = error.issues[0]?.path?.map(String).join('.') ?? ''
  return path && SAFE_PARAM_RE.test(path) ? path : 'body'
}

function sanitizeModelsList(models: readonly ConnectionModelEntry[]): ConnectionModelEntry[] {
  return models.map(entry => ({
    id: entry.id,
    known: entry.known,
    enabled: entry.enabled,
  }))
}

function failConnectionModels(error: unknown, requestId: string): Response {
  if (error instanceof WorkspaceError) throw error
  if (error instanceof ActionFailureError) {
    return routeJson(
      attachErrorContract({ error: error.code }, withRequestId(toMikkaErrorContract(error.code, { status: 404 }), requestId)),
      404,
      RESPONSE_HEADERS,
    )
  }
  console.error('Connection models request failed', {
    name: error instanceof Error ? error.name : 'UnknownError',
    requestId,
  })
  return routeJson(
    attachErrorContract(
      { error: 'connectionModelsUnavailable' },
      withRequestId(toMikkaErrorContract('UPSTREAM_UNAVAILABLE', { status: 503 }), requestId),
    ),
    503,
    RESPONSE_HEADERS,
  )
}

const onAuthFailure = () => routeJson(
  attachErrorContract({ error: 'authRequired' }, toMikkaErrorContract('AUTH_REQUIRED')),
  401,
  RESPONSE_HEADERS,
)

const onOriginFailure = () => routeJson(
  attachErrorContract({ error: 'originNotAllowed' }, toMikkaErrorContract('WORKSPACE_ACCESS_DENIED')),
  403,
  RESPONSE_HEADERS,
)

const onWorkspaceError = (error: WorkspaceError) => {
  const base = workspaceErrorResponse(error)
  const safeCode = base.status === 403
    ? (error.code === 'workspaceMembershipSuspended' ? 'workspaceMembershipSuspended' : 'workspaceAccessDenied')
    : 'generic'
  return routeJson(
    attachErrorContract(
      { error: safeCode },
      toMikkaErrorContract(safeCode, { status: base.status }),
    ),
    base.status,
    RESPONSE_HEADERS,
  )
}

function validateConnectionTarget(request: Request, id: string, requestId: string): Response | undefined {
  const unexpectedKey = new URL(request.url).searchParams.keys().next().value
  const param = unexpectedKey ?? (z.uuid().safeParse(id).success ? undefined : 'id')
  if (param !== undefined) {
    return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param, headers: RESPONSE_HEADERS })
  }
}

// #2938 (1): the connection's model list — [{id, known, enabled}].
export const GET = defineRoute<'session', 'pat-scoped', { id: string }>(
  {
    route: '/api/connections/[id]/models',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    onAuthFailure,
    onWorkspaceError,
  },
  async ({ request, session, params, requestId }) => {
    if (request.headers.get('sec-fetch-site') === 'cross-site') {
      return routeJson(
        attachErrorContract({ error: 'originNotAllowed' }, withRequestId(toMikkaErrorContract('WORKSPACE_ACCESS_DENIED'), requestId)),
        403,
        RESPONSE_HEADERS,
      )
    }

    const invalid = validateConnectionTarget(request, params.id, requestId)
    if (invalid) return invalid

    try {
      const models = await connectionModels(session.user, params.id)
      return routeJson({ models: sanitizeModelsList(models) }, 200, RESPONSE_HEADERS)
    } catch (error) {
      return failConnectionModels(error, requestId)
    }
  },
)

// PATCH {models: {id: enabled}} — naturally idempotent state-setter in Postgres under FOR UPDATE row lock.
export const PATCH = defineRoute<'session', 'pat-scoped', { id: string }, unknown, undefined, 'optional'>(
  {
    route: '/api/connections/[id]/models',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    // Credentials, permissions, money and deletion: the session is read from the database, not the cookie cache.
    freshSession: true,
    idempotency: 'optional',
    maxBodyBytes: 32_768,
    onOriginFailure,
    onAuthFailure,
    onWorkspaceError,
  },
  async ({ request, session, params, requestId }) => {
    if (!isPatSession(session) && !sameOriginMutationAllowed(request)) {
      return routeJson(
        attachErrorContract({ error: 'originNotAllowed' }, withRequestId(toMikkaErrorContract('WORKSPACE_ACCESS_DENIED'), requestId)),
        403,
        RESPONSE_HEADERS,
      )
    }

    const invalid = validateConnectionTarget(request, params.id, requestId)
    if (invalid) return invalid

    const contentType = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    if (contentType !== 'application/json') {
      return routeJson(
        attachErrorContract({ error: 'validationGeneric' }, withRequestId(toMikkaErrorContract('VALIDATION_ERROR'), requestId)),
        415,
        RESPONSE_HEADERS,
      )
    }

    let jsonPayload: unknown
    try {
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(await request.arrayBuffer())
      jsonPayload = JSON.parse(decoded)
    } catch {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
        requestId,
        param: 'body',
        headers: RESPONSE_HEADERS,
      })
    }

    const parsed = patchModelsBodySchema.safeParse(jsonPayload)
    if (!parsed.success) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
        requestId,
        param: firstSafeIssueParam(parsed.error),
        headers: RESPONSE_HEADERS,
      })
    }

    const sortedEntries = Object.entries(parsed.data.models)
      .sort(([left], [right]) => left.localeCompare(right))
    const sanitizedUpdates = Object.fromEntries(sortedEntries)

    try {
      const result = await setConnectionModels(session.user, params.id, sanitizedUpdates)
      return routeJson({ models: sanitizeModelsList(result) }, 200, RESPONSE_HEADERS)
    } catch (error) {
      return failConnectionModels(error, requestId)
    }
  },
)
