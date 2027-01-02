import type { ZodType } from 'zod'
import type { ApiSession } from '@/lib/api-auth'
import * as cronAuth from '@/lib/cron-auth'
import * as desktopAuth from '@/lib/desktop-auth'
import { enterprisePrincipal } from '@/lib/enterprise/principal'
import { extractTokenWorkspaceId, hasPatAuthorizationHeader, isPatSession, nativeWriteAllowed, sameWorkspaceSession } from '@/lib/http-security'
import * as requestLog from '@/lib/request-log'
import { WorkspaceError } from '@/lib/workspace-error'
import { selectedWorkspaceId, workspaceSelection } from '@/lib/workspace-selection'
import { NO_STORE_PUBLIC_HEADERS, routeJson, type RouteDeprecationPolicy } from './headers'

export const ROUTE_AUTH_MODES = ['public', 'session', 'human-session-only', 'cron-secret', 'webhook-signature'] as const
export const ROUTE_ORIGIN_POLICIES = ['any', 'same-origin-or-desktop', 'native-mobile-allowed'] as const
export const ROUTE_WORKSPACE_POLICIES = ['none', 'member', 'admin', 'pat-scoped'] as const
export const ROUTE_IDEMPOTENCY_POLICIES = ['required', 'optional'] as const

type SessionAuthMode = 'session' | 'human-session-only'
export type RouteAuthMode = (typeof ROUTE_AUTH_MODES)[number]
type RouteOriginPolicy = (typeof ROUTE_ORIGIN_POLICIES)[number]
export type RouteWorkspacePolicy = (typeof ROUTE_WORKSPACE_POLICIES)[number]
export type RouteIdempotencyPolicy = (typeof ROUTE_IDEMPOTENCY_POLICIES)[number]

export type RouteHandlerParams = Record<string, string | string[] | undefined>
type RouteAuthFailureReason = 'unauthenticated' | 'patNotAllowed' | 'humanSessionRequired'
type RouteHandlerContext<P extends RouteHandlerParams = RouteHandlerParams> = {
  params: Promise<P>
}
export type RouteHandler<P extends RouteHandlerParams = Record<string, string>> = (
  request: Request,
  context?: RouteHandlerContext<P>,
) => Promise<Response>

export type WebhookVerifyResult<TWebhook = unknown> =
  | { ok: true; payload?: TWebhook }
  | { ok: false; status?: number; error?: string }
  | Response

type WebhookVerifier<TWebhook = unknown> = (
  request: Request,
) => WebhookVerifyResult<TWebhook> | Promise<WebhookVerifyResult<TWebhook>>

type WorkspaceSummary = { id: string; name: string; kind: 'personal' | 'team' }
type WorkspaceMeta = {
  choices: WorkspaceSummary[]
  currentUserId: string
  role: 'admin' | 'member'
  currentUser: { name: string; email: string; image: string | null }
}
type ResolvedWorkspaceContext = WorkspaceSummary & WorkspaceMeta
type LoadedWorkspaceContext = { workspace: WorkspaceSummary } & WorkspaceMeta
export type SessionQuery = { disableCookieCache?: boolean; disableRefresh?: boolean }

type RouteSpecBase<
  P extends RouteHandlerParams,
  TBody = undefined,
  Idempotency extends RouteIdempotencyPolicy | undefined = RouteIdempotencyPolicy | undefined,
> = {
  /** Route template for structured logging (`withRequestLog`), e.g. `/api/chat/attachments`. */
  route?: string
  /** Explicit origin / CSRF boundary. */
  origin: RouteOriginPolicy
  /** Bypass the cookie cache and verify the same session again after a declared body is consumed. */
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
  onAuthFailure?: (reason: RouteAuthFailureReason, context: { request: Request; requestId: string }) => Response | Promise<Response>
  /**
   * Optional fail-closed formatter when a session or membership lookup throws (must return a 5xx Response;
   * any non-5xx return value rethrows the underlying error so auth errors can never fail open).
   */
  onAuthError?: (error: unknown, lookup: 'session' | 'workspace') => Response
  /**
   * Optional fail-closed formatter when workspace resolution, PAT fencing, or the handler throws
   * `WorkspaceError` (must return a 403, 404, or 409 Response; e.g. anti-enumeration 404 routes).
   * Any other status is ignored fail-closed and falls back to canonical `workspaceErrorResponse`.
   */
  onWorkspaceError?: (error: WorkspaceError) => Response | Promise<Response>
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
  /** Headers actually used to authenticate, without ambient cookies for desktop bearers. */
  sessionHeaders: Auth extends SessionAuthMode ? Headers : undefined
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
  getSession: (options: { headers: Headers; query?: SessionQuery }) => Promise<ApiSession | null>
  cronUnauthorized: (request: Request) => Promise<Response | null>
  loadWorkspaceContext: (
    requestedId?: string,
    authenticatedUser?: ApiSession['user'],
  ) => Promise<LoadedWorkspaceContext>
  noteLogUser: (userId: string | null | undefined) => void
  appOrigin?: string
}

