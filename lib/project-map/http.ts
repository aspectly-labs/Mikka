import 'server-only'
import { z } from 'zod'
import { apiWorkspaceAllowed, getApiSession } from '@/lib/api-auth'
import { ProjectMapError } from './contracts'
import { listProjectDecisions } from './decisions'
import { resolveProjectScope } from './scope'

const headers = { 'Cache-Control': 'private, no-store' }
const reply = (body: unknown, status = 200) => Response.json(body, { status, headers })
export async function decisionsHttp(request: Request, projectId: string): Promise<Response> {
  try {
    const session = await getApiSession({ headers: request.headers })
    if (!session) return reply({ error: 'AUTH_REQUIRED' }, 401)
    if (!z.uuid().safeParse(projectId).success) return reply({ error: 'PROJECT_NOT_FOUND' }, 404)
    if (request.method !== 'GET') return reply({ error: 'METHOD_NOT_ALLOWED' }, 405)
    const url = new URL(request.url)
    const workspaceId = z.uuid().parse(url.searchParams.get('workspaceId'))
    if (!apiWorkspaceAllowed(session, workspaceId)) return reply({ error: 'PROJECT_NOT_FOUND' }, 404)
    const scope = await resolveProjectScope(session.user, projectId, workspaceId)
    return reply({ projectId, workspaceId, decisions: await listProjectDecisions(scope) })
  } catch (error) {
    if (error instanceof ProjectMapError) return reply({ error: error.code }, error.status)
    if (error instanceof z.ZodError) return reply({ error: 'INVALID_DECISION' }, 400)
    // Never log decision bodies, tool arguments, source conversations or credentials.
    console.error('[project-decisions] request failed')
    return reply({ error: 'DECISION_UNAVAILABLE' }, 503)
  }
}
