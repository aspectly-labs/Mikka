import { createHmac, timingSafeEqual } from 'node:crypto'
import type { EveAuthResult } from 'eve/channels/eve'
import { eveScopeSchema, scopeAuth, assertEveScope, type EveScope } from './scope'
import { maxRemainingMs, signInternalEveAuthorization } from './host-authorization.mjs'
import { DEFAULT_LOCAL_APP_ORIGIN } from '../env/hosts'
import { readEnv } from '../env/server'
import { ActionFailureError } from '../action-error'
import { WorkspaceError } from '../workspace-error'
import { parseJsonResult } from '../primitives/json'

const BASE64URL = /^[A-Za-z0-9_-]+$/

function hostKey() {
  const key = readEnv('BETTER_AUTH_SECRET')
  if (!key || key.length < 32) throw new Error('authRequired')
  return key
}
/** Existing host key, domain-separated; never a user credential or model input. */
export function internalEveAuthorization(scope: EveScope, now = Date.now()) {
  return signInternalEveAuthorization(scope, readEnv('BETTER_AUTH_SECRET'), now)
}
export function internalEveScope(header: string | null, now = Date.now()): EveScope | null {
  if (!header?.startsWith('Bearer mev_')) return null
  const [payload, signature, extra] = header.slice(11).split('.')
  if (!payload || !signature || extra || !BASE64URL.test(signature) || !BASE64URL.test(payload)) return null
  const expected = createHmac('sha256', hostKey()).update('mikka:eve:v1:' + payload).digest()
  const actual = Buffer.from(signature, 'base64url')
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null
  const decoded = parseJsonResult(Buffer.from(payload, 'base64url').toString())
  if (!decoded.ok || !decoded.value || typeof decoded.value !== 'object') return null
  const expires = (decoded.value as { expires?: unknown }).expires
  if (typeof expires !== 'number' || !Number.isFinite(expires) || expires <= now || expires > now + maxRemainingMs) return null
  const parsed = eveScopeSchema.safeParse(decoded.value)
  return parsed.success ? parsed.data : null
}

/** Cloudflare carries the existing Eve principal through private service bindings.
 * The public ingress removes both headers; only a binding entrypoint can stamp
 * the trusted header. Other hosts retain their existing transport contract. */
export function internalEveHeaders(scope: EveScope): Record<string, string> {
  if (readEnv('MIKKA_API_INGRESS') === 'cloudflare' || readEnv('MIKKA_EVE_HOST') === 'cloudflare') {
    return { 'x-mikka-eve-scope': JSON.stringify(eveScopeSchema.parse(scope)) }
  }
  return { authorization: internalEveAuthorization(scope) }
}
export function internalEveRequestScope(request: Request): EveScope | null {
  if (readEnv('MIKKA_API_INGRESS') === 'cloudflare' || readEnv('MIKKA_EVE_HOST') === 'cloudflare') {
    const raw = request.headers.get('x-mikka-eve-binding-scope')
    if (!raw) return null
    const decoded = parseJsonResult(raw)
    if (!decoded.ok) return null
    const parsed = eveScopeSchema.safeParse(decoded.value)
    return parsed.success ? parsed.data : null
  }
  return internalEveScope(request.headers.get('authorization'))
}

export function isRevokedEveScopeError(error: unknown): boolean {
  if ((error instanceof ActionFailureError || error instanceof WorkspaceError) && error.code === 'workspaceAccessDenied') {
    return true
  }
  return error instanceof Error && error.message === 'botNotFound'
}

export async function verifyActiveEveScope(scope: EveScope): Promise<EveScope | null> {
  if (scope.surface === 'factory') return null
  try {
    return await assertEveScope(scope)
  } catch (error) {
    if (isRevokedEveScopeError(error)) return null
    throw error
  }
}

type EveScopeExpectation = { expectedOwnerId?: string; expectedWorkspaceId?: string }

export async function authenticateEveRequest(request: Request, readExpectation?: () => Promise<EveScopeExpectation | null>): Promise<EveAuthResult | null> {
  const internal = internalEveRequestScope(request)
  if (internal) {
    const scope = await verifyActiveEveScope(internal)
    if (!scope) return null
    const expected = await readExpectation?.()
    if (expected === null || (expected?.expectedOwnerId && expected.expectedOwnerId !== scope.ownerId) ||
        (expected?.expectedWorkspaceId && expected.expectedWorkspaceId !== scope.workspaceId)) return null
    return { ...scopeAuth(scope), allowAgentInfo: true }
  }
  if (request.method !== 'GET' && request.method !== 'HEAD' && !request.headers.has('authorization')) {
    if (request.headers.get('sec-fetch-site') === 'cross-site') return null
    const origin = URL.parse(request.headers.get('origin') ?? '')?.origin
    const expected = URL.parse(readEnv('BETTER_AUTH_URL') ?? readEnv('MIKKA_APP_ORIGIN') ?? DEFAULT_LOCAL_APP_ORIGIN)?.origin
    if (!origin || !expected || origin !== expected) return null
  }
  const { getApiSession } = await import('../api-auth')
  const credentials = new Headers(request.headers)
  // An explicit bearer is its own credential. Never let an invalid header
  // fall back to a cookie after bypassing the browser Origin gate.
  if (credentials.has('authorization')) credentials.delete('cookie')
  const session = await getApiSession({ headers: credentials, query: { disableCookieCache: true } })
  if (!session) return null
  const expected = await readExpectation?.()
  if (expected === null || (expected?.expectedOwnerId && expected.expectedOwnerId !== session.user.id)) return null
  const bot=await (await import('./auth-bot')).resolveEveRequestBot(request,session,expected?.expectedWorkspaceId)
  if (!bot) return null
  return scopeAuth({ ownerId: session.user.id, ...bot, surface: 'web' })
}