export type AnyRouteSpec<
  P extends RouteHandlerParams = RouteHandlerParams,
  TWebhook = unknown,
  TBody = unknown,
> = RouteSpecBase<P, TBody, RouteIdempotencyPolicy | undefined> & {
  auth: RouteAuthMode
  workspace: RouteWorkspacePolicy
  verifyWebhook?: WebhookVerifier<TWebhook>
}

export const defaultDependencies: RouteGuardDependencies = {
  getSession: async options => (await import('@/lib/api-auth')).getApiSession(options),
  cronUnauthorized: request => cronAuth.cronUnauthorized(request),
  loadWorkspaceContext: async (requestedId, authenticatedUser) =>
    (await import('@/lib/workspace-access')).loadWorkspaceContext(requestedId, authenticatedUser),
  noteLogUser: requestLog.noteLogUser,
}

export async function guardCustomResponse(
  formatted: Response | Promise<Response> | undefined,
  statusAllowed: (status: number) => boolean,
  fallback: () => Response,
): Promise<Response> {
  const custom = await formatted
  return custom instanceof Response && statusAllowed(custom.status) ? custom : fallback()
}

export function checkRouteOrigin(
  request: Request,
  spec: Pick<AnyRouteSpec, 'origin' | 'onOriginFailure'>,
  deps: RouteGuardDependencies,
): Promise<Response> | null {
  let allowed = true
  if (spec.origin === 'same-origin-or-desktop') {
    const expoOrigin = request.headers.get('expo-origin')
    allowed = desktopAuth.desktopSameOriginRequest(request) && (expoOrigin === null || expoOrigin === new URL(request.url).origin)
  } else if (spec.origin === 'native-mobile-allowed') {
    allowed = nativeWriteAllowed(request, deps.appOrigin)
  }
  if (allowed) return null
  return guardCustomResponse(
    spec.onOriginFailure?.(),
    status => status === 401 || status === 403,
    () => routeJson({ error: 'originNotAllowed' }, 403),
  )
}

export async function authenticateRoute<TWebhook>(
  request: Request,
  requestId: string,
  spec: AnyRouteSpec<RouteHandlerParams, TWebhook>,
  sessionQuery: SessionQuery | undefined,
  deps: RouteGuardDependencies,
  expected?: ApiSession,
): Promise<Response | { session: ApiSession | null; sessionHeaders?: Headers; webhook: TWebhook | undefined }> {
  if (spec.auth === 'public') return { session: null, webhook: undefined }
  if (spec.auth === 'cron-secret') {
    return (await deps.cronUnauthorized(request)) ?? { session: null, webhook: undefined }
  }
  if (spec.auth === 'webhook-signature') {
    if (!spec.verifyWebhook) {
      return routeJson({ error: 'webhookVerifierRequired' }, 401, NO_STORE_PUBLIC_HEADERS)
    }
    const verified = await spec.verifyWebhook(request)
    if (verified instanceof Response) return verified
    if (!verified.ok) {
      return routeJson(
        { error: verified.error ?? 'invalidWebhookSignature' },
        verified.status ?? 401,
        NO_STORE_PUBLIC_HEADERS,
      )
    }
    return { session: null, webhook: verified.payload }
  }

  const refuse = (reason: RouteAuthFailureReason) => guardCustomResponse(
    spec.onAuthFailure?.(reason, { request, requestId }),
    status => status === 401 || status === 403,
    () => routeJson({ error: reason === 'unauthenticated' ? 'authRequired' : reason }, reason === 'unauthenticated' ? 401 : 403),
  )
  let headers = request.headers
  if (spec.auth === 'human-session-only') {
    // Explicit PAT bearer is refused immediately; ambient browser cookies cannot rescue it.
    if (hasPatAuthorizationHeader(request)) return refuse('patNotAllowed')
    const { humanSessionHeaders } = await import('@/lib/desktop-rpc/handler')
    const stripped = humanSessionHeaders(request)
    if (!stripped) {
      deps.noteLogUser(null)
      return refuse('unauthenticated')
    }
    headers = stripped
  }

  let session: ApiSession | null
  try {
    session = await deps.getSession({ headers, ...(sessionQuery ? { query: sessionQuery } : {}) })
  } catch (error) {
    return guardCustomResponse(spec.onAuthError?.(error, 'session'), status => status >= 500 && status <= 599, () => { throw error })
  }

  if (!expected) deps.noteLogUser(session?.user?.id)
  if (!session?.user || (expected && !sameWorkspaceSession(session, expected))) return refuse('unauthenticated')
  if (spec.auth === 'human-session-only') {
    if (isPatSession(session)) return refuse('patNotAllowed')
    const principal = session.user[enterprisePrincipal]
    if (principal && principal.kind !== 'session') return refuse('humanSessionRequired')
  }
  return { session, sessionHeaders: headers, webhook: undefined }
}

