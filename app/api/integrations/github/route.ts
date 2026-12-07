import { freshSessionRoute } from '@/lib/fresh-session'
import { GitHubAccessError, listAuthorizedRepositories } from '@/lib/github/user-access'
import { disconnectGitHub, githubConnectConfigured, githubConnection } from '@/lib/github/connection'
import { useCloudGitHub } from '@/lib/github/cloud'
import { GITHUB_PERSONAL_CONNECTION_MEDIA_TYPE } from '@/lib/github/personal-connection-contract'
import { CloudServiceError, cloudErrorStatus } from '@/lib/cloud-services/errors'
import { hasPatAuthorizationHeader, isPatSession, sameOriginMutationAllowed } from '@/lib/http-security'
import { defineRoute } from '@/lib/primitives/define-route'

const headers = { 'Cache-Control': 'private, no-store' }

export const GET = defineRoute(
  {
    route: '/api/integrations/github',
    auth: 'session',
    origin: 'any',
    workspace: 'none',
  },
  async ({ request, session }) => {
    const personalConnectionView = request.headers.get('accept') === GITHUB_PERSONAL_CONNECTION_MEDIA_TYPE
    const viewHeaders = personalConnectionView ? { ...headers, 'Content-Type': GITHUB_PERSONAL_CONNECTION_MEDIA_TYPE } : headers
    let viewerId: string | null = null
    try {
      if (isPatSession(session)) return Response.json({ error: 'sessionRequired' }, { status: 403, headers: viewHeaders })
      viewerId = session.user.id
      const result = await listAuthorizedRepositories(request.headers)
      if (result.userId !== viewerId) throw new GitHubAccessError('authRequired', 401)
      const connection = await githubConnection(viewerId)
      const cloud = await useCloudGitHub(viewerId)
      const personalConnectionAccountId = cloud || !connection ? null
        : connection.githubAccountId === result.githubAccountId ? connection.githubAccountId : undefined
      return Response.json({ viewerId, configured: true, connected: true, ...(cloud ? { source: 'cloud' } : {}),
        githubAccountId: result.githubAccountId, login: cloud ? null : connection?.githubLogin ?? null,
        personalConnectionAccountId: personalConnectionView ? personalConnectionAccountId : undefined,
        installed: result.installations.length > 0, repositories: result.repositories }, { headers: viewHeaders })
    } catch (error) {
      if (error instanceof CloudServiceError) return Response.json({ ...(viewerId ? { viewerId } : {}), error: error.code }, { status: cloudErrorStatus(error.code), headers: viewHeaders })
      if (error instanceof GitHubAccessError) {
        if (viewerId && (error.code === 'githubNotConnected' || error.code === 'githubNotConfigured')) {
          const connection = personalConnectionView ? await githubConnection(viewerId).catch(() => undefined) : undefined
          return Response.json({ viewerId, configured: error.code !== 'githubNotConfigured' && await githubConnectConfigured(),
            connected: false, personalConnectionAccountId: connection === null ? null : undefined, installed: false, repositories: [] }, { headers: viewHeaders })
        }
        return Response.json({ ...(viewerId ? { viewerId } : {}), error: error.code }, { status: error.status, headers: viewHeaders })
      }
      return Response.json({ ...(viewerId ? { viewerId } : {}), error: 'githubUnavailable' }, { status: 502, headers: viewHeaders })
    }
  },
)

/** Compatibility for shipped clients. The current UI confirms the account at /github/connection. */
const DELETEBody = defineRoute(
  {
    route: '/api/integrations/github',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  async ({ request, session }) => {
    if (hasPatAuthorizationHeader(request) || isPatSession(session)) return Response.json({ error: 'sessionRequired' }, { status: 403, headers })
    if (!sameOriginMutationAllowed(request)) return Response.json({ error: 'originNotAllowed' }, { status: 403, headers })
    if (await useCloudGitHub(session.user.id)) return Response.json({ viewerId: session.user.id, error: 'cloud_access_denied' }, { status: 403, headers })
    await disconnectGitHub(session.user.id)
    return Response.json({ viewerId: session.user.id }, { headers })
  },
)

// Credentials, permissions, money and deletion: the session is read from the database, not the cookie cache.
export const DELETE = freshSessionRoute(DELETEBody)
