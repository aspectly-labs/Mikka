import { noteLogUser } from '@/lib/request-log'
import { getVercelOidcToken } from '@vercel/oidc'
import { cloudflareCredentialToken, credentialRuntimeEnvironment } from '@mikka/protocol/credential-identity'
import { envString, runtimeEnv } from '@/lib/env/server'

import { SKILLS_MAX_PAGE, SKILLS_PAGE_SIZE, SKILLS_SEARCH_MAX, skillsPage, skillsSearchResponseSchema, skillsUpstreamUrl } from '@/lib/skills-search'
import { auth } from '@/lib/api-auth'
import { defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

const NO_STORE = { 'Cache-Control': 'private, no-store' }

async function resolveSkillsSearchToken(): Promise<string> {
  const configured = envString('SKILLS_CATALOG_API_TOKEN') ?? envString('SKILLS_SH_TOKEN')
  if (configured) return configured
  const environment = runtimeEnv()
  if (credentialRuntimeEnvironment(environment)) {
    return cloudflareCredentialToken(environment)
  }
  return getVercelOidcToken()
}

async function handleGET(request: Request, requestId: string) {
  const session = await auth.api.getSession({ headers: request.headers })
  noteLogUser(session?.user?.id)
  if (!session?.user) {
    return Response.json({ error: 'unauthorized' }, { status: 401, headers: NO_STORE })
  }

  const params = new URL(request.url).searchParams
  const query = params.get('q')?.trim() ?? ''
  const pageParam = params.get('page') ?? '0'
  const page = /^\d{1,4}$/.test(pageParam) ? Number(pageParam) : -1
  const lastPage = query ? SKILLS_SEARCH_MAX / SKILLS_PAGE_SIZE - 1 : SKILLS_MAX_PAGE
  if (query.length === 1 || query.length > 100 || page < 0 || page > lastPage) {
    return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
      requestId,
      param: query.length === 1 || query.length > 100 ? 'q' : 'page',
    })
  }

  let token: string
  try {
    token = await resolveSkillsSearchToken()
  } catch {
    return Response.json({ error: 'skills_search_identity_unavailable' }, { status: 503, headers: NO_STORE })
  }

  const url = skillsUpstreamUrl(query, page)

  try {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) {
      if (response.status === 401) {
        return Response.json({ error: 'skills_search_identity_rejected' }, { status: 503, headers: NO_STORE })
      }
      return Response.json(
        { error: 'skills_search_unavailable' },
        { status: response.status === 429 ? 429 : 502, headers: NO_STORE },
      )
    }

    const result = skillsSearchResponseSchema.safeParse(await response.json())
    if (!result.success) {
      return Response.json({ error: 'invalid_skills_response' }, { status: 502, headers: NO_STORE })
    }

    return Response.json(skillsPage(result.data, query, page), { headers: NO_STORE })
  } catch {
    return Response.json({ error: 'skills_search_unavailable' }, { status: 503, headers: NO_STORE })
  }
}

export const GET = defineRoute<'public', 'none'>(
  {
    route: '/api/skills/search',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
  },
  async ({ request, requestId }) => handleGET(request, requestId),
)
