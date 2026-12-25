import {
  HOSTED_API_FLOOR,
  HOSTED_API_VERSION,
} from '@mikka/protocol/version'
import type { ZodType } from 'zod'
import type { ApiSession } from '@/lib/api-auth'
import { ACTION_ERROR_CODES } from '@/lib/action-result'
import { enterprisePrincipal } from '@/lib/enterprise/principal'
import * as freshSessionModule from '@/lib/fresh-session'
import type { MikkaErrorContract } from './error-contract'
import * as requestLog from '@/lib/request-log'
import { tokenWorkspace } from '@/lib/tokens/principal'
import type { WorkspaceError } from '@/lib/workspace-error'
import { executeGuardedRoute } from './define-route-execute'
import { buildSessionQuery, createDefaultDependencies } from './define-route-guard'
import {
  buildRouteErrorResponse,
  REQUEST_ID_PATTERN,
  validateRouteSpec,
} from './define-route-http'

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

export const REQUEST_ID_HEADER = 'X-Request-Id' as const
export const API_VERSION_HEADER = 'X-Mikka-Api-Version' as const
export const API_FLOOR_HEADER = 'X-Mikka-Api-Floor' as const
export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key' as const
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
type RouteIdempotencyPolicy = 'required' | 'optional'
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
  route?: string
  origin: RouteOriginPolicy
  write?: boolean
  freshSession?: boolean
  disableRefresh?: boolean
  bodySchema?: ZodType<TBody>
  maxBodyBytes?: number
  idempotency?: Idempotency
  deprecated?: RouteDeprecationPolicy
  workspaceId?: (input: { request: Request; params: P }) => string | null | undefined
  onOriginFailure?: () => Response
  onAuthFailure?: (reason: RouteAuthFailureReason) => Response
  onAuthError?: (error: unknown) => Response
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
  requestId: string
  idempotencyKey: Idempotency extends 'required' ? string : string | undefined
  body: TBody
  session: Auth extends SessionAuthMode ? ApiSession : null
  user: Auth extends SessionAuthMode ? ApiSession['user'] : null
  tokenWorkspaceId: string | undefined
  requestedWorkspaceId: string | null
  workspace: Auth extends SessionAuthMode
    ? Workspace extends 'member' | 'admin'
      ? ResolvedWorkspaceContext
      : null
    : null
  assertWorkspaceAllowed: (workspaceId: string) => void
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

const AUTH_MODE_SET = new Set<string>(ROUTE_AUTH_MODES)
const ORIGIN_POLICY_SET = new Set<string>(ROUTE_ORIGIN_POLICIES)
const WORKSPACE_POLICY_SET = new Set<string>(ROUTE_WORKSPACE_POLICIES)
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

const STRIPE_HEADER_NAMES = {
  requestIdHeader: REQUEST_ID_HEADER,
  apiVersionHeader: API_VERSION_HEADER,
  apiFloorHeader: API_FLOOR_HEADER,
  idempotencyKeyHeader: IDEMPOTENCY_KEY_HEADER,
}

// Keep HOSTED_API_VERSION / HOSTED_API_FLOOR referenced in define-route.ts for Stripe API contract visibility.
const ROUTE_ERROR_DEFAULTS = {
  defaultHeaders: {
    ...NO_STORE_PRIVATE_HEADERS,
    [API_VERSION_HEADER]: String(HOSTED_API_VERSION),
    [API_FLOOR_HEADER]: String(HOSTED_API_FLOOR),
  },
  requestIdHeader: REQUEST_ID_HEADER,
  apiVersionHeader: API_VERSION_HEADER,
  apiFloorHeader: API_FLOOR_HEADER,
}

export function routeJson(
  body: unknown,
  status = 200,
  headers: HeadersInit = NO_STORE_PRIVATE_HEADERS,
): Response {
  return Response.json(body, { status, headers })
}

/** Canonical Stripe-style single-CTA error envelope backed by `MikkaErrorContract`. */
export function routeError(
  contract: MikkaErrorContract,
  options: RouteErrorOptions = {},
): Response {
  return buildRouteErrorResponse(contract, options, ROUTE_ERROR_DEFAULTS)
}

function resolveRequestId(request?: Request): string {
  const incoming = request?.headers?.get(REQUEST_ID_HEADER)?.trim()
  if (incoming && REQUEST_ID_PATTERN.test(incoming)) {
    return incoming
  }
  return `req_${globalThis.crypto.randomUUID()}`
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

const defaultDependencies: RouteGuardDependencies = createDefaultDependencies(resolveApiAuthSession)

const EXECUTE_HELPERS = {
  resolveRequestId,
  extractTokenWorkspaceId,
  isPatSession,
  routeJson,
  routeError,
  workspaceErrorResponse,
  noStorePublicHeaders: NO_STORE_PUBLIC_HEADERS,
  defaultMaxBodyBytes: DEFAULT_MAX_BODY_BYTES,
  idempotencyKeyHeader: IDEMPOTENCY_KEY_HEADER,
  stripeHeaderNames: STRIPE_HEADER_NAMES,
  validationErrorContract: VALIDATION_ERROR_CONTRACT,
  payloadTooLargeContract: PAYLOAD_TOO_LARGE_CONTRACT,
}

/**
 * Creates a `defineRoute` factory bound to custom dependencies (for deterministic unit tests).
 * Production routes should import `defineRoute` directly.
 */
export function createRouteGuard(deps: Partial<RouteGuardDependencies> = {}) {
  const resolved = {
    getSession: deps.getSession ?? defaultDependencies.getSession,
    mobileUser: deps.mobileUser ?? defaultDependencies.mobileUser,
    cronUnauthorized: deps.cronUnauthorized ?? defaultDependencies.cronUnauthorized,
    loadWorkspaceContext: deps.loadWorkspaceContext ?? defaultDependencies.loadWorkspaceContext,
    noteLogUser: deps.noteLogUser ?? defaultDependencies.noteLogUser,
  }

  function defineRoute<P extends RouteHandlerParams = Record<string, string>>(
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
    validateRouteSpec(spec, {
      authModes: AUTH_MODE_SET,
      originPolicies: ORIGIN_POLICY_SET,
      workspacePolicies: WORKSPACE_POLICY_SET,
    })
    const sessionQuery = buildSessionQuery(spec)
    const execute: PublicRouteHandler<P> = (maybeRequest, context) =>
      executeGuardedRoute({
        request: maybeRequest as Request,
        context,
        spec,
        handler,
        deps,
        resolved,
        defaultDesktopSameOrigin: defaultDependencies.desktopSameOrigin,
        sessionQuery,
        helpers: EXECUTE_HELPERS,
      })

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

/** Declarative API route guard factory. */
export const defineRoute = createRouteGuard()