export function selectRouteWorkspace<P extends RouteHandlerParams>(
  request: Request,
  params: P,
  spec: Pick<AnyRouteSpec<P>, 'workspace' | 'workspaceId'>,
  session: ApiSession | null,
) {
  const tokenWorkspaceId = extractTokenWorkspaceId(session)
  const normalizedTokenWorkspaceId = tokenWorkspaceId?.toLowerCase()
  const assertWorkspaceAllowed = (workspaceId: string): void => {
    if (normalizedTokenWorkspaceId && normalizedTokenWorkspaceId !== workspaceId.toLowerCase()) {
      throw new WorkspaceError('workspaceAccessDenied')
    }
  }
  if (spec.workspace === 'none') {
    return { tokenWorkspaceId, requestedWorkspaceId: null, selection: null, assertWorkspaceAllowed }
  }

  const selection = workspaceSelection(request.headers)
  if (selection.present && !selection.workspaceId) throw new WorkspaceError('workspaceAccessDenied')

  const rawExplicit = spec.workspaceId ? spec.workspaceId({ request, params }) : undefined
  let explicitWorkspaceId: string | null = null
  if (rawExplicit !== undefined && rawExplicit !== null && rawExplicit !== '') {
    explicitWorkspaceId = selectedWorkspaceId(rawExplicit)
    if (!explicitWorkspaceId) throw new WorkspaceError('workspaceAccessDenied')
  }

  // Enforce PAT workspace fencing before hitting workspace lookups or handler business logic.
  if (explicitWorkspaceId) assertWorkspaceAllowed(explicitWorkspaceId)
  if (selection.workspaceId) assertWorkspaceAllowed(selection.workspaceId)

  return { tokenWorkspaceId, requestedWorkspaceId: explicitWorkspaceId ?? selection.workspaceId ?? null, selection, assertWorkspaceAllowed }
}

export async function resolveRouteWorkspace(
  { tokenWorkspaceId, requestedWorkspaceId, selection, assertWorkspaceAllowed }: ReturnType<typeof selectRouteWorkspace>,
  spec: Pick<AnyRouteSpec, 'workspace' | 'onAuthError'>,
  session: ApiSession | null,
  loadWorkspace: RouteGuardDependencies['loadWorkspaceContext'],
) {
  let workspace: ResolvedWorkspaceContext | null = null

  if (spec.workspace === 'member' || spec.workspace === 'admin') {
    if (!session?.user) return routeJson({ error: 'authRequired' }, 401)
    let loaded: LoadedWorkspaceContext
    try {
      loaded = await loadWorkspace(requestedWorkspaceId ?? undefined, session.user)
    } catch (error) {
      if (error instanceof WorkspaceError) throw error
      return guardCustomResponse(spec.onAuthError?.(error, 'workspace'), status => status >= 500 && status <= 599, () => { throw error })
    }
    assertWorkspaceAllowed(loaded.workspace.id)
    if (
      selection?.present
      && selection.workspaceId
      && !loaded.choices.some(choice => choice.id.toLowerCase() === selection.workspaceId)
    ) {
      throw new WorkspaceError('workspaceAccessDenied')
    }
    if (spec.workspace === 'admin' && loaded.role !== 'admin') {
      throw new WorkspaceError('workspaceAccessDenied')
    }
    workspace = {
      ...loaded.workspace,
      role: loaded.role,
      choices: loaded.choices,
      currentUserId: loaded.currentUserId,
      currentUser: loaded.currentUser,
    }
    requestedWorkspaceId = requestedWorkspaceId ?? loaded.workspace.id
  }

  return { tokenWorkspaceId, requestedWorkspaceId, workspace, assertWorkspaceAllowed }
}
