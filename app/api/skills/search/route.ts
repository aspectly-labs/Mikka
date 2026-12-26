import { getVercelOidcToken } from '@vercel/oidc'
import { envString } from '@/lib/env/server'

import { SKILLS_MAX_PAGE, SKILLS_PAGE_SIZE, SKILLS_SEARCH_MAX, skillsPage, skillsSearchResponseSchema, skillsUpstreamUrl } from '@/lib/skills-search'
import { defineRoute, routeError, routeJson } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

const NO_STORE = { 'Cache-Control': 'private, no-store' }
const skillsUnauthorized = () => routeJson({ error: 'unauthorized' }, 401, NO_STORE)

async function resolveSkillsSearchToken(): Promise<string> {
  const configured = envString('SKILLS_CATALOG_API_TOKEN') ?? envString('SKILLS_SH_TOKEN')
  if (configured) return configured
  // Security invariant: NEVER forward Cloudflare/AWS STS workload identity JWTs
  // (aud: sts.amazonaws.com) to external third-party https://skills.sh.
  if (envString('CREDENTIAL_RUNTIME')) {
    throw new Error('skills_search_identity_unavailable')
  }
  return getVercelOidcToken()
}

async function handleGET(request: Request, requestId: string) {
  const params = new URL(request.url).searchParams
  const queries = params.getAll('q')
  const pages = params.getAll('page')
  if (queries.length > 1) {
    return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'q' })
  }
  if (pages.length > 1) {
    return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'page' })
  }
  const query = queries[0]?.trim() ?? ''
  const pageParam = pages[0] ?? '0'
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

export const GET = defineRoute<'session', 'none'>(
  {
    route: '/api/skills/search',
    auth: 'session',
    origin: 'any',
    workspace: 'none',
    onAuthFailure: skillsUnauthorized,
  },
  async ({ request, requestId }) => handleGET(request, requestId),
)
