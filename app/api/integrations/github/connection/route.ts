import { z } from 'zod'
import { useCloudGitHub } from '@/lib/github/cloud'
import { disconnectGitHub } from '@/lib/github/connection'
import { hasPatAuthorizationHeader, isPatSession, sameOriginMutationAllowed } from '@/lib/http-security'
import { defineRoute, routeJson } from '@/lib/primitives/define-route'

const targetSchema = z.object({
  viewerId: z.string().min(1).max(128),
  githubAccountId: z.string().max(32).regex(/^[0-9]+$/),
}).strict()

/** Compare the confirmed account with the current personal connection inside the delete. */
export const DELETE = defineRoute(
  {
    route: '/api/integrations/github/connection',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  async ({ request, session }) => {
    if (hasPatAuthorizationHeader(request) || isPatSession(session)) return routeJson({ error: 'sessionRequired' }, 403)
    if (!sameOriginMutationAllowed(request)) return routeJson({ error: 'originNotAllowed' }, 403)
    const target = targetSchema.safeParse(await request.json().catch(() => null))
    if (!target.success) return routeJson({ error: 'invalidInput' }, 400)
    const viewerId = session.user.id
    if (target.data.viewerId !== viewerId) return routeJson({ error: 'githubDisconnectTargetChanged' }, 409)
    if (await useCloudGitHub(viewerId)) return routeJson({ viewerId, error: 'cloud_access_denied' }, 403)

    const { githubAccountId } = target.data
    if (!await disconnectGitHub(viewerId, githubAccountId)) return routeJson({ viewerId, error: 'githubDisconnectTargetChanged' }, 409)
    return routeJson({ viewerId, githubAccountId })
  },
)
