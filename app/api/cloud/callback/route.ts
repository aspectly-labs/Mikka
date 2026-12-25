import { z } from 'zod'
import { selfHostedAddress } from '@/lib/cloud-services/config'
import { CLOUD_ERROR_CODES, type CloudErrorCode } from '@/lib/cloud-services/errors'
import { CLOUD_HEADERS } from '@/lib/cloud-services/http'
import { cloudRoutes } from '@/lib/cloud-services/routes'
import { isCloudEdition } from '@/lib/edition'
import { isLoopbackHost } from '@/lib/env/hosts'
import { isProductionEnv } from '@/lib/env/public'
import { freshSessionRoute } from '@/lib/fresh-session'
import { hasPatAuthorizationHeader } from '@/lib/http-security'
import { defineRoute, routeError, routeJson } from '@/lib/primitives/define-route'
import { attachErrorContract, toMikkaErrorContract, type MikkaErrorContract } from '@/lib/primitives/error-contract'
import { readServerSession } from '@/lib/server-admin'

const CLOUD_RESPONSE_HEADERS = {
  ...CLOUD_HEADERS,
  'X-Content-Type-Options': 'nosniff',
} as const

const ALLOWED_CALLBACK_QUERY_KEYS = new Set(['state', 'code', 'error', 'error_description'])
const KNOWN_CLOUD_ERRORS = new Set<string>([...CLOUD_ERROR_CODES, 'authRequired'])

const callbackStateSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const callbackCodeSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(value => ![...value].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127))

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

function isSafeRedirectLocation(location: string): boolean {
  if (/[\r\n\0]/.test(location)) return false
  const parsed = URL.parse(location)
  if (!parsed) return false
  let expected: ReturnType<typeof selfHostedAddress>
  try {
    expected = selfHostedAddress()
  } catch {
    // boundary-fallback: misconfigured BETTER_AUTH_URL or MIKKA_BASE_PATH fails closed as unsafe redirect
    return false
  }
  if (parsed.username || parsed.password || parsed.hash) return false
  const allowedProtocol =
    parsed.protocol === 'https:'
    || (!isProductionEnv() && parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))
  if (!allowedProtocol || parsed.origin !== expected.origin) return false
  const basePrefix = expected.basePath.replace(/\/$/, '')
  return parsed.pathname === `${basePrefix}/settings` || parsed.pathname.startsWith(`${basePrefix}/`)
}

async function normalizeCallbackResponse(response: Response, requestId: string): Promise<Response> {
  // Preserve OAuth 302/303 redirect and any Set-Cookie headers while verifying redirect origin safety.
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get('location')
    if (!location || !isSafeRedirectLocation(location)) {
      return routeError(toMikkaErrorContract('INTERNAL_ERROR'), {
        requestId,
        headers: CLOUD_RESPONSE_HEADERS,
      })
    }
    const headers = new Headers(response.headers)
    headers.set('Cache-Control', CLOUD_RESPONSE_HEADERS['Cache-Control'])
    headers.set('Referrer-Policy', CLOUD_RESPONSE_HEADERS['Referrer-Policy'])
    headers.set('X-Content-Type-Options', CLOUD_RESPONSE_HEADERS['X-Content-Type-Options'])
    return new Response(null, { status: response.status, headers })
  }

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

  return routeError(toMikkaErrorContract('INTERNAL_ERROR'), {
    requestId,
    headers: CLOUD_RESPONSE_HEADERS,
  })
}

// Self-hosted-only edition gate (403 on Cloud) and fresh browser session (readServerSession) run fail-closed.
// Top-level OAuth redirects arrive cross-site; CSRF protection is enforced by the single-use session-bound state token.
const GETBody = defineRoute<'public', 'none'>(
  {
    route: '/api/cloud/callback',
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
    if (cloudEdition || hasPatAuthorizationHeader(request)) {
      return cloudErrorResponse('cloud_access_denied', 403, requestId)
    }

    let session: Awaited<ReturnType<typeof readServerSession>>
    try {
      session = await readServerSession(request.headers)
    } catch (error) {
      console.error('Cloud callback session lookup failed', {
        name: error instanceof Error ? error.name : 'UnknownError',
        requestId,
      })
      return routeError(toMikkaErrorContract('INTERNAL_ERROR'), {
        requestId,
        headers: CLOUD_RESPONSE_HEADERS,
      })
    }
    if (!session?.user?.id || !session.session?.id) {
      return cloudErrorResponse('authRequired', 401, requestId)
    }

    const searchParams = new URL(request.url).searchParams
    for (const key of searchParams.keys()) {
      if (!ALLOWED_CALLBACK_QUERY_KEYS.has(key)) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
          requestId,
          param: key,
          headers: CLOUD_RESPONSE_HEADERS,
        })
      }
    }

    const errorValues = searchParams.getAll('error')
    if (errorValues.length > 1) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
        requestId,
        param: 'error',
        headers: CLOUD_RESPONSE_HEADERS,
      })
    }

    const errorDescriptionValues = searchParams.getAll('error_description')
    if (errorDescriptionValues.length > 1 || (errorDescriptionValues.length === 1 && errorDescriptionValues[0].length > 512)) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
        requestId,
        param: 'error_description',
        headers: CLOUD_RESPONSE_HEADERS,
      })
    }

    if (errorValues.length === 1) {
      if (
        errorValues[0].length === 0
        || errorValues[0].length > 128
        || [...errorValues[0]].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)
      ) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
          requestId,
          param: 'error',
          headers: CLOUD_RESPONSE_HEADERS,
        })
      }
      if (searchParams.getAll('state').length > 1) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
          requestId,
          param: 'state',
          headers: CLOUD_RESPONSE_HEADERS,
        })
      }
    } else {
      const stateValues = searchParams.getAll('state')
      if (stateValues.length !== 1 || !callbackStateSchema.safeParse(stateValues[0]).success) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
          requestId,
          param: 'state',
          headers: CLOUD_RESPONSE_HEADERS,
        })
      }
      const codeValues = searchParams.getAll('code')
      if (codeValues.length !== 1 || !callbackCodeSchema.safeParse(codeValues[0]).success) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
          requestId,
          param: 'code',
          headers: CLOUD_RESPONSE_HEADERS,
        })
      }
    }

    try {
      const response = await cloudRoutes.callback(request)
      return await normalizeCallbackResponse(response, requestId)
    } catch (error) {
      console.error('Cloud callback failed', {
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

export const GET = freshSessionRoute(GETBody)

