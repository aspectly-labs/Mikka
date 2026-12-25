import { githubAppInstallUrlFromSlug } from '@/lib/github/install-url'
import { readGitHubAppConfig } from '@/lib/github/app-config'
import { beginCloudGitHubInstallation } from '@/lib/github/cloud'
import { CloudServiceError, cloudErrorStatus } from '@/lib/cloud-services/errors'
import { hasPatAuthorizationHeader, isPatSession } from '@/lib/http-security'
import { defineRoute, NO_STORE_PRIVATE_HEADERS, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

const INSTALL_HEADERS = {
  ...NO_STORE_PRIVATE_HEADERS,
  'Referrer-Policy': 'no-referrer',
} as const

const GITHUB_INSTALL_PATH_RE = /^\/apps\/[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?\/installations\/new$/i
const SAFE_STATE_RE = /^[A-Za-z0-9._-]{1,256}$/

function isTrustedGitHubInstallUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    if (
      parsed.protocol !== 'https:'
      || parsed.origin !== 'https://github.com'
      || !GITHUB_INSTALL_PATH_RE.test(parsed.pathname)
      || parsed.username
      || parsed.password
      || parsed.hash
    ) {
      return false
    }
    const keys = [...parsed.searchParams.keys()]
    if (keys.length === 0) return true
    if (keys.length === 1 && keys[0] === 'state') {
      const state = parsed.searchParams.get('state') ?? ''
      return parsed.searchParams.getAll('state').length === 1 && SAFE_STATE_RE.test(state)
    }
    return false
  } catch {
    return false
  }
}

export const GET = defineRoute(
  {
    route: '/api/integrations/github/install',
    auth: 'session',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  async ({ request, session, requestId }) => {
    if (hasPatAuthorizationHeader(request) || isPatSession(session)) {
      return routeError(toMikkaErrorContract('WORKSPACE_ACCESS_DENIED'), {
        requestId,
        headers: INSTALL_HEADERS,
      })
    }
    const unexpectedKey = new URL(request.url).searchParams.keys().next().value
    if (unexpectedKey !== undefined) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
        requestId,
        param: unexpectedKey,
        headers: INSTALL_HEADERS,
      })
    }

    let cloudUrl: string | null
    try {
      cloudUrl = await beginCloudGitHubInstallation(session.user.id)
    } catch (error) {
      if (error instanceof CloudServiceError) {
        return routeError(
          toMikkaErrorContract(error.code, { status: cloudErrorStatus(error.code) }),
          { requestId, headers: INSTALL_HEADERS },
        )
      }
      return routeError(toMikkaErrorContract('UPSTREAM_UNAVAILABLE', { status: 503 }), {
        requestId,
        headers: INSTALL_HEADERS,
      })
    }

    let url: string | null = cloudUrl
    if (!url) {
      try {
        url = githubAppInstallUrlFromSlug((await readGitHubAppConfig()).slug)
      } catch {
        return routeError(toMikkaErrorContract('UPSTREAM_UNAVAILABLE', { status: 503 }), {
          requestId,
          headers: INSTALL_HEADERS,
        })
      }
    }
    if (!url || !isTrustedGitHubInstallUrl(url)) {
      return routeError(toMikkaErrorContract('UPSTREAM_UNAVAILABLE', { status: 503 }), {
        requestId,
        headers: INSTALL_HEADERS,
      })
    }
    return new Response(null, { status: 302, headers: { ...INSTALL_HEADERS, Location: url } })
  },
)

