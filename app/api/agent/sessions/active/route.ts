import { z } from 'zod'
import { defaultAgentCopy as agentCopy } from '@/lib/agent-copy'
import { db } from '@/lib/db'
import { activeAgentsResponse, isConversationUserMember, listActiveAgents } from '@/lib/active-agents'
import { defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

const conversationIdSchema = z.uuid()

/** The agents (and Coordinator) working for the signed-in person right now. */
export const GET = defineRoute<'session', 'pat-scoped'>(
  {
    route: '/api/agent/sessions/active',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
  },
  async ({ request, session, user, tokenWorkspaceId, requestId }) => {
    const entries = [...new URL(request.url).searchParams.entries()]
    if (entries.length > 0) {
      if (entries.length > 1 || entries[0][0] !== 'conversation') {
        const offendingKey = entries.find(([key]) => key !== 'conversation')?.[0] ?? 'conversation'
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: offendingKey })
      }
      if (!conversationIdSchema.safeParse(entries[0][1]).success) {
        return routeError(toMikkaErrorContract('RESOURCE_NOT_FOUND'), { requestId })
      }
    }

    const scopedWorkspaceId = tokenWorkspaceId ?? session.tokenWorkspaceId
    const response = await activeAgentsResponse(
      request,
      user.id,
      userId => listActiveAgents(db, userId, undefined, scopedWorkspaceId),
      {
        pleaseSignIn: agentCopy.pleaseSignInFirst,
        unavailable: agentCopy.unableToLoadChatHistoryPleaseTry,
        noParameters: agentCopy.activeAgentsNoParameters,
        groupNotFound: agentCopy.activeAgentsGroupNotFound,
      },
      {
        member: (userId, conversationId) => isConversationUserMember(db, conversationId, userId, scopedWorkspaceId),
        list: (userId, conversationId) => listActiveAgents(db, userId, undefined, scopedWorkspaceId, conversationId),
      },
    )
    if (response.ok) return response
    if (response.status === 404) {
      return routeError(toMikkaErrorContract('RESOURCE_NOT_FOUND'), { requestId })
    }
    if (response.status === 400) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'conversation' })
    }
    if (response.status === 401) {
      return routeError(toMikkaErrorContract('AUTH_REQUIRED'), { requestId })
    }
    return routeError(toMikkaErrorContract('UPSTREAM_UNAVAILABLE', { status: 503 }), { requestId })
  },
)
