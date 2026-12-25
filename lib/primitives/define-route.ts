import {
  HOSTED_API_FLOOR,
  HOSTED_API_VERSION,
  HOSTED_API_VERSION_HEADER,
} from '@mikka/protocol/version'
import type { ZodType } from 'zod'
import type { ApiSession } from '@/lib/api-auth'
import { ACTION_ERROR_CODES } from '@/lib/action-result'
import * as cronAuth from '@/lib/cron-auth'
import * as desktopAuth from '@/lib/desktop-auth'
import { enterprisePrincipal, type EnterprisePrincipal } from '@/lib/enterprise/principal'
import * as freshSessionModule from '@/lib/fresh-session'
import { isMikkaErrorContract, type MikkaErrorContract } from './error-contract'
import * as requestLog from '@/lib/request-log'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { WorkspaceError } from '@/lib/workspace-error'
import { selectedWorkspaceId, workspaceSelection } from '@/lib/workspace-selection'

export const ROUTE_AUTH_MODES = [
  'public',
  'session',
  'mobile-or-session',
  'human-session-only',
  'cron-secret',
  'webhook-signature',
] as const

export const ROUTE_ORIGIN_POLICIES = [
  'any',
  'same-origin-or-desktop',
  'native-mobile-allowed',
] as const

export const ROUTE_WORKSPACE_POLICIES = [
  'none',
  'member',
  'admin',
  'pat-scoped',
] as const

const ROUTE_IDEMPOTENCY_POLICIES = [
  'required',
  'optional',
] as const

export const REQUEST_ID_HEADER = 'X-Request-Id' as const
export const API_VERSION_HEADER = 'X-Mikka-Api-Version' as const
export const API_FLOOR_HEADER = 'X-Mikka-Api-Floor' as const
export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key' as const
const DEPRECATION_HEADER = 'Deprecation' as const
const MIKKA_DEPRECATED_HEADER = 'X-Mikka-Deprecated' as const
const SUNSET_HEADER = 'Sunset' as const
export const LEGACY_PROJECT_API_DEPRECATION = Object.freeze({
  id: 'legacy-project-api',
  sunset: '2027-03-01',
})
export const DEFAULT_MAX_BODY_BYTES = 262_144

export type SessionAuthMode = 'session' | 'mobile-or-session' | 'human-session-only'
export type NonSessionAuthMode = 'public' | 'cron-secret' | 'webhook-signature'
export type RouteAuthMode = (typeof ROUTE_AUTH_MODES)[number]
export type RouteOriginPolicy = (typeof ROUTE_ORIGIN_POLICIES)[number]
export type RouteWorkspacePolicy = (typeof ROUTE_WORKSPACE_POLICIES)[number]
type RouteIdempotencyPolicy = (typeof ROUTE_IDEMPOTENCY_POLICIES)[number]
type RouteDeprecationPolicy = Readonly<{ id: string; sunset: string }>

type RouteErrorOptions = {
  requestId?: string
  param?: string
  headers?: HeadersInit
}

export type RouteHandlerParams = Record<string, string | string[] | undefined>
export type RouteAuthFailureReason = 'unauthenticated' | 'patNotAllowed' | 'humanSessionRequired'
export type RouteHandlerContext<P extends RouteHandlerParams = RouteHandlerParams> = {
  params: Promise<P>
}
export type RouteHandler<P extends RouteHandlerParams = Record<string, string>> = (
  request: Request,
  context?: RouteHandlerContext<P>,
) => Promise<Response>
export type PublicRouteHandler<P extends RouteHandlerParams = Record<string, string>> = (
  request?: Request,
  context?: RouteHandlerContext<P>,
) => Promise<Response>

export type WebhookVerifyResult<TWebhook = unknown> =
  | { ok: true; payload?: TWebhook }
  | { ok: false; status?: number; error?: string }
  | Response

export type WebhookVerifier<TWebhook = unknown> = (
  request: Request,
) => WebhookVerifyResult<TWebhook> | Promise<WebhookVerifyResult<TWebhook>>

export type ResolvedWorkspaceContext = {
  id: string
  name: string
  kind: 'personal' | 'team'
  role: 'admin' | 'member'
  choices: Array<{ id: string; name: string; kind: 'personal' | 'team' }>
  currentUserId: string
  currentUser: { name: string; email: string; image: string | null }
}

type LoadedWorkspaceContext = {
  workspace: { id: string; name: string; kind: 'personal' | 'team' }
  choices: Array<{ id: string; name: string; kind: 'personal' | 'team' }>
  currentUserId: string
  role: 'admin' | 'member'
  currentUser: { name: string; email: string; image: string | null }
}

type RouteSpecBase<
  P extends RouteHandlerParams,
  TBody = undefined,
  Idempotency extends RouteIdempotencyPolicy | undefined = RouteIdempotencyPolicy | undefined,
