import { z } from 'zod'
import { cloudServiceUrl, selfHostedAddress } from '@/lib/cloud-services/config'
import { CLOUD_ERROR_CODES, CloudServiceError, cloudErrorStatus, type CloudErrorCode } from '@/lib/cloud-services/errors'
import { CLOUD_HEADERS } from '@/lib/cloud-services/http'
import { cloudRoutes } from '@/lib/cloud-services/routes'
import { AVAILABLE_CLOUD_SCOPES, CLOUD_SCOPES } from '@/lib/cloud-services/types'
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

const SAFE_PARAM_RE = /^[A-Za-z0-9_.-]{1,128}$/
const KNOWN_CLOUD_ERRORS = new Set<string>([...CLOUD_ERROR_CODES, 'authRequired'])

const cloudConnectBodySchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('bind'),
    scopes: z
      .array(z.enum(AVAILABLE_CLOUD_SCOPES))
      .min(1)
      .max(AVAILABLE_CLOUD_SCOPES.length)
      .refine(scopes => new Set(scopes).size === scopes.length),
  }).strict(),
  z.object({
    action: z.literal('register'),
    name: z.string().max(100).refine(value => value.trim().length > 0),
  }).strict(),
  z.object({
    action: z.literal('key'),
    key: z.string().regex(/^mkc_[A-Za-z0-9_-]{43}$/),
  }).strict(),
  z.object({
    action: z.literal('push-content'),
    value: z.enum(['full', 'reminder']),
  }).strict(),
])

type CloudConnectBody = z.infer<typeof cloudConnectBodySchema>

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

function isSafeAuthorizeUrl(raw: string): boolean {
  if (/[\r\n\0]/.test(raw)) return false
  const parsed = URL.parse(raw)
  if (!parsed) return false
  let expected: URL | null
  try {
    expected = URL.parse(cloudServiceUrl())
  } catch {
    // boundary-fallback: misconfigured MIKKA_CLOUD_URL fails closed as unsafe authorize redirect URL
    return false
  }
  if (!expected) return false
  if (parsed.username || parsed.password || parsed.hash) return false
  const allowedProtocol =
    parsed.protocol === 'https:'
    || (!isProductionEnv() && parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))
  if (!allowedProtocol) return false
  const expectedPath = `${expected.pathname.replace(/\/$/, '')}/oauth/authorize`
  return parsed.origin === expected.origin && parsed.pathname === expectedPath
}

const cloudBindResponseSchema = z.object({
  url: z.string().max(4096).refine(isSafeAuthorizeUrl),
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

function firstSafeIssueParam(error: z.ZodError, fallback = 'body'): string {
  const path = error.issues[0]?.path?.map(String).join('.') ?? ''
  return path && SAFE_PARAM_RE.test(path) ? path : fallback
}

function isAllowedFetchSite(site: string | null): boolean {
  return site === null || site === 'same-origin' || site === 'none'
}

function isJsonContentType(contentType: string | null): boolean {
  return contentType?.split(';')[0]?.trim().toLowerCase() === 'application/json'
}

function replayValidatedJsonRequest(request: Request, body: CloudConnectBody): Request {
  const headers = new Headers(request.headers)
  headers.delete('content-length')
  headers.set('content-type', 'application/json')
  return new Request(request.url, {
    method: request.method,
    headers,
    body: JSON.stringify(body),
    signal: request.signal,
  })
}

async function normalizeConnectResponse(
  response: Response,
  action: CloudConnectBody['action'],
  requestId: string,
): Promise<Response> {
  // Preserve redirect responses and any Set-Cookie headers if an OAuth flow redirects directly.
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get('location')
    if (!location || !isSafeAuthorizeUrl(location)) {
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

  const parsed = action === 'bind'
    ? cloudBindResponseSchema.safeParse(payload)
    : cloudConnectionViewSchema.safeParse(payload)
  if (!parsed.success) {
    return routeError(toMikkaErrorContract('INTERNAL_ERROR'), {
      requestId,
      headers: CLOUD_RESPONSE_HEADERS,
    })
  }
  return routeJson(parsed.data, response.status, CLOUD_RESPONSE_HEADERS)
}

// Self-hosted edition gate, fresh browser session (readServerSession), and selfHostedAddress origin check run fail-closed.
// Intentionally omits `idempotency: 'optional'`: `action: 'bind'` mints fresh single-use OAuth state and `action: 'key'` exchanges credentials live.
const POSTBody = defineRoute<'public', 'none'>(
  {
    route: '/api/cloud/connect',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
    maxBodyBytes: 4096,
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
      console.error('Cloud connect session lookup failed', {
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

    let expectedOrigin: string
    try {
      expectedOrigin = selfHostedAddress().origin
    } catch (error) {
      if (error instanceof CloudServiceError) {
        return cloudErrorResponse(error.code, cloudErrorStatus(error.code), requestId)
      }
      return routeError(toMikkaErrorContract('INTERNAL_ERROR'), {
        requestId,
        headers: CLOUD_RESPONSE_HEADERS,
      })
    }

    if (
      request.headers.get('origin') !== expectedOrigin
      || !isAllowedFetchSite(request.headers.get('sec-fetch-site'))
      || !isJsonContentType(request.headers.get('content-type'))
    ) {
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

    let jsonPayload: unknown
    try {
      const bytes = new Uint8Array(await request.arrayBuffer())
      if (bytes.byteLength === 0) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
          requestId,
          param: 'body',
          headers: CLOUD_RESPONSE_HEADERS,
        })
      }
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      jsonPayload = JSON.parse(decoded)
    } catch {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
        requestId,
        param: 'body',
        headers: CLOUD_RESPONSE_HEADERS,
      })
    }

    const parsed = cloudConnectBodySchema.safeParse(jsonPayload)
    if (!parsed.success) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
        requestId,
        param: firstSafeIssueParam(parsed.error),
        headers: CLOUD_RESPONSE_HEADERS,
      })
    }

    try {
      const response = await cloudRoutes.connect(replayValidatedJsonRequest(request, parsed.data))
      return await normalizeConnectResponse(response, parsed.data.action, requestId)
    } catch (error) {
      console.error('Cloud connect failed', {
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

// Credentials, permissions, money and deletion: the session is read from the database, not the cookie cache.
export const POST = freshSessionRoute(POSTBody)

