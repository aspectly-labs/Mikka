import { z } from 'zod'
import { AgentStoreError, getAgentHistory } from '@/lib/agent-store'
import { defineRoute, routeError, routeJson } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

const sessionIdSchema = z.uuid()
const freshFlagSchema = z.enum(['0', '1'])

export const GET = defineRoute<'session', 'pat-scoped'>(
  {
    route: '/api/agent/sessions',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
  },
  async ({ request, session, requestId }) => {
    const params = new URL(request.url).searchParams
    const sessionIds = params.getAll('sessionId')
    let sessionId: string | undefined
    if (sessionIds.length > 0) {
      if (sessionIds.length > 1) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'sessionId' })
      }
      const parsedId = sessionIdSchema.safeParse(sessionIds[0])
      if (!parsedId.success) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'sessionId' })
      }
      sessionId = parsedId.data
    }

    const freshValues = params.getAll('new')
    let fresh = false
    if (freshValues.length > 0) {
      if (freshValues.length > 1) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'new' })
      }
      const parsedFresh = freshFlagSchema.safeParse(freshValues[0])
      if (!parsedFresh.success) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'new' })
      }
      fresh = parsedFresh.data === '1'
    }

    try {
      return routeJson(await getAgentHistory(session.user.id, sessionId, fresh), 200)
    } catch (error) {
      if (error instanceof AgentStoreError) {
        return routeError(toMikkaErrorContract(error, { status: error.status }), { requestId })
      }
      return routeError(toMikkaErrorContract('UPSTREAM_UNAVAILABLE', { status: 503 }), { requestId })
    }
  },
)