> = {
  /** Route template for structured logging (`withRequestLog`), e.g. `/api/mobile/preferences`. */
  route?: string
  /** Explicit origin / CSRF boundary. */
  origin: RouteOriginPolicy
  /** Enforces `writeAllowed` when true (in addition to stricter `origin` policies). */
  write?: boolean
  /** Forces database-fresh session reads (`disableCookieCache: true` inside `withFreshSession`). */
  freshSession?: boolean
  /** Prevents Better Auth from renewing/extending the session cookie on read (`disableRefresh: true`). */
  disableRefresh?: boolean
  /** Optional declarative Zod body schema validated after auth and size enforcement. */
  bodySchema?: ZodType<TBody>
  /** Maximum raw request body bytes (defaults to `DEFAULT_MAX_BODY_BYTES` / 256 KiB when `bodySchema` or `maxBodyBytes` is set). */
  maxBodyBytes?: number
  /** First-class Stripe-style `Idempotency-Key` header validation and response echo policy. */
  idempotency?: Idempotency
  /** Optional Stripe-style deprecation policy; attaches `Deprecation`, `X-Mikka-Deprecated`, and `Sunset` headers. */
  deprecated?: RouteDeprecationPolicy
  /** Optional extractor for routes whose target workspace ID comes from URL params or query string. */
  workspaceId?: (input: { request: Request; params: P }) => string | null | undefined
  /**
   * Optional legacy refusal formatter for origin/CSRF failures (must return a 401 or 403 Response;
   * any non-401/403 return value is ignored fail-closed so origin checks can never be bypassed).
   */
  onOriginFailure?: () => Response
  /**
   * Optional legacy refusal formatter for auth failures (must return a 401 or 403 Response;
   * any non-401/403 return value is ignored fail-closed so auth can never be bypassed).
   */
  onAuthFailure?: (reason: RouteAuthFailureReason) => Response
  /**
   * Optional fail-closed formatter when the session lookup itself throws (must return a 5xx Response;
   * any non-5xx return value rethrows the underlying error so auth errors can never fail open).
   */
  onAuthError?: (error: unknown) => Response
  /**
   * Optional fail-closed formatter when workspace resolution, PAT fencing, or the handler throws
   * `WorkspaceError` (must return a 403, 404, or 409 Response; e.g. anti-enumeration 404 routes).
   * Any other status is ignored fail-closed and falls back to canonical `workspaceErrorResponse`.
   */
  onWorkspaceError?: (error: WorkspaceError) => Response
}

export type RouteSpec<
  Auth extends RouteAuthMode = RouteAuthMode,
  Workspace extends RouteWorkspacePolicy = RouteWorkspacePolicy,
  P extends RouteHandlerParams = Record<string, string>,
  TWebhook = unknown,
  TBody = undefined,
  Idempotency extends RouteIdempotencyPolicy | undefined = RouteIdempotencyPolicy | undefined,
> = RouteSpecBase<P, TBody, Idempotency> & {
  auth: Auth
  workspace: Auth extends SessionAuthMode ? Workspace : 'none'
} & (Auth extends 'webhook-signature'
  ? { verifyWebhook: WebhookVerifier<TWebhook> }
  : { verifyWebhook?: never })

export type RouteContext<
  Auth extends RouteAuthMode,
  Workspace extends RouteWorkspacePolicy,
  P extends RouteHandlerParams = Record<string, string>,
  TWebhook = unknown,
  TBody = undefined,
  Idempotency extends RouteIdempotencyPolicy | undefined = undefined,
> = {
  request: Request
  params: P
  /** Sanitized client correlation ID or generated `req_<uuid>` echoed on `X-Request-Id`. */
  requestId: string
  /** Validated `Idempotency-Key` header when `spec.idempotency` is declared; echoed on response. */
  idempotencyKey: Idempotency extends 'required' ? string : string | undefined
  /** Parsed, Zod-validated request body when `spec.bodySchema` is declared; undefined otherwise. */
  body: TBody
  session: Auth extends SessionAuthMode ? ApiSession : null
  user: Auth extends SessionAuthMode ? ApiSession['user'] : null
  /** Pinned workspace ID when authenticated by a Personal Access Token; undefined otherwise. */
  tokenWorkspaceId: string | undefined
  /** Validated target workspace ID from `spec.workspaceId`, `x-mikka-workspace-id`, or loaded context. */
  requestedWorkspaceId: string | null
  /** Resolved authorized workspace when `workspace` is `'member'` or `'admin'`; null otherwise. */
  workspace: Auth extends SessionAuthMode
    ? Workspace extends 'member' | 'admin'
      ? ResolvedWorkspaceContext
      : null
    : null
  /** Enforces PAT workspace fencing; throws `WorkspaceError('workspaceAccessDenied')` on mismatch. */
  assertWorkspaceAllowed: (workspaceId: string) => void
  /** Verified payload returned by `verifyWebhook` for `auth: 'webhook-signature'`. */
  webhook: Auth extends 'webhook-signature' ? TWebhook | undefined : undefined
}

export type RouteGuardDependencies = {
  getSession: (options: {
    headers: Headers
    query?: { disableCookieCache?: boolean; disableRefresh?: boolean }
  }) => Promise<ApiSession | null>
  mobileUser: (request: Request) => Promise<ApiSession['user'] | null>
  writeAllowed: (request: Request) => boolean
  desktopSameOrigin: (request: Request) => boolean
  cronUnauthorized: (request: Request) => Promise<Response | null>
  loadWorkspaceContext: (
    requestedId?: string,
    authenticatedUser?: ApiSession['user'],
  ) => Promise<LoadedWorkspaceContext>
  noteLogUser: (userId: string | null | undefined) => void
  mobileAppOrigin: string
}

export const NO_STORE_PRIVATE_HEADERS = { 'Cache-Control': 'private, no-store' } as const
export const NO_STORE_PUBLIC_HEADERS = { 'Cache-Control': 'no-store' } as const

