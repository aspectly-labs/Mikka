import { and, eq, isNull } from 'drizzle-orm'
import { db } from '@/lib/db'
import { linearConnections } from '@/lib/db/schema'
import { linearTeams } from '@/lib/linear-sync/client'
import { linearAccessToken } from '@/lib/linear-sync/tokens'
import { defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

const NO_STORE_HEADERS = { 'Cache-Control': 'private, no-store' }

/** Linear teams visible to the signed-in person's own Linear connection, for the automation trigger picker. */
export const GET = defineRoute(
  {
    route: '/api/integrations/linear/teams',
    auth: 'session',
    origin: 'any',
    workspace: 'none',
  },
  async ({ session, requestId }) => {
    const [connection] = await db
      .select({ userId: linearConnections.userId })
      .from(linearConnections)
      .where(and(eq(linearConnections.userId, session.user.id), isNull(linearConnections.revokedAt)))
      .limit(1)
    if (!connection) {
      return Response.json({ connected: false, teams: [] }, { headers: NO_STORE_HEADERS })
    }
    try {
      const token = await linearAccessToken(session.user.id)
      const teams = await linearTeams(token)
      return Response.json(
        {
          connected: true,
          teams: teams.map(({ id, key, name }) => ({ id, key, name })),
        },
        { headers: NO_STORE_HEADERS },
      )
    } catch (error) {
      console.error('Linear teams lookup failed', error instanceof Error ? error.message : error)
      return routeError(toMikkaErrorContract('UPSTREAM_UNAVAILABLE'), { requestId, headers: NO_STORE_HEADERS })
    }
  },
)
