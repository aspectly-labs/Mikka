import { z } from 'zod'
import { cloudServiceUrl, selfHostedAddress } from '@/lib/cloud-services/config'
import { CLOUD_ERROR_CODES, CloudServiceError, cloudErrorStatus, type CloudErrorCode } from '@/lib/cloud-services/errors'
import { CLOUD_HEADERS } from '@/lib/cloud-services/http'
import { cloudRoutes } from '@/lib/cloud-services/routes'
import { AVAILABLE_CLOUD_SCOPES, CLOUD_SCOPES } from '@/lib/cloud-services/types'
import { isCloudEdition } from '@/lib/edition'
import { isLoopbackHost } from '@/lib/env/hosts'
import { isProductionEnv } from '@/lib/env/public'
import { hasPatAuthorizationHeader } from '@/lib/http-security'
import { routeError, routeJson } from '@/lib/primitives/define-route'
import { attachErrorContract, toMikkaErrorContract, type MikkaErrorContract } from '@/lib/primitives/error-contract'
import { readServerSession } from '@/lib/server-admin'

const CLOUD_RESPONSE_HEADERS = {
  ...CLOUD_HEADERS,
  'X-Content-Type-Options': 'nosniff',
} as const

const cloudFailure = z.object({ error: z.enum([...CLOUD_ERROR_CODES, 'authRequired']) })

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

const cloudDisconnectBodySchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('personal') }).strict(),
  z.object({ action: z.literal('key') }).strict(),
  z.object({ action: z.literal('server') }).strict(),
])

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

const ALLOWED_CALLBACK_QUERY_KEYS = new Set(['state', 'code', 'error', 'error_description'])
const callbackStateSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const callbackCodeSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(value => ![...value].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127))


type Operation = keyof typeof cloudRoutes
type Context = { request: Request; requestId: string }

function invalid(requestId: string, param: string) {
  return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param, headers: CLOUD_RESPONSE_HEADERS })
}

function internal(requestId: string) {
  return routeError(toMikkaErrorContract('INTERNAL_ERROR'), { requestId, headers: CLOUD_RESPONSE_HEADERS })
}

function cloudError(code: CloudErrorCode | 'authRequired', status: number, requestId: string) {
  const contract = { ...toMikkaErrorContract(code, { status }), requestId } as MikkaErrorContract
  return routeJson(attachErrorContract({ error: code }, contract), status, CLOUD_RESPONSE_HEADERS)
}

// Top-level OAuth redirects arrive cross-site. The single-use state binds the exact fresh session.
function callbackError(query: URLSearchParams) {
  for (const key of query.keys()) {
    if (!ALLOWED_CALLBACK_QUERY_KEYS.has(key)) return key
  }
  const errors = query.getAll('error')
  if (errors.length > 1) return 'error'
  const descriptions = query.getAll('error_description')
  if (descriptions.length > 1 || descriptions[0]?.length > 512) return 'error_description'
  const states = query.getAll('state')
  if (errors.length) {
    if (!errors[0].length || errors[0].length > 128 || [...errors[0]].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) return 'error'
    return states.length > 1 ? 'state' : undefined
  }
  if (states.length !== 1 || !callbackStateSchema.safeParse(states[0]).success) return 'state'
  const codes = query.getAll('code')
  if (codes.length !== 1 || !callbackCodeSchema.safeParse(codes[0]).success) return 'code'
}

function safeRedirect(raw: string, operation: Operation) {
  if (/[\r\n\0]/.test(raw)) return false
  const url = URL.parse(raw)
  if (!url || url.username || url.password || url.hash) return false
  if (url.protocol !== 'https:' && (isProductionEnv() || url.protocol !== 'http:' || !isLoopbackHost(url.hostname))) return false
  if (operation === 'callback') {
    const address = selfHostedAddress()
    return url.origin === address.origin && url.pathname.startsWith(`${address.basePath}/`)
  }
  const expected = new URL(cloudServiceUrl())
  return url.origin === expected.origin && url.pathname === `${expected.pathname.replace(/\/$/, '')}/oauth/authorize`
}