const PAT_BEARER_PATTERN = /^Bearer\s+mkp_/i
const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const IDEMPOTENCY_KEY_PATTERN = /^[\x20-\x7e]{1,255}$/
const SAFE_PARAM_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/
const SESSION_AUTH_SET = new Set<string>(['session', 'mobile-or-session', 'human-session-only'])
const AUTH_MODE_SET = new Set<string>(ROUTE_AUTH_MODES)
const ORIGIN_POLICY_SET = new Set<string>(ROUTE_ORIGIN_POLICIES)
const WORKSPACE_POLICY_SET = new Set<string>(ROUTE_WORKSPACE_POLICIES)
const IDEMPOTENCY_POLICY_SET = new Set<string>(ROUTE_IDEMPOTENCY_POLICIES)
const ACTION_ERROR_CODE_SET = new Set<string>(ACTION_ERROR_CODES)
const FORBIDDEN_WORKSPACE_CODES = new Set<string>([
  'workspaceAccessDenied',
  'workspaceMembershipSuspended',
  'taskWorkspaceTransferDenied',
  'scheduleWorkspaceAccessDenied',
  'teamIssueAccessDenied',
])

const VALIDATION_ERROR_CONTRACT: MikkaErrorContract = {
  code: 'VALIDATION_ERROR',
  category: 'validation',
  httpStatus: 400,
  retryable: false,
  primaryAction: { kind: 'none' },
}

const PAYLOAD_TOO_LARGE_CONTRACT: MikkaErrorContract = {
  code: 'MESSAGE_TOO_LONG',
  category: 'validation',
  httpStatus: 413,
  retryable: false,
  primaryAction: { kind: 'none' },
}

const INTERNAL_ERROR_CONTRACT: MikkaErrorContract = {
  code: 'INTERNAL_ERROR',
  category: 'internal',
  httpStatus: 500,
  retryable: false,
  primaryAction: { kind: 'none' },
}

const REPLAY_BODY_PROPS = new Set<PropertyKey>([
  'body',
  'bodyUsed',
  'arrayBuffer',
  'blob',
  'bytes',
  'formData',
  'json',
  'text',
  'clone',
])

export function routeJson(
  body: unknown,
  status = 200,
  headers: HeadersInit = NO_STORE_PRIVATE_HEADERS,
): Response {
  return Response.json(body, { status, headers })
}

/**
 * Canonical Stripe-style single-CTA error envelope backed by `MikkaErrorContract`.
 * Validates both `contract` and `requestId` fail-closed and attaches
 * `NO_STORE_PRIVATE_HEADERS`, `X-Request-Id`, and API version/floor headers.
 */
export function routeError(
  contract: MikkaErrorContract,
  options: RouteErrorOptions = {},
): Response {
  const safeContract = isMikkaErrorContract(contract) ? contract : INTERNAL_ERROR_CONTRACT
  const headers = new Headers(NO_STORE_PRIVATE_HEADERS)
  if (options.headers) {
    new Headers(options.headers).forEach((value, key) => {
      headers.set(key, value)
    })
  }
  const rawReqId = typeof options.requestId === 'string' ? options.requestId.trim() : ''
  const safeRequestId = rawReqId
    ? (REQUEST_ID_PATTERN.test(rawReqId) ? rawReqId : `req_${globalThis.crypto.randomUUID()}`)
    : undefined
  if (safeRequestId && !headers.has(REQUEST_ID_HEADER)) {
    headers.set(REQUEST_ID_HEADER, safeRequestId)
  }
  if (!headers.has(HOSTED_API_VERSION_HEADER)) {
    headers.set(API_VERSION_HEADER, String(HOSTED_API_VERSION))
  }
  if (!headers.has(API_FLOOR_HEADER)) {
    headers.set(API_FLOOR_HEADER, String(HOSTED_API_FLOOR))
  }
  const rawParam = typeof options.param === 'string' ? options.param.trim() : ''
  const param = rawParam && SAFE_PARAM_PATTERN.test(rawParam) ? rawParam : undefined
  return Response.json(
    {
      error: {
        ...safeContract,
        ...(safeRequestId ? { requestId: safeRequestId } : {}),
        ...(param ? { param } : {}),
      },
    },
    { status: safeContract.httpStatus, headers },
  )
}

function resolveRequestId(request?: Request): string {
  const incoming = request?.headers?.get(REQUEST_ID_HEADER)?.trim()
  if (incoming && REQUEST_ID_PATTERN.test(incoming)) {
    return incoming
  }
  return `req_${globalThis.crypto.randomUUID()}`
}

function parseIdempotencyKeyHeader(
  raw: string | null,
): { ok: true; value: string | undefined } | { ok: false } {
  if (raw === null) return { ok: true, value: undefined }
  if (raw.length < 1 || raw.length > 255 || raw.trim().length === 0 || !IDEMPOTENCY_KEY_PATTERN.test(raw)) {
    return { ok: false }
  }
  return { ok: true, value: raw }
}

function hasHeaderControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function parseIsoCalendarSunsetDate(sunset: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(sunset)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  const date = new Date(Date.UTC(year, month - 1, day, 0, 0, 0))
  if (
    date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month - 1
    || date.getUTCDate() !== day
  ) {
    return null
  }
  return date
}

