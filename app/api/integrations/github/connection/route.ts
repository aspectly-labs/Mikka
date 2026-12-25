import { z } from 'zod'
import { useCloudGitHub } from '@/lib/github/cloud'
import { disconnectGitHub } from '@/lib/github/connection'
import { hasPatAuthorizationHeader, isPatSession, sameOriginMutationAllowed } from '@/lib/http-security'
import {
  DEFAULT_MAX_BODY_BYTES,
  defineRoute,
  routeError,
  routeJson,
} from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

const targetSchema = z.object({
  viewerId: z.string().min(1).max(128),
  githubAccountId: z.string().min(1).max(32).regex(/^[0-9]+$/),
}).strict()

type DisconnectTarget = z.infer<typeof targetSchema>

/** Compare the confirmed account with the current personal connection inside the delete. */
export const DELETE = defineRoute<'human-session-only', 'none', Record<string, string>, unknown, DisconnectTarget>(
  {
    route: '/api/integrations/github/connection',
    auth: 'human-session-only',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    write: true,
    freshSession: true,
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    bodySchema: targetSchema,
    onAuthFailure: reason =>
      reason === 'unauthenticated'
        ? routeJson({ error: 'authRequired' }, 401)
        : routeJson({ error: 'sessionRequired' }, 403),
  },
  async ({ request, session, body, requestId }) => {
    if (hasPatAuthorizationHeader(request) || isPatSession(session)) {
      return routeJson({ error: 'sessionRequired' }, 403)
    }
    if (!sameOriginMutationAllowed(request)) {
      return routeJson({ error: 'originNotAllowed' }, 403)
    }
    const viewerId = session.user.id
    if (body.viewerId !== viewerId) {
      return routeJson({ error: 'githubDisconnectTargetChanged' }, 409)
    }
    if (await useCloudGitHub(viewerId)) {
      return routeJson({ viewerId, error: 'cloud_access_denied' }, 403)
    }

    const { githubAccountId } = body
    try {
      if (!await disconnectGitHub(viewerId, githubAccountId)) {
        return routeJson({ viewerId, error: 'githubDisconnectTargetChanged' }, 409)
      }
      return routeJson({ viewerId, githubAccountId })
    } catch {
      return routeError(toMikkaErrorContract('INTERNAL_ERROR'), { requestId })
    }
  },
)