const bindSchema = z.object({ url: z.string().max(4096).refine(value => safeRedirect(value, 'connect')) })

async function normalize(response: Response, operation: Operation, requestId: string, binding: boolean) {
  const { status } = response
  // Preserve OAuth redirect cookies while pinning the destination and privacy headers.
  if ((operation === 'callback' || operation === 'connect') && status >= 300 && status < 400) {
    const location = response.headers.get('location')
    if (!location || !safeRedirect(location, operation)) return internal(requestId)
    const headers = new Headers(response.headers)
    for (const [key, value] of Object.entries(CLOUD_RESPONSE_HEADERS)) headers.set(key, value)
    return new Response(null, { status, headers })
  }
  const payload: unknown = await response.json()
  if (status >= 400) {
    const failure = cloudFailure.safeParse(payload)
    if (failure.success) return cloudError(failure.data.error, status, requestId)
    return routeError(toMikkaErrorContract({ status }, { status }), { requestId, headers: CLOUD_RESPONSE_HEADERS })
  }
  if (operation === 'callback') return internal(requestId)
  const parsed = (binding ? bindSchema : cloudConnectionViewSchema).safeParse(payload)
  return parsed.success ? routeJson(parsed.data, status, CLOUD_RESPONSE_HEADERS) : internal(requestId)
}

async function write(operation: 'connect' | 'disconnect', { request, requestId }: Context) {
  let origin: string
  try {
    origin = selfHostedAddress().origin
  } catch (error) {
    if (error instanceof CloudServiceError) return cloudError(error.code, cloudErrorStatus(error.code), requestId)
    throw error
  }
  const site = request.headers.get('sec-fetch-site')
  const mime = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  if (request.headers.get('origin') !== origin || (site !== null && site !== 'same-origin' && site !== 'none') || mime !== 'application/json') {
    return cloudError('cloud_access_denied', 403, requestId)
  }
  const key = new URL(request.url).searchParams.keys().next().value
  if (key !== undefined) return invalid(requestId, key)
  let body: unknown
  try {
    const bytes = await request.arrayBuffer()
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return invalid(requestId, 'body')
  }
  const schema = operation === 'connect' ? cloudConnectBodySchema : cloudDisconnectBodySchema
  const parsed = schema.safeParse(body)
  if (!parsed.success) {
    const path = parsed.error.issues[0]?.path.map(String).join('.') ?? ''
    return invalid(requestId, /^[A-Za-z0-9_.-]{1,128}$/.test(path) ? path : 'body')
  }
  const headers = new Headers(request.headers)
  headers.delete('content-length')
  headers.set('content-type', 'application/json')
  const response = await cloudRoutes[operation](new Request(request.url, {
    method: request.method,
    headers,
    body: JSON.stringify(parsed.data),
    signal: request.signal,
  }))
  return normalize(response, operation, requestId, parsed.data.action === 'bind')
}

export async function handleCloudRequest(operation: Operation, context: Context) {
  const { request, requestId } = context
  try {
    if (isCloudEdition() || hasPatAuthorizationHeader(request)
      || (operation === 'status' && request.headers.get('sec-fetch-site') === 'cross-site')) {
      return cloudError('cloud_access_denied', 403, requestId)
    }
    if (operation !== 'status') {
      const session = await readServerSession(request.headers)
      if (!session?.user?.id || !session.session?.id) return cloudError('authRequired', 401, requestId)
    }
    if (operation === 'connect' || operation === 'disconnect') return await write(operation, context)
    const query = new URL(request.url).searchParams
    const key = operation === 'callback' ? callbackError(query) : query.keys().next().value
    if (key !== undefined) return invalid(requestId, key)
    const response = await cloudRoutes[operation](request)
    return await normalize(response, operation, requestId, false)
  } catch (error) {
    console.error(`Cloud ${operation} failed`, {
      name: error instanceof Error ? error.name : 'UnknownError',
      requestId,
    })
    return internal(requestId)
  }
}