function attachStripeResponseHeaders(
  response: Response,
  meta: { requestId: string; idempotencyKey?: string; deprecated?: RouteDeprecationPolicy },
): Response {
  const apply = (headers: Headers) => {
    if (!headers.has(REQUEST_ID_HEADER)) {
      headers.set(REQUEST_ID_HEADER, meta.requestId)
    }
    if (!headers.has(HOSTED_API_VERSION_HEADER)) {
      headers.set(API_VERSION_HEADER, String(HOSTED_API_VERSION))
    }
    if (!headers.has(API_FLOOR_HEADER)) {
      headers.set(API_FLOOR_HEADER, String(HOSTED_API_FLOOR))
    }
    if (meta.idempotencyKey && !headers.has(IDEMPOTENCY_KEY_HEADER)) {
      headers.set(IDEMPOTENCY_KEY_HEADER, meta.idempotencyKey)
    }
    if (meta.deprecated) {
      const sunsetDate = parseIsoCalendarSunsetDate(meta.deprecated.sunset)
      if (!headers.has(DEPRECATION_HEADER)) headers.set(DEPRECATION_HEADER, 'true')
      if (!headers.has(MIKKA_DEPRECATED_HEADER)) headers.set(MIKKA_DEPRECATED_HEADER, meta.deprecated.id)
      if (!headers.has(SUNSET_HEADER)) {
        headers.set(SUNSET_HEADER, sunsetDate ? sunsetDate.toUTCString() : meta.deprecated.sunset)
      }
    }
  }
  try {
    apply(response.headers)
    return response
  } catch {
    const headers = new Headers(response.headers)
    apply(headers)
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }
}

async function readBoundedBodyBytes(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array<ArrayBuffer> | null } | { ok: false; reason: 'too_large' | 'read_error' }> {
  const contentLength = request.headers.get('content-length')
  if (contentLength !== null) {
    const parsedLength = Number(contentLength)
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      return { ok: false, reason: 'too_large' }
    }
  }
  if (!request.body) return { ok: true, bytes: null }
  if (request.bodyUsed || request.body.locked) {
    return { ok: false, reason: 'read_error' }
  }
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    reader = request.body.getReader()
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      total += chunk.value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return { ok: false, reason: 'too_large' }
      }
      chunks.push(chunk.value)
    }
    const merged = new Uint8Array(new ArrayBuffer(total))
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { ok: true, bytes: merged }
  } catch {
    return { ok: false, reason: 'read_error' }
  } finally {
    try {
      reader?.releaseLock()
    } catch {
      // Ignore already-released reader locks.
    }
  }
}

/**
 * Replays verified raw bytes for routes that set `maxBodyBytes` without `bodySchema`,
 * preserving subclass properties (e.g. `AppRequest.parsedUrl`, `AppRequest.cookies`).
 */
