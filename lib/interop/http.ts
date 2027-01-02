import 'server-only'
import { boundedBytes } from '@mikka/protocol/bounded-json'
import { pool } from '@/lib/db'
import { getApiSession } from '@/lib/api-auth'
import { publicTokenScopes, type ApiScope } from '@/lib/tokens/format'
import { enterprisePrincipal, type EnterprisePrincipal } from '@/lib/enterprise/principal'
import { actingContext } from '@/lib/activity-actor'
import {
  API_FLOOR_HEADER,
  API_VERSION_HEADER,
  IDEMPOTENCY_KEY_HEADER,
  REQUEST_ID_HEADER,
} from '@/lib/primitives/define-route'
import { drainResponseBody } from '../primitives/cleanup'
import { InteropError } from './errors'
import { interopFailure } from './tools'
import type { InteropPrincipal } from './principal'
import type { InteropDriveScope } from './drive'

export const INTEROP_EXPOSE_HEADERS = [
  REQUEST_ID_HEADER,
  API_VERSION_HEADER,
  API_FLOOR_HEADER,
  IDEMPOTENCY_KEY_HEADER,
].join(', ')

const headers = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'Access-Control-Expose-Headers': INTEROP_EXPOSE_HEADERS,
}
const BODY_LIMIT = 6 * 1024 * 1024

export const interopJson = (body: unknown, status = 200) => Response.json(body, { status, headers })

function failure(error: unknown): Response {
  const body = interopFailure(error)
  const status = error instanceof InteropError ? error.status : 500
  return interopJson(body, status)
}

export type AuthenticatedInteropPrincipal =
  | {
      principalKind: 'account'
      workspaceId: string
      userId: string
      scopes: readonly ApiScope[]
      enterprise?: EnterprisePrincipal
    }
  | {
      principalKind: 'service'
      workspaceId: string
      serviceIdentityId: string
      scopes: readonly []
    }

/**
 * Authenticate a `/api/v1` bearer credential (decision 2026-11-19-2200 §5):
 * a scoped `mkp_` PAT acts as its owner in the token's Workspace; an `mksvc_`
 * (or `mksvc_org_`) key acts as its service identity, authorized only by its
 * explicit grants. Cookies and legacy tokens never authenticate `/api/v1`.
 */
export async function authenticateInterop(request: Request): Promise<AuthenticatedInteropPrincipal | Response> {
  const authorization = request.headers.get('authorization')
  if (/^Bearer\s+mksvc_/i.test(authorization ?? '')) {
    const { authenticateServiceCredential } = await import('@/lib/governance/service-credentials')
    const service = await authenticateServiceCredential(authorization)
    if (!service) return interopJson({ error: 'authRequired' }, 401)
    return {
      principalKind: 'service',
      workspaceId: service.workspaceId,
      serviceIdentityId: service.serviceIdentityId,
      scopes: [],
    }
  }
  const session = await getApiSession({ headers: request.headers, audience: 'v1' })
  if (!session?.tokenWorkspaceId) return interopJson({ error: 'authRequired' }, 401)
  return {
    principalKind: 'account',
    workspaceId: session.tokenWorkspaceId,
    userId: session.user.id,
    scopes: publicTokenScopes(session.tokenScopes ?? []),
    ...(session.user[enterprisePrincipal] ? { enterprise: session.user[enterprisePrincipal] } : {}),
  }
}

async function interopApiPrincipal(request: Request, scope: ApiScope): Promise<InteropPrincipal | Response> {
  const authenticated = await authenticateInterop(request)
  if (authenticated instanceof Response) return authenticated
  if (authenticated.principalKind === 'service') {
    return { kind: 'service', serviceId: authenticated.serviceIdentityId, workspaceId: authenticated.workspaceId }
  }
  if (!authenticated.scopes.includes(scope)) return interopJson({ error: 'interop_scope_required' }, 403)
  return {
    kind: 'account',
    userId: authenticated.userId,
    workspaceId: authenticated.workspaceId,
    ...(authenticated.enterprise ? { enterprise: authenticated.enterprise } : {}),
  }
}

