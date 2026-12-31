import { and, eq, gt } from 'drizzle-orm'
import { getApiSession } from '@/lib/api-auth'
import { db } from '@/lib/db'
import { linearConnections, linearOAuthStates } from '@/lib/db/schema'
import {
  hasLinearOAuthConfig,
  linearAuthAttemptParam,
} from '@/lib/linear-sync/oauth-completion'
import { defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

const NO_STORE_HEADERS = { 'cache-control': 'private, no-store' }

/**
 * Returns disabled with zero session or DB reads when Linear OAuth is not configured.
 * When configured, returns the signed-in user's connection state plus the durable
 * OAuth completion receipt (`reauthorizedAt` / `authAttemptId`) stored in PostgreSQL
 * so unrelated settings updates never prematurely clear a pending re-auth link (#5177).
 */
export const GET = defineRoute(
  {
    route: '/api/integrations/linear/status',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
  },
  async ({ request, requestId }) => {
    if (!hasLinearOAuthConfig()) {
      return Response.json({ enabled: false, state: 'disabled' }, { headers: { 'cache-control': 'no-store' } })
    }
    const rawAttempt = new URL(request.url).searchParams.get('attempt')
    let attempt: string | undefined
    if (rawAttempt !== null) {
      const parsed = linearAuthAttemptParam.safeParse(rawAttempt)
      if (!parsed.success) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'attempt' })
      }
      attempt = parsed.data
    }
    const session = await getApiSession({ headers: request.headers })
    if (!session?.user) {
      return Response.json({
        enabled: true,
        state: 'disconnected',
        reauthorizedAt: null,
        authAttemptId: null,
        pendingReauth: false,
        ...(attempt !== undefined ? { attemptCompleted: false } : {}),
      }, { headers: NO_STORE_HEADERS })
    }
    const now = new Date()
    const [[connection], [pendingState]] = await Promise.all([
      db.select({
        organizationName: linearConnections.organizationName,
        revokedAt: linearConnections.revokedAt,
        createdAt: linearConnections.createdAt,
        authAttemptId: linearConnections.authAttemptId,
        reauthorizedAt: linearConnections.reauthorizedAt,
      }).from(linearConnections).where(eq(linearConnections.userId, session.user.id)).limit(1),
      db.select({ stateHash: linearOAuthStates.stateHash })
        .from(linearOAuthStates)
        .where(and(eq(linearOAuthStates.userId, session.user.id), gt(linearOAuthStates.expiresAt, now)))
        .limit(1),
    ])
    const connected = Boolean(connection && !connection.revokedAt)
    const state = connected ? 'connected' : connection?.revokedAt ? 'revoked' : 'disconnected'
    const authAttemptId = connected ? (connection!.authAttemptId ?? null) : null
    const reauthorizedAt = connected ? (connection!.reauthorizedAt?.toISOString() ?? null) : null
    return Response.json({
      enabled: true,
      state,
      organizationName: connected ? connection!.organizationName : null,
      connectedAt: connected ? connection!.createdAt.toISOString() : null,
      reauthorizedAt,
      authAttemptId,
      pendingReauth: Boolean(pendingState),
      ...(attempt !== undefined ? { attemptCompleted: Boolean(connected && authAttemptId === attempt) } : {}),
    }, { headers: NO_STORE_HEADERS })
  },
)