function wrapReplayedRequest(request: Request, bytes: Uint8Array<ArrayBuffer>): Request {
  const replay = new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body: bytes,
  })
  if (Object.getPrototypeOf(request) === Request.prototype && Object.keys(request).length === 0) {
    return replay
  }
  return new Proxy(request, {
    get(target, prop) {
      if (REPLAY_BODY_PROPS.has(prop)) {
        const value = Reflect.get(replay, prop, replay)
        return typeof value === 'function' ? value.bind(replay) : value
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

/** Pure mobile-compatible write origin check matching `lib/mobile-api.ts#writeAllowed`. */
export function checkMobileWriteOrigin(
  request: Request,
  options: { appOrigin?: string; mobileAppOrigin?: string } = {},
): boolean {
  const mobilePrefix = options.mobileAppOrigin ?? 'mikka://'
  const origin = request.headers.get('origin') ?? request.headers.get('expo-origin')
  return !origin
    || origin === new URL(request.url).origin
    || (Boolean(options.appOrigin) && origin === options.appOrigin)
    || origin.startsWith(mobilePrefix)
}

export function extractTokenWorkspaceId(session: ApiSession | null | undefined): string | undefined {
  if (!session) return undefined
  const principal = session.user[enterprisePrincipal]
  return session.tokenWorkspaceId
    ?? session.user[tokenWorkspace]
    ?? (principal?.kind === 'pat' ? principal.workspaceId : undefined)
}

export function isPatSession(session: ApiSession | null | undefined): boolean {
  if (!session) return false
  return Boolean(
    session.tokenId
    || session.tokenWorkspaceId
    || session.user[tokenWorkspace]
    || session.user[enterprisePrincipal]?.kind === 'pat',
  )
}

/** Converts a `WorkspaceError` into a canonical 403/409 JSON response without echoing untrusted error text. */
export function workspaceErrorResponse(error: WorkspaceError): Response {
  const knownCode = ACTION_ERROR_CODE_SET.has(error.code) ? error.code : null
  if (FORBIDDEN_WORKSPACE_CODES.has(error.code)) {
    return routeJson({ error: knownCode ?? 'workspaceAccessDenied' }, 403)
  }
  if (error.code === 'billingAutoRechargeUnavailable') {
    return routeJson(
      {
        error: 'billingAutoRechargeUnavailable',
        state: 'provider_unsupported',
        provider: 'stripe_managed_payments',
      },
      409,
    )
  }
  return routeJson({ error: knownCode ?? 'generic' }, 409)
}

function sessionFromUser(user: ApiSession['user']): ApiSession {
  const principal: EnterprisePrincipal | undefined = user[enterprisePrincipal]
  const patWorkspaceId = user[tokenWorkspace]
    ?? (principal?.kind === 'pat' ? principal.workspaceId : undefined)
  const patTokenId = principal?.kind === 'pat' ? principal.tokenId : undefined
  const sessionId = principal?.kind === 'session'
    ? principal.sessionId
    : patTokenId
      ? `pat:${patTokenId}`
      : 'mobile-session'
  return {
    user,
    session: { id: sessionId },
    ...(patWorkspaceId ? { tokenWorkspaceId: patWorkspaceId } : {}),
    ...(patTokenId ? { tokenId: patTokenId } : {}),
  }
}

export async function resolveApiAuthSession(
  apiAuth: {
    auth?: { api?: { getSession?: RouteGuardDependencies['getSession'] } }
    getApiSession?: RouteGuardDependencies['getSession']
  },
  options: Parameters<RouteGuardDependencies['getSession']>[0],
): Promise<ApiSession | null> {
  if (typeof apiAuth.auth?.api?.getSession === 'function') {
    return apiAuth.auth.api.getSession(options)
  }
  if (typeof apiAuth.getApiSession === 'function') {
    return apiAuth.getApiSession(options)
  }
  throw new Error('api-auth session getter unavailable')
}

const defaultDependencies: RouteGuardDependencies = {
  getSession: async options => {
    const apiAuth = await import('@/lib/api-auth')
    return resolveApiAuthSession(apiAuth, options)
  },
  mobileUser: async request => {
    const mobileApi = await import('@/lib/mobile-api')
    return mobileApi.mobileUser(request)
  },
  writeAllowed: request => {
    // Synchronous fallback is never hit before `checkOrigin` lazily primes mobileApi when needed;
    // replaced below via async origin helper so module mocks of `@/lib/mobile-api` are honored.
    return desktopAuth.desktopSameOriginRequest(request)
  },
  desktopSameOrigin: request => desktopAuth.desktopSameOriginRequest(request),
  cronUnauthorized: request => cronAuth.cronUnauthorized(request),
  loadWorkspaceContext: async (requestedId, authenticatedUser) => {
    const workspaceAccess = await import('@/lib/workspace-access')
    return workspaceAccess.loadWorkspaceContext(requestedId, authenticatedUser)
  },
  noteLogUser: userId => {
    if (typeof requestLog.noteLogUser === 'function') requestLog.noteLogUser(userId)
  },
  mobileAppOrigin: 'mikka://',
}

function originFailureResponse(
  spec: { onOriginFailure?: () => Response },
): Response {
  if (spec.onOriginFailure) {
    const custom = spec.onOriginFailure()
    if (custom instanceof Response && (custom.status === 401 || custom.status === 403)) {
      return custom
    }
  }
  return routeJson({ error: 'originNotAllowed' }, 403)
}

function authFailureResponse(
  spec: { onAuthFailure?: (reason: RouteAuthFailureReason) => Response },
  reason: RouteAuthFailureReason,
): Response {
  if (spec.onAuthFailure) {
    const custom = spec.onAuthFailure(reason)
    if (custom instanceof Response && (custom.status === 401 || custom.status === 403)) {
      return custom
    }
  }
  return reason === 'unauthenticated'
    ? routeJson({ error: 'authRequired' }, 401)
    : routeJson({ error: reason }, 403)
}

function routeWorkspaceErrorResponse(
  spec: { onWorkspaceError?: (error: WorkspaceError) => Response },
  error: WorkspaceError,
): Response {
  if (spec.onWorkspaceError) {
    const custom = spec.onWorkspaceError(error)
    if (
      custom instanceof Response
      && (custom.status === 403 || custom.status === 404 || custom.status === 409)
    ) {
      return custom
    }
  }
  return workspaceErrorResponse(error)
}

function authErrorResponse(
  spec: { onAuthError?: (error: unknown) => Response },
  error: unknown,
): Response {
  if (spec.onAuthError) {
    const custom = spec.onAuthError(error)
    if (custom instanceof Response && custom.status >= 500 && custom.status <= 599) {
      return custom
    }
  }
  throw error
}

function buildSessionQuery(
  spec: { freshSession?: boolean; disableRefresh?: boolean },
): { disableCookieCache?: boolean; disableRefresh?: boolean } | undefined {
  if (!spec.freshSession && !spec.disableRefresh) return undefined
  return {
    ...(spec.freshSession ? { disableCookieCache: true } : {}),
    ...(spec.disableRefresh ? { disableRefresh: true } : {}),
  }
}

async function isNativeMobileOriginAllowed(
  request: Request,
  deps: Partial<RouteGuardDependencies>,
): Promise<boolean> {
  let allowed: boolean
  let mobilePrefix = deps.mobileAppOrigin ?? 'mikka://'
  if (deps.writeAllowed) {
    allowed = deps.writeAllowed(request)
  } else {
    const mobileApi = await import('@/lib/mobile-api')
    allowed = mobileApi.writeAllowed(request)
    const authConfig = await import('@/lib/auth-config')
    mobilePrefix = authConfig.MOBILE_APP_ORIGIN
  }
  if (!allowed) return false

  const origin = request.headers.get('origin')
  const expoOrigin = request.headers.get('expo-origin')
  // Reject cross-site browser requests even when Origin is omitted, unless the caller carries the native mobile scheme.
  const secFetchSite = request.headers.get('sec-fetch-site')
  if (
    secFetchSite === 'cross-site'
    && !(origin?.startsWith(mobilePrefix) || expoOrigin?.startsWith(mobilePrefix))
  ) {
    return false
  }
  // When both Origin and Expo-Origin are sent, verify Expo-Origin is not a foreign origin either.
  if (origin && expoOrigin) {
    const synthetic = new Request(request.url, {
      method: request.method,
      headers: { 'expo-origin': expoOrigin },
    })
    if (deps.writeAllowed) {
      if (!deps.writeAllowed(synthetic)) return false
    } else {
      const mobileApi = await import('@/lib/mobile-api')
      if (!mobileApi.writeAllowed(synthetic)) return false
    }
  }
  return true
}

function isSameOriginOrDesktopAllowed(
  request: Request,
  deps: Partial<RouteGuardDependencies>,
): boolean {
  const check = deps.desktopSameOrigin ?? defaultDependencies.desktopSameOrigin
  if (!check(request)) return false
  const expoOrigin = request.headers.get('expo-origin')
  if (expoOrigin !== null && expoOrigin !== new URL(request.url).origin) return false
  return true
}

function validateSpec(spec: {
  auth: string
  origin: string
  workspace: string
  verifyWebhook?: unknown
  idempotency?: unknown
  maxBodyBytes?: unknown
  bodySchema?: unknown
  deprecated?: unknown
}): void {
  if (!AUTH_MODE_SET.has(spec.auth)) {
    throw new TypeError(`defineRoute: invalid auth mode "${String(spec.auth)}"`)
  }
  if (!ORIGIN_POLICY_SET.has(spec.origin)) {
    throw new TypeError(`defineRoute: invalid origin policy "${String(spec.origin)}"`)
  }
  if (!WORKSPACE_POLICY_SET.has(spec.workspace)) {
    throw new TypeError(`defineRoute: invalid workspace policy "${String(spec.workspace)}"`)
  }
  if (!SESSION_AUTH_SET.has(spec.auth) && spec.workspace !== 'none') {
    throw new TypeError(
      `defineRoute: auth "${spec.auth}" requires workspace "none" (got "${spec.workspace}")`,
    )
  }
  if (spec.auth === 'webhook-signature' && typeof spec.verifyWebhook !== 'function') {
    throw new TypeError('defineRoute: auth "webhook-signature" requires a verifyWebhook function')
  }
  if (spec.idempotency !== undefined && (typeof spec.idempotency !== 'string' || !IDEMPOTENCY_POLICY_SET.has(spec.idempotency))) {
    throw new TypeError(`defineRoute: invalid idempotency policy "${String(spec.idempotency)}"`)
  }
  if (spec.maxBodyBytes !== undefined && (typeof spec.maxBodyBytes !== 'number' || !Number.isSafeInteger(spec.maxBodyBytes) || spec.maxBodyBytes <= 0)) {
    throw new TypeError(`defineRoute: maxBodyBytes must be a positive safe integer (got "${String(spec.maxBodyBytes)}")`)
  }
  if (
    spec.bodySchema !== undefined
    && (typeof spec.bodySchema !== 'object' || spec.bodySchema === null || typeof (spec.bodySchema as { safeParse?: unknown }).safeParse !== 'function')
  ) {
    throw new TypeError('defineRoute: bodySchema must be a Zod schema exposing safeParse()')
  }
  if (spec.deprecated !== undefined) {
    const dep = spec.deprecated as { id?: unknown; sunset?: unknown } | null
    if (
      typeof dep !== 'object'
      || dep === null
      || typeof dep.id !== 'string'
      || dep.id.trim().length === 0
      || hasHeaderControlChars(dep.id)
      || typeof dep.sunset !== 'string'
      || parseIsoCalendarSunsetDate(dep.sunset) === null
    ) {
      throw new TypeError('defineRoute: deprecated must specify a valid non-empty id and YYYY-MM-DD calendar sunset date')
    }
  }
}

/**
 * Creates a `defineRoute` factory bound to custom dependencies (for deterministic unit tests).
 * Production routes should import `defineRoute` directly.
 */
export function createRouteGuard(deps: Partial<RouteGuardDependencies> = {}) {
  const getSession = deps.getSession ?? defaultDependencies.getSession
  const mobileUser = deps.mobileUser ?? defaultDependencies.mobileUser
  const checkCronUnauthorized = deps.cronUnauthorized ?? defaultDependencies.cronUnauthorized
  const loadWorkspace = deps.loadWorkspaceContext ?? defaultDependencies.loadWorkspaceContext
  const logUser = deps.noteLogUser ?? defaultDependencies.noteLogUser

  function defineRoute<
    P extends RouteHandlerParams = Record<string, string>,
  >(
    spec: RouteSpec<'public', 'none', P> & {
      origin: 'any'
      write?: false
      route?: undefined
      bodySchema?: undefined
      maxBodyBytes?: undefined
      idempotency?: undefined
    },
    handler: (ctx: RouteContext<'public', 'none', P>) => Promise<Response> | Response,
  ): PublicRouteHandler<P>
  function defineRoute<
    Auth extends RouteAuthMode,
    Workspace extends RouteWorkspacePolicy,
    P extends RouteHandlerParams = Record<string, string>,
    TWebhook = unknown,
    TBody = undefined,
    Idempotency extends RouteIdempotencyPolicy | undefined = undefined,
  >(
    spec: RouteSpec<Auth, Workspace, P, TWebhook, TBody, Idempotency>,
    handler: (ctx: RouteContext<Auth, Workspace, P, TWebhook, TBody, Idempotency>) => Promise<Response> | Response,
  ): RouteHandler<P>
  function defineRoute<
    Auth extends RouteAuthMode,
    Workspace extends RouteWorkspacePolicy,
    P extends RouteHandlerParams = Record<string, string>,
    TWebhook = unknown,
    TBody = undefined,
    Idempotency extends RouteIdempotencyPolicy | undefined = undefined,
  >(
    spec: RouteSpec<Auth, Workspace, P, TWebhook, TBody, Idempotency>,
    handler: (ctx: RouteContext<Auth, Workspace, P, TWebhook, TBody, Idempotency>) => Promise<Response> | Response,
  ): PublicRouteHandler<P> {
    validateSpec(spec)
    const sessionQuery = buildSessionQuery(spec)

    const execute: PublicRouteHandler<P> = async (maybeRequest, context) => {
      const request = maybeRequest as Request
      const requestId = (typeof requestLog.currentRequestId === 'function' ? requestLog.currentRequestId() : undefined)
        ?? resolveRequestId(maybeRequest)
      let idempotencyKey: string | undefined

      const run = async (): Promise<Response> => {
        // 1. Origin / CSRF boundary (fail fast before any session or database I/O).
        if (spec.origin === 'same-origin-or-desktop') {
          if (!isSameOriginOrDesktopAllowed(request, deps)) {
            return originFailureResponse(spec)
          }
        } else if (spec.origin === 'native-mobile-allowed' || spec.write === true) {
          if (!(await isNativeMobileOriginAllowed(request, deps))) {
            return originFailureResponse(spec)
          }
        }

        // 2. Authentication boundary.
        let session: ApiSession | null = null
        let webhookPayload: TWebhook | undefined

        if (spec.auth === 'cron-secret') {
          const refused = await checkCronUnauthorized(request)
          if (refused) return refused
        } else if (spec.auth === 'webhook-signature') {
          const verify = spec.verifyWebhook
          if (!verify) return routeJson({ error: 'webhookVerifierRequired' }, 401, NO_STORE_PUBLIC_HEADERS)
          const verified = await verify(request)
          if (verified instanceof Response) return verified
          if (!verified.ok) {
            return routeJson(
              { error: verified.error ?? 'invalidWebhookSignature' },
              verified.status ?? 401,
              NO_STORE_PUBLIC_HEADERS,
            )
          }
          webhookPayload = verified.payload
        } else if (spec.auth === 'human-session-only') {
          // Explicit PAT bearer is refused immediately; ambient browser cookies cannot rescue it.
          if (PAT_BEARER_PATTERN.test(request.headers.get('authorization') ?? '')) {
            return authFailureResponse(spec, 'patNotAllowed')
          }
          const { humanSessionHeaders } = await import('@/lib/desktop-rpc/handler')
          const headers = humanSessionHeaders(request)
          if (!headers) {
            logUser(null)
            return authFailureResponse(spec, 'unauthenticated')
          }
          try {
            session = await getSession({
              headers,
              ...(sessionQuery ? { query: sessionQuery } : {}),
            })
          } catch (error) {
            return authErrorResponse(spec, error)
          }
          logUser(session?.user?.id)
          if (!session?.user) {
            return authFailureResponse(spec, 'unauthenticated')
          }
          if (isPatSession(session)) {
            return authFailureResponse(spec, 'patNotAllowed')
          }
          const principal = session.user[enterprisePrincipal]
          if (principal && principal.kind !== 'session') {
            return authFailureResponse(spec, 'humanSessionRequired')
          }
        } else if (spec.auth === 'mobile-or-session') {
          try {
            if (spec.freshSession || spec.disableRefresh) {
              session = await getSession({
                headers: request.headers,
                ...(sessionQuery ? { query: sessionQuery } : {}),
              })
              logUser(session?.user?.id)
            } else {
              const user = await mobileUser(request)
              logUser(user?.id)
              session = user ? sessionFromUser(user) : null
            }
          } catch (error) {
            return authErrorResponse(spec, error)
          }
          if (!session?.user) {
            return authFailureResponse(spec, 'unauthenticated')
          }
        } else if (spec.auth === 'session') {
          try {
            session = await getSession({
              headers: request.headers,
              ...(sessionQuery ? { query: sessionQuery } : {}),
            })
          } catch (error) {
            return authErrorResponse(spec, error)
          }
          logUser(session?.user?.id)
          if (!session?.user) {
            return authFailureResponse(spec, 'unauthenticated')
          }
        }

        // 3. Params, workspace resolution, PAT fencing, Stripe input guards, and handler execution.
        // Any WorkspaceError thrown during workspace resolution or inside the handler
        // becomes a canonical 403/409 JSON payload rather than an unhandled 500.
        try {
          const params = (context?.params ? await context.params : {}) as P
          const tokenWorkspaceId = extractTokenWorkspaceId(session)
          const normalizedTokenWorkspaceId = tokenWorkspaceId?.toLowerCase()
          const assertWorkspaceAllowed = (workspaceId: string): void => {
            if (normalizedTokenWorkspaceId && normalizedTokenWorkspaceId !== workspaceId.toLowerCase()) {
              throw new WorkspaceError('workspaceAccessDenied')
            }
          }

          let requestedWorkspaceId: string | null = null
          let workspace: ResolvedWorkspaceContext | null = null

          if (spec.workspace !== 'none') {
            const selection = workspaceSelection(request.headers)
            if (selection.present && !selection.workspaceId) {
              throw new WorkspaceError('workspaceAccessDenied')
            }
            const rawExplicit = spec.workspaceId ? spec.workspaceId({ request, params }) : undefined
            let explicitWorkspaceId: string | null = null
            if (rawExplicit !== undefined && rawExplicit !== null && rawExplicit !== '') {
              explicitWorkspaceId = selectedWorkspaceId(rawExplicit)
              if (!explicitWorkspaceId) {
                throw new WorkspaceError('workspaceAccessDenied')
              }
            }

            // Enforce PAT workspace fencing before hitting workspace lookups or handler business logic.
            if (normalizedTokenWorkspaceId) {
              if (explicitWorkspaceId && explicitWorkspaceId !== normalizedTokenWorkspaceId) {
                throw new WorkspaceError('workspaceAccessDenied')
              }
              if (selection.workspaceId && selection.workspaceId !== normalizedTokenWorkspaceId) {
                throw new WorkspaceError('workspaceAccessDenied')
              }
            }

            requestedWorkspaceId = explicitWorkspaceId ?? selection.workspaceId ?? null

            if (spec.workspace === 'member' || spec.workspace === 'admin') {
              if (!session?.user) {
                return routeJson({ error: 'authRequired' }, 401)
              }
              const loaded = await loadWorkspace(requestedWorkspaceId ?? undefined, session.user)
              if (normalizedTokenWorkspaceId && loaded.workspace.id.toLowerCase() !== normalizedTokenWorkspaceId) {
                throw new WorkspaceError('workspaceAccessDenied')
              }
              if (
                selection.present
                && selection.workspaceId
                && !loaded.choices.some(choice => choice.id.toLowerCase() === selection.workspaceId)
              ) {
                throw new WorkspaceError('workspaceAccessDenied')
              }
              if (spec.workspace === 'admin' && loaded.role !== 'admin') {
                throw new WorkspaceError('workspaceAccessDenied')
              }
              workspace = {
                id: loaded.workspace.id,
                name: loaded.workspace.name,
                kind: loaded.workspace.kind,
                role: loaded.role,
                choices: loaded.choices,
                currentUserId: loaded.currentUserId,
                currentUser: loaded.currentUser,
              }
              requestedWorkspaceId = requestedWorkspaceId ?? loaded.workspace.id
            }
          }

          // 4. First-class Idempotency-Key validation (when declared on route spec).
          if (spec.idempotency) {
            const parsedKey = parseIdempotencyKeyHeader(request.headers.get(IDEMPOTENCY_KEY_HEADER))
            if (!parsedKey.ok) {
              return routeError(VALIDATION_ERROR_CONTRACT, { requestId, param: IDEMPOTENCY_KEY_HEADER })
            }
            if (spec.idempotency === 'required' && parsedKey.value === undefined) {
              return routeError(VALIDATION_ERROR_CONTRACT, { requestId, param: IDEMPOTENCY_KEY_HEADER })
            }
            idempotencyKey = parsedKey.value
          }

          // 5. Declarative raw byte limit and optional Zod body schema validation.
          let forwardedRequest = request
          let parsedBody: TBody = undefined as TBody
          if (spec.bodySchema !== undefined || spec.maxBodyBytes !== undefined) {
            const maxBytes = spec.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
            const rawRead = await readBoundedBodyBytes(request, maxBytes)
            if (!rawRead.ok) {
              return rawRead.reason === 'too_large'
                ? routeError(PAYLOAD_TOO_LARGE_CONTRACT, { requestId, param: 'body' })
                : routeError(VALIDATION_ERROR_CONTRACT, { requestId, param: 'body' })
            }
            if (spec.bodySchema !== undefined) {
              if (!rawRead.bytes || rawRead.bytes.byteLength === 0) {
                return routeError(VALIDATION_ERROR_CONTRACT, { requestId, param: 'body' })
              }
              let jsonPayload: unknown
              try {
                const decoded = new TextDecoder('utf-8', { fatal: true }).decode(rawRead.bytes)
                jsonPayload = JSON.parse(decoded)
              } catch {
                return routeError(VALIDATION_ERROR_CONTRACT, { requestId, param: 'body' })
              }
              const parsed = spec.bodySchema.safeParse(jsonPayload)
              if (!parsed.success) {
                const issuePath = parsed.error.issues[0]?.path?.map(String).join('.') ?? ''
                const param = issuePath && SAFE_PARAM_PATTERN.test(issuePath) ? issuePath : 'body'
                return routeError(VALIDATION_ERROR_CONTRACT, { requestId, param })
              }
              parsedBody = parsed.data
            } else if (rawRead.bytes !== null) {
              forwardedRequest = wrapReplayedRequest(request, rawRead.bytes)
            }
          }

          const routeCtx = {
            request: forwardedRequest,
            params,
            requestId,
            idempotencyKey,
            body: parsedBody,
            session,
            user: session?.user ?? null,
            tokenWorkspaceId,
            requestedWorkspaceId,
            workspace,
            assertWorkspaceAllowed,
            webhook: webhookPayload,
          } as RouteContext<Auth, Workspace, P, TWebhook, TBody, Idempotency>

          return await handler(routeCtx)
        } catch (error) {
          if (error instanceof WorkspaceError) {
            return routeWorkspaceErrorResponse(spec, error)
          }
          throw error
        }
      }

      const response = await run()
      return attachStripeResponseHeaders(response, { requestId, idempotencyKey, deprecated: spec.deprecated })
    }

    const withFreshness: PublicRouteHandler<P> = spec.freshSession
      ? (request, context) => (
          typeof freshSessionModule.withFreshSession === 'function'
            ? freshSessionModule.withFreshSession(() => execute(request, context))
            : execute(request, context)
        )
      : execute

    return (
      spec.route && typeof requestLog.withRequestLog === 'function'
        ? requestLog.withRequestLog(spec.route, withFreshness as RouteHandler<P>, undefined, { resolveRequestId })
        : withFreshness
    ) as PublicRouteHandler<P>
  }

  return defineRoute
}

/**
 * Declarative API route guard factory.
 *
 * Every guarded route must explicitly declare `auth`, `origin`, and `workspace`.
 * Handles origin checks (including `mikka://` native mobile clients), session/PAT/cron/webhook
 * authentication, PAT workspace fencing, workspace membership/admin resolution, canonical
 * `WorkspaceError` -> 403/409 JSON conversion, and Stripe backend contracts (`X-Request-Id`,
 * `X-Mikka-Api-Version`/`X-Mikka-Api-Floor`, `Idempotency-Key`, `bodySchema` + `maxBodyBytes`,
 * and `routeError` single-CTA envelopes).
 */
export const defineRoute = createRouteGuard()
