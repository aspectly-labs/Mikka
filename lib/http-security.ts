import { MOBILE_APP_ORIGIN } from '@/lib/auth-config'
import { appOrigin } from '@/lib/mcp/resource'
import { desktopSameOriginRequest } from '@/lib/desktop-auth'
import { enterprisePrincipal, type EnterprisePrincipal } from '@/lib/enterprise/principal'
import { tokenWorkspace } from '@/lib/tokens/principal'
import type { ApiSession } from '@/lib/api-auth'
import type { WorkspaceError } from '@/lib/workspace-error'

export async function workspaceSession(request: Pick<Request, 'headers'>) {
  const { getApiSession } = await import('@/lib/api-auth')
  return getApiSession({ headers: request.headers, query: { disableCookieCache: true, disableRefresh: true } })
}

/** A stream or remote read can outlive a revocation. Require the same session or scoped PAT. */
export async function workspaceSessionStillValid(request: Pick<Request, 'headers'>, expected: ApiSession): Promise<boolean> {
  return sameWorkspaceSession(await workspaceSession(request), expected)
}

export function extractTokenWorkspaceId(session: ApiSession | null | undefined): string | undefined {
  if (!session) return undefined
  const principal = session.user[enterprisePrincipal]
  return session.tokenWorkspaceId
    ?? session.user[tokenWorkspace]
    ?? (principal?.kind === 'pat' ? principal.workspaceId : undefined)
}

export function sameWorkspaceSession(current: ApiSession | null, expected: ApiSession): boolean {
  return Boolean(current?.session?.id && current.user.id === expected.user.id && current.session.id === expected.session.id &&
    extractTokenWorkspaceId(current) === extractTokenWorkspaceId(expected))
}

type SessionLike = {
  tokenId?: string | null
  tokenWorkspaceId?: string | null
  user?: { [tokenWorkspace]?: string; [enterprisePrincipal]?: EnterprisePrincipal } | null
} | null | undefined

// Check both forwarded native headers, even when the proxy supplies a different request host.
export function nativeWriteAllowed(request: Request, configuredOrigin = appOrigin) {
  const origins = [request.headers.get('origin'), request.headers.get('expo-origin')]
  const native = (origin: string | null) => origin?.startsWith(MOBILE_APP_ORIGIN)
  if (request.headers.get('sec-fetch-site') === 'cross-site' && !origins.some(native)) return false
  const local = new URL(request.url).origin
  return origins.every(origin => !origin || origin === local || origin === configuredOrigin || native(origin))
}

/** True when the authenticated session came from a workspace-scoped Personal Access Token (`mkp_`). */
export function isPatSession(session: SessionLike): boolean {
  return Boolean(session?.tokenId || session?.tokenWorkspaceId || session?.user?.[tokenWorkspace] || session?.user?.[enterprisePrincipal]?.kind === 'pat')
}

/** True when the request explicitly presents a Personal Access Token bearer credential. */
export function hasPatAuthorizationHeader(request: Request): boolean {
  return /^Bearer\s+mkp_/i.test(request.headers.get('authorization') ?? '')
}

/**
 * Enforces same-origin CSRF protection for state-changing requests.
 * - Rejects any foreign/null `Origin` or cross-site/same-site `Sec-Fetch-Site`.
 * - For cookie-authenticated requests (or whenever `allowNativeWithoutOrigin` is false),
 *   requires an explicit `Origin` header matching the request URL's origin.
 */
export function sameOriginMutationAllowed(
  request: Request,
  options: { allowNativeWithoutOrigin?: boolean } = {},
): boolean {
  if (!desktopSameOriginRequest(request)) return false
  if (request.headers.has('cookie') || !options.allowNativeWithoutOrigin) {
    return request.headers.get('origin') === new URL(request.url).origin
  }
  return true
}

/** Maps a `WorkspaceError` to its canonical HTTP status (403 for access denial, 409 for policy/state conflicts). */
export function workspaceErrorStatus(error: WorkspaceError): 403 | 409 {
  return error.code === 'workspaceAccessDenied' ? 403 : 409
}