/** One `/api/v1` interop handler: authenticate, run, and map refusals to their codes. */
export async function interopApi(request: Request, scope: ApiScope, work: (principal: InteropPrincipal) => Promise<unknown>, status = 200): Promise<Response> {
  try {
    const principal = await interopApiPrincipal(request, scope)
    if (principal instanceof Response) return principal
    if (principal.kind !== 'account') return interopJson(await work(principal), status)
    return interopJson(await actingContext.run({
      userId: principal.userId,
      tokenWorkspaceId: principal.workspaceId,
      ...(principal.enterprise ? { enterprisePrincipal: principal.enterprise } : {}),
    }, () => work(principal)), status)
  } catch (error) {
    if (error instanceof InteropError) return failure(error)
    throw error
  }
}

/** A handler only a person's PAT may call, as that person (never a service key). */
export async function accountApi(request: Request, scope: ApiScope, work: (manager: { userId: string; workspaceId: string; enterprise?: EnterprisePrincipal }) => Promise<unknown>, status = 200): Promise<Response> {
  return interopApi(request, scope, async principal => {
    if (principal.kind !== 'account') throw new InteropError('interop_scope_required')
    return work({
      userId: principal.userId,
      workspaceId: principal.workspaceId,
      ...(principal.enterprise ? { enterprise: principal.enterprise } : {}),
    })
  }, status)
}

/** A JSON body, bounded in bytes; anything else is `interop_invalid_request`. */
export async function interopBody(request: Request): Promise<Record<string, unknown>> {
  if (!request.body) throw new InteropError('interop_invalid_request')
  if (Number(request.headers.get('content-length')) > BODY_LIMIT) {
    void drainResponseBody(request, 'interop.body.cancel')
    throw new InteropError('interop_invalid_request')
  }
  let bytes: Uint8Array | null
  try {
    bytes = await boundedBytes(request.body, BODY_LIMIT)
  } catch (error) {
    throw new InteropError('interop_invalid_request', { cause: error })
  }
  if (!bytes) throw new InteropError('interop_invalid_request')
  let value: unknown
  try { value = JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8')) } catch (error) { throw new InteropError('interop_invalid_request', { cause: error }) }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InteropError('interop_invalid_request')
  return value as Record<string, unknown>
}

/** The idempotency key of a send: the body's `key`, else the `Idempotency-Key` header. */
export function sendKey(request: Request, body: Record<string, unknown>): unknown {
  return body.key ?? request.headers.get('idempotency-key') ?? undefined
}

/** Optional search parameter, absent when empty. */
export function param(request: Request, name: string): string | undefined {
  return new URL(request.url).searchParams.get(name) || undefined
}

export function limitParam(request: Request): number | undefined {
  const value = param(request, 'limit')
  if (value === undefined) return undefined
  const limit = Number(value)
  if (!Number.isInteger(limit) || limit < 1) throw new InteropError('interop_invalid_request')
  return limit
}

const STORED_TO_SCOPE: Record<string, InteropDriveScope> = { bot: 'bot', thread: 'thread', environment: 'environment', 'team-workspace': 'workspace' }

/** The interop scope of a volume in the principal's tenant; a personal or Project volume is not one. */
export async function volumeScope(principal: InteropPrincipal, volumeId: string): Promise<{ scope: InteropDriveScope; scopeId: string; volumeId: string }> {
  const { rows: [volume] } = await pool.query<{ driveScope: string; scopeId: string }>(
    `SELECT "driveScope","scopeId" FROM drive_volumes WHERE id=$1 AND "workspaceId"=$2 AND "archivedAt" IS NULL
       AND "driveScope" IN ('bot','thread','environment','team-workspace')`, [volumeId, principal.workspaceId])
  const scope = volume && STORED_TO_SCOPE[volume.driveScope]
  if (!scope) throw new InteropError('interop_not_found')
  return { scope, scopeId: volume.scopeId, volumeId }
}
