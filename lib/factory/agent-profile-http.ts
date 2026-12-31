import { z } from 'zod'
import { workspaceIdQuery } from '@/lib/workspace-selection'
import { AgentProfileError, type AgentProfileScope } from './agent-profile-definition'
import type { AgentProfileStore } from './agent-profile-store'

const response = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } })
export function createAgentProfileHandler(deps: {
  authenticate: (request: Request) => Promise<{ ownerId: string; workspaceId?: string } | null>
  store: Pick<AgentProfileStore, 'get' | 'history'>
  management: (scope: AgentProfileScope, preview?: { location?: 'local' | 'cloud'; deviceId?: string }) => Promise<unknown>
}) {
  return async (request: Request, profileId?: string): Promise<Response> => {
    if (request.method !== 'GET') return response({ error: 'methodNotAllowed' }, 405)
    const url = new URL(request.url)
    try {
      const session = await deps.authenticate(request)
      if (!session) return response({ error: 'authRequired' }, 401)
      if (profileId) z.uuid().parse(profileId)
      const workspaceId = z.uuid().parse(workspaceIdQuery(url.searchParams))
      if (session.workspaceId && session.workspaceId !== workspaceId) return response({ error: 'agentProfileScopeNotFound' }, 404)
      const scope = { ownerId: session.ownerId, workspaceId }
      if (!profileId) {
        const preview = {
          location: z.enum(['local', 'cloud']).optional().parse(url.searchParams.get('location') ?? undefined),
          deviceId: z.uuid().optional().parse(url.searchParams.get('deviceId') ?? undefined),
        }
        return response(await deps.management(scope, preview))
      }
      if (url.searchParams.get('history') === '1') return response({ versions: await deps.store.history(scope, profileId) })
      return response({ profile: await deps.store.get(scope, profileId) })
    } catch (error) {
      if (error instanceof AgentProfileError) return response({ error: error.code }, error.status)
      if (error instanceof z.ZodError || error instanceof SyntaxError || error instanceof TypeError) return response({ error: 'agentProfileInvalid' }, 400)
      return response({ error: 'agentProfileUnavailable' }, 500)
    }
  }
}
