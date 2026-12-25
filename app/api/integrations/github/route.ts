import { z } from 'zod'
import { freshSessionRoute } from '@/lib/fresh-session'
import { GitHubAccessError, listAuthorizedRepositories } from '@/lib/github/user-access'
import { disconnectGitHub, githubConnectConfigured, githubConnection } from '@/lib/github/connection'
import { useCloudGitHub } from '@/lib/github/cloud'
import { GITHUB_PERSONAL_CONNECTION_MEDIA_TYPE } from '@/lib/github/personal-connection-contract'
import { CloudServiceError, cloudErrorStatus } from '@/lib/cloud-services/errors'
import { hasPatAuthorizationHeader, isPatSession, sameOriginMutationAllowed } from '@/lib/http-security'
import {
  DEFAULT_MAX_BODY_BYTES,
  defineRoute,
  NO_STORE_PRIVATE_HEADERS,
  routeError,
  routeJson,
} from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

const optionalEmptyDeleteBodySchema = z.object({}).strict()

export const GET = defineRoute(
  {
    route: '/api/integrations/github',
    auth: 'session',
    origin: 'any',
    workspace: 'none',
  },
  async ({ request, session, requestId }) => {
    const personalConnectionView = request.headers.get('accept') === GITHUB_PERSONAL_CONNECTION_MEDIA_TYPE
    const viewHeaders = personalConnectionView
      ? { ...NO_STORE_PRIVATE_HEADERS, 'Content-Type': GITHUB_PERSONAL_CONNECTION_MEDIA_TYPE }
      : NO_STORE_PRIVATE_HEADERS
    let viewerId: string | null = null
    try {
      if (hasPatAuthorizationHeader(request) || isPatSession(session)) {
        return Response.json({ error: 'sessionRequired' }, { status: 403, headers: viewHeaders })
      }
      if (request.url) {
        const unexpectedKey = new URL(request.url).searchParams.keys().next().value
        if (unexpectedKey !== undefined) {
          return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
            requestId,
            param: unexpectedKey,
          })
        }
      }
      viewerId = session.user.id
      const result = await listAuthorizedRepositories(request.headers)
      if (result.userId !== viewerId) throw new GitHubAccessError('authRequired', 401)
      const connection = await githubConnection(viewerId)
      const cloud = await useCloudGitHub(viewerId)
      const personalConnectionAccountId = cloud || !connection
        ? null
        : connection.githubAccountId === result.githubAccountId ? connection.githubAccountId : undefined
      return Response.json(
        {
          viewerId,
          configured: true,
          connected: true,
          ...(cloud ? { source: 'cloud' } : {}),
          githubAccountId: result.githubAccountId,
          login: cloud ? null : connection?.githubLogin ?? null,
          personalConnectionAccountId: personalConnectionView ? personalConnectionAccountId : undefined,
          installed: result.installations.length > 0,
          repositories: result.repositories,
        },
        { headers: viewHeaders },
      )
    } catch (error) {
      if (error instanceof CloudServiceError) {
        return Response.json(
          { ...(viewerId ? { viewerId } : {}), error: error.code },
          { status: cloudErrorStatus(error.code), headers: viewHeaders },
        )
      }
      if (error instanceof GitHubAccessError) {
        if (viewerId && (error.code === 'githubNotConnected' || error.code === 'githubNotConfigured')) {
          const connection = personalConnectionView
            ? await githubConnection(viewerId).catch(() => {
                // boundary-fallback: secondary connection lookup failure leaves personalConnectionAccountId undefined rather than claiming null
                return undefined
              })
            : undefined
          return Response.json(
            {
              viewerId,
              configured: error.code !== 'githubNotConfigured' && await githubConnectConfigured(),
              connected: false,
              personalConnectionAccountId: connection === null ? null : undefined,
              installed: false,
              repositories: [],
            },
            { headers: viewHeaders },
          )
        }
        return Response.json(
          { ...(viewerId ? { viewerId } : {}), error: error.code },
          { status: error.status, headers: viewHeaders },
        )
      }
      return Response.json(
        { ...(viewerId ? { viewerId } : {}), error: 'githubUnavailable' },
        { status: 502, headers: viewHeaders },
      )
    }
  },
)

/** Compatibility for shipped clients. The current UI confirms the account at /github/connection. */
const DELETEBody = defineRoute<'session', 'none', Record<string, string>, unknown, undefined, 'optional'>(
  {
    route: '/api/integrations/github',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    write: true,
    freshSession: true,
    idempotency: 'optional',
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
  },
  async ({ request, session, requestId }) => {
    if (hasPatAuthorizationHeader(request) || isPatSession(session)) {
      return routeJson({ error: 'sessionRequired' }, 403)
    }
    if (!sameOriginMutationAllowed(request)) {
      return routeJson({ error: 'originNotAllowed' }, 403)
    }

    const rawText = request.body ? (await request.text()).trim() : ''
    if (rawText.length > 0) {
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(rawText)
      } catch {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'body' })
      }
      if (!optionalEmptyDeleteBodySchema.safeParse(parsedJson).success) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'body' })
      }
    }

    const viewerId = session.user.id
    if (await useCloudGitHub(viewerId)) {
      return routeJson({ viewerId, error: 'cloud_access_denied' }, 403)
    }

    try {
      // Naturally idempotent in Postgres (`DELETE FROM github_connections WHERE userId=$1`);
      // executing directly ensures re-linked connections are never left live.
      await disconnectGitHub(viewerId)
      return routeJson({ viewerId })
    } catch {
      return routeError(toMikkaErrorContract('INTERNAL_ERROR'), { requestId })
    }
  },
)

// Credentials, permissions, money and deletion: the session is read from the database, not the cookie cache.
export const DELETE = freshSessionRoute(DELETEBody)


