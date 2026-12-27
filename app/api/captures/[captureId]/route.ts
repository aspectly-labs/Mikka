import { z } from 'zod'
import { CAPTURE_CONTENT_TYPES } from '@mikka/protocol/capture'
import { captureFileResponse } from '@/lib/captures/serve'
import { readCapture } from '@/lib/captures/store'
import {
  defineRoute,
  NO_STORE_PRIVATE_HEADERS,
  routeError,
} from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
import { captureOutsideToken } from '@/lib/tokens/scope'
import { WorkspaceError } from '@/lib/workspace-error'

const ERROR_HEADERS = {
  ...NO_STORE_PRIVATE_HEADERS,
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
} as const

const ALLOWED_CAPTURE_CONTENT_TYPES = new Set<string>(CAPTURE_CONTENT_TYPES)

/** `GET /api/captures/:captureId`: one of the person's screenshots or recordings. */
export const GET = defineRoute<'session', 'pat-scoped', { captureId: string }>(
  {
    route: '/api/captures/[captureId]',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    onAuthFailure: () => routeError(toMikkaErrorContract('AUTH_REQUIRED'), {
      headers: ERROR_HEADERS,
    }),
    onWorkspaceError: () => routeError(toMikkaErrorContract('RESOURCE_NOT_FOUND'), {
      headers: ERROR_HEADERS,
    }),
  },
  async ({ request, user, params, requestId }) => {
    if (request.headers.get('sec-fetch-site') === 'cross-site') {
      return routeError(toMikkaErrorContract('WORKSPACE_ACCESS_DENIED'), {
        requestId,
        headers: ERROR_HEADERS,
      })
    }

    const unexpectedKey = new URL(request.url).searchParams.keys().next().value
    if (unexpectedKey !== undefined) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
        requestId,
        param: unexpectedKey,
        headers: ERROR_HEADERS,
      })
    }

    const parsedId = z.uuid().safeParse(params.captureId)
    if (!parsedId.success) {
      return routeError(toMikkaErrorContract('RESOURCE_NOT_FOUND'), {
        requestId,
        headers: ERROR_HEADERS,
      })
    }

    try {
      if (await captureOutsideToken(user, parsedId.data)) {
        return routeError(toMikkaErrorContract('RESOURCE_NOT_FOUND'), {
          requestId,
          headers: ERROR_HEADERS,
        })
      }
      const found = await readCapture(user.id, parsedId.data)
      if (!found) {
        return routeError(toMikkaErrorContract('RESOURCE_NOT_FOUND'), {
          requestId,
          headers: ERROR_HEADERS,
        })
      }
      if (!ALLOWED_CAPTURE_CONTENT_TYPES.has(found.contentType)) {
        return routeError(toMikkaErrorContract('INTERNAL_ERROR'), {
          requestId,
          headers: ERROR_HEADERS,
        })
      }
      return captureFileResponse(request, found, {
        'cache-control': 'private, no-store',
        'referrer-policy': 'no-referrer',
      })
    } catch (error) {
      if (error instanceof WorkspaceError) throw error
      console.error('Capture read failed', {
        name: error instanceof Error ? error.name : 'UnknownError',
        requestId,
      })
      return routeError(toMikkaErrorContract('UPSTREAM_UNAVAILABLE', { status: 503 }), {
        requestId,
        headers: ERROR_HEADERS,
      })
    }
  },
)

