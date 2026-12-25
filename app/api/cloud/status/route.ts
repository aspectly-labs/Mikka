import { z } from 'zod'
import { CLOUD_ERROR_CODES, type CloudErrorCode } from '@/lib/cloud-services/errors'
import { CLOUD_HEADERS } from '@/lib/cloud-services/http'
import { cloudRoutes } from '@/lib/cloud-services/routes'
import { CLOUD_SCOPES } from '@/lib/cloud-services/types'
import { isCloudEdition } from '@/lib/edition'
import { hasPatAuthorizationHeader } from '@/lib/http-security'
import { defineRoute, routeError, routeJson } from '@/lib/primitives/define-route'
import { attachErrorContract, toMikkaErrorContract, type MikkaErrorContract } from '@/lib/primitives/error-contract'

const CLOUD_RESPONSE_HEADERS = {
  ...CLOUD_HEADERS,
  'X-Content-Type-Options': 'nosniff',
} as const

const KNOWN_CLOUD_ERRORS = new Set<string>([...CLOUD_ERROR_CODES, 'authRequired'])

const cloudConnectionViewSchema = z.object({
  registered: z.boolean(),
  serverId: z.string().nullable(),
  serviceUrl: z.string(),
  administrator: z.boolean(),
  pushContent: z.enum(['full', 'reminder']),
  team: z.object({
    connected: z.boolean(),
    scopes: z.array(z.enum(CLOUD_SCOPES)),
  }),
  personal: z.object({
    connected: z.boolean(),
    revoked: z.boolean(),
    scopes: z.array(z.enum(CLOUD_SCOPES)),
  }),
})

function withRequestId(contract: MikkaErrorContract, requestId: string): MikkaErrorContract {
  return { ...contract, requestId } as MikkaErrorContract
}

function cloudErrorResponse(
  code: CloudErrorCode | 'authRequired',
  status: number,
  requestId: string,
): Response {
  return routeJson(
    attachErrorContract({ error: code }, withRequestId(toMikkaErrorContract(code, { status }), requestId)),
    status,
    CLOUD_RESPONSE_HEADERS,
  )
}

async function normalizeStatusResponse(response: Response, requestId: string): Promise<Response> {
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    return routeError(toMikkaErrorContract('INTERNAL_ERROR'), {
      requestId,
      headers: CLOUD_RESPONSE_HEADERS,
    })
  }

  if (response.status >= 400) {
    const rawCode = typeof payload === 'object' && payload !== null && 'error' in payload
      ? (payload as { error?: unknown }).error
      : undefined
    if (typeof rawCode === 'string' && KNOWN_CLOUD_ERRORS.has(rawCode)) {
      return cloudErrorResponse(rawCode as CloudErrorCode | 'authRequired', response.status, requestId)
    }
    return routeError(toMikkaErrorContract({ status: response.status }, { status: response.status }), {
      requestId,
      headers: CLOUD_RESPONSE_HEADERS,
    })
  }

  const parsed = cloudConnectionViewSchema.safeParse(payload)
  if (!parsed.success) {
    return routeError(toMikkaErrorContract('INTERNAL_ERROR'), {
      requestId,
      headers: CLOUD_RESPONSE_HEADERS,
    })
  }
  return routeJson(parsed.data, response.status, CLOUD_RESPONSE_HEADERS)
}

// Self-hosted-only edition gate (403 on Cloud) and fresh browser session (readServerSession) run inside cloudRoutes.
export const GET = defineRoute<'public', 'none'>(
  {
    route: '/api/cloud/status',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  async ({ request, requestId }) => {
    let cloudEdition: boolean
    try {
      cloudEdition = isCloudEdition()
    } catch {
      return routeError(toMikkaErrorContract('INTERNAL_ERROR'), {
        requestId,
        headers: CLOUD_RESPONSE_HEADERS,
      })
    }
    if (cloudEdition || hasPatAuthorizationHeader(request) || request.headers.get('sec-fetch-site') === 'cross-site') {
      return cloudErrorResponse('cloud_access_denied', 403, requestId)
    }

    const unexpectedKey = new URL(request.url).searchParams.keys().next().value
    if (unexpectedKey !== undefined) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
        requestId,
        param: unexpectedKey,
        headers: CLOUD_RESPONSE_HEADERS,
      })
    }

    try {
      const response = await cloudRoutes.status(request)
      return await normalizeStatusResponse(response, requestId)
    } catch (error) {
      console.error('Cloud status read failed', {
        name: error instanceof Error ? error.name : 'UnknownError',
        requestId,
      })
      return routeError(toMikkaErrorContract('INTERNAL_ERROR'), {
        requestId,
        headers: CLOUD_RESPONSE_HEADERS,
      })
    }
  },
)

