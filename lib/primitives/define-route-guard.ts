import type { ApiSession } from '@/lib/api-auth'
import * as cronAuth from '@/lib/cron-auth'
import * as desktopAuth from '@/lib/desktop-auth'
import { enterprisePrincipal, type EnterprisePrincipal } from '@/lib/enterprise/principal'
import * as requestLog from '@/lib/request-log'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { WorkspaceError } from '@/lib/workspace-error'
import { selectedWorkspaceId, workspaceSelection } from '@/lib/workspace-selection'
import type {
  ResolvedWorkspaceContext,
  RouteAuthFailureReason,
  RouteAuthMode,
  RouteGuardDependencies,
  RouteHandlerParams,
  RouteOriginPolicy,
  RouteWorkspacePolicy,
  WebhookVerifier,
} from './define-route'

const PAT_BEARER_PATTERN = /^Bearer\s+mkp_/i

export function createDefaultDependencies(
  resolveApiAuthSession: (
    apiAuth: {
      auth?: { api?: { getSession?: RouteGuardDependencies['getSession'] } }
      getApiSession?: RouteGuardDependencies['getSession']
    },
    options: Parameters<RouteGuardDependencies['getSession']>[0],
  ) => Promise<ApiSession | null>,
): RouteGuardDependencies {
  return {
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

function originFailureResponse(
  spec: { onOriginFailure?: () => Response },
  routeJson: (body: unknown, status?: number, headers?: HeadersInit) => Response,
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
  routeJson: (body: unknown, status?: number, headers?: HeadersInit) => Response,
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

export function routeWorkspaceErrorResponse(
  spec: { onWorkspaceError?: (error: WorkspaceError) => Response },
  error: WorkspaceError,
  workspaceErrorResponse: (error: WorkspaceError) => Response,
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

export function buildSessionQuery(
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
  defaultDesktopSameOrigin: RouteGuardDependencies['desktopSameOrigin'],
): boolean {
  const check = deps.desktopSameOrigin ?? defaultDesktopSameOrigin
  if (!check(request)) return false
  const expoOrigin = request.headers.get('expo-origin')
  if (expoOrigin !== null && expoOrigin !== new URL(request.url).origin) return false
  return true
}

export async function enforceOriginPolicy(input: {
  request: Request
  spec: { origin: RouteOriginPolicy; write?: boolean; onOriginFailure?: () => Response }
  deps: Partial<RouteGuardDependencies>
  defaultDesktopSameOrigin: RouteGuardDependencies['desktopSameOrigin']
  routeJson: (body: unknown, status?: number, headers?: HeadersInit) => Response
}): Promise<Response | null> {
  if (input.spec.origin === 'same-origin-or-desktop') {
    if (!isSameOriginOrDesktopAllowed(input.request, input.deps, input.defaultDesktopSameOrigin)) {
      return originFailureResponse(input.spec, input.routeJson)
    }
  } else if (input.spec.origin === 'native-mobile-allowed' || input.spec.write === true) {
    if (!(await isNativeMobileOriginAllowed(input.request, input.deps))) {
      return originFailureResponse(input.spec, input.routeJson)
    }
  }
  return null
}

export async function authenticateRouteRequest<TWebhook>(input: {
  request: Request
  spec: {
    auth: RouteAuthMode
    freshSession?: boolean
    disableRefresh?: boolean
    verifyWebhook?: WebhookVerifier<TWebhook>
    onAuthFailure?: (reason: RouteAuthFailureReason) => Response
    onAuthError?: (error: unknown) => Response
  }
  sessionQuery: { disableCookieCache?: boolean; disableRefresh?: boolean } | undefined
  getSession: RouteGuardDependencies['getSession']
  mobileUser: RouteGuardDependencies['mobileUser']
  checkCronUnauthorized: RouteGuardDependencies['cronUnauthorized']
  logUser: RouteGuardDependencies['noteLogUser']
  isPatSession: (session: ApiSession | null | undefined) => boolean
  routeJson: (body: unknown, status?: number, headers?: HeadersInit) => Response
  noStorePublicHeaders: HeadersInit
}): Promise<
  | { ok: true; session: ApiSession | null; webhookPayload: TWebhook | undefined }
  | { ok: false; response: Response }
> {
  const { request, spec, sessionQuery, getSession, mobileUser, checkCronUnauthorized, logUser, routeJson } = input
  if (spec.auth === 'public') {
    return { ok: true, session: null, webhookPayload: undefined }
  }
  if (spec.auth === 'cron-secret') {
    const refused = await checkCronUnauthorized(request)
    return refused ? { ok: false, response: refused } : { ok: true, session: null, webhookPayload: undefined }
  }
  if (spec.auth === 'webhook-signature') {
    const verify = spec.verifyWebhook
    if (!verify) return { ok: false, response: routeJson({ error: 'webhookVerifierRequired' }, 401, input.noStorePublicHeaders) }
    const verified = await verify(request)
    if (verified instanceof Response) return { ok: false, response: verified }
    if (!verified.ok) {
      return {
        ok: false,
        response: routeJson(
          { error: verified.error ?? 'invalidWebhookSignature' },
          verified.status ?? 401,
          input.noStorePublicHeaders,
        ),
      }
    }
    return { ok: true, session: null, webhookPayload: verified.payload }
  }
  if (spec.auth === 'human-session-only') {
    // Explicit PAT bearer is refused immediately; ambient browser cookies cannot rescue it.
    if (PAT_BEARER_PATTERN.test(request.headers.get('authorization') ?? '')) {
      return { ok: false, response: authFailureResponse(spec, 'patNotAllowed', routeJson) }
    }
    const { humanSessionHeaders } = await import('@/lib/desktop-rpc/handler')
    const headers = humanSessionHeaders(request)
    if (!headers) {
      logUser(null)
      return { ok: false, response: authFailureResponse(spec, 'unauthenticated', routeJson) }
    }
    let session: ApiSession | null
    try {
      session = await getSession({ headers, ...(sessionQuery ? { query: sessionQuery } : {}) })
    } catch (error) {
      return { ok: false, response: authErrorResponse(spec, error) }
    }
    logUser(session?.user?.id)
    if (!session?.user) return { ok: false, response: authFailureResponse(spec, 'unauthenticated', routeJson) }
    if (input.isPatSession(session)) return { ok: false, response: authFailureResponse(spec, 'patNotAllowed', routeJson) }
    const principal = session.user[enterprisePrincipal]
    if (principal && principal.kind !== 'session') {
      return { ok: false, response: authFailureResponse(spec, 'humanSessionRequired', routeJson) }
    }
    return { ok: true, session, webhookPayload: undefined }
  }
  let session: ApiSession | null
  try {
    if (spec.auth === 'mobile-or-session' && !(spec.freshSession || spec.disableRefresh)) {
      const user = await mobileUser(request)
      logUser(user?.id)
      session = user ? sessionFromUser(user) : null
    } else {
      session = await getSession({ headers: request.headers, ...(sessionQuery ? { query: sessionQuery } : {}) })
      logUser(session?.user?.id)
    }
  } catch (error) {
    return { ok: false, response: authErrorResponse(spec, error) }
  }
  if (!session?.user) return { ok: false, response: authFailureResponse(spec, 'unauthenticated', routeJson) }
  return { ok: true, session, webhookPayload: undefined }
}

export async function resolveRouteWorkspace<P extends RouteHandlerParams>(input: {
  request: Request
  params: P
  session: ApiSession | null
  normalizedTokenWorkspaceId: string | undefined
  spec: {
    workspace: RouteWorkspacePolicy
    workspaceId?: (input: { request: Request; params: P }) => string | null | undefined
  }
  loadWorkspace: RouteGuardDependencies['loadWorkspaceContext']
  routeJson: (body: unknown, status?: number, headers?: HeadersInit) => Response
}): Promise<
  | { ok: true; requestedWorkspaceId: string | null; workspace: ResolvedWorkspaceContext | null }
  | { ok: false; response: Response }
> {
  if (input.spec.workspace === 'none') {
    return { ok: true, requestedWorkspaceId: null, workspace: null }
  }
  const selection = workspaceSelection(input.request.headers)
  if (selection.present && !selection.workspaceId) {
    throw new WorkspaceError('workspaceAccessDenied')
  }
  const rawExplicit = input.spec.workspaceId ? input.spec.workspaceId({ request: input.request, params: input.params }) : undefined
  let explicitWorkspaceId: string | null = null
  if (rawExplicit !== undefined && rawExplicit !== null && rawExplicit !== '') {
    explicitWorkspaceId = selectedWorkspaceId(rawExplicit)
    if (!explicitWorkspaceId) {
      throw new WorkspaceError('workspaceAccessDenied')
    }
  }
  // Enforce PAT workspace fencing before hitting workspace lookups or handler business logic.
  if (input.normalizedTokenWorkspaceId) {
    if (explicitWorkspaceId && explicitWorkspaceId !== input.normalizedTokenWorkspaceId) {
      throw new WorkspaceError('workspaceAccessDenied')
    }
    if (selection.workspaceId && selection.workspaceId !== input.normalizedTokenWorkspaceId) {
      throw new WorkspaceError('workspaceAccessDenied')
    }
  }
  let requestedWorkspaceId = explicitWorkspaceId ?? selection.workspaceId ?? null
  let workspace: ResolvedWorkspaceContext | null = null
  if (input.spec.workspace === 'member' || input.spec.workspace === 'admin') {
    if (!input.session?.user) {
      return { ok: false, response: input.routeJson({ error: 'authRequired' }, 401) }
    }
    const loaded = await input.loadWorkspace(requestedWorkspaceId ?? undefined, input.session.user)
    if (input.normalizedTokenWorkspaceId && loaded.workspace.id.toLowerCase() !== input.normalizedTokenWorkspaceId) {
      throw new WorkspaceError('workspaceAccessDenied')
    }
    if (
      selection.present
      && selection.workspaceId
      && !loaded.choices.some(choice => choice.id.toLowerCase() === selection.workspaceId)
    ) {
      throw new WorkspaceError('workspaceAccessDenied')
    }
    if (input.spec.workspace === 'admin' && loaded.role !== 'admin') {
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
  return { ok: true, requestedWorkspaceId, workspace }
}
