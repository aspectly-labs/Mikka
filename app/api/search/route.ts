import { RouteResponse } from '@/lib/server-runtime/server'
import { workspaceSessionStillValid } from '@/lib/http-security'
import { WorkspaceError } from '@/lib/workspace-error'
import { actAs } from '@/lib/acting-user'
import { SearchInputError } from '@/lib/issue-search'
import { parseInput, UnsupportedSourceError } from '@/lib/federated-search/input'
import { readSearchPage, SearchAccessError } from '@/lib/federated-search/store'
import { unsupportedSources } from '@/lib/federated-search/types'
import { defineRoute } from '@/lib/primitives/define-route'

const headers = { 'Cache-Control': 'private, no-store', Vary: 'Cookie, Authorization' }
const authRequired = () => RouteResponse.json({ error: 'authRequired' }, { status: 401, headers })
const denied = () => RouteResponse.json({ error: 'searchAccessDenied' }, { status: 403, headers })
const failed = () => RouteResponse.json({ error: 'searchFailed' }, { status: 500, headers })

/** Site-only read adapter. Consumers fetch one independent page per source. */
export const GET = defineRoute({
  route: '/api/search',
  auth: 'session',
  origin: 'any',
  workspace: 'pat-scoped',
  freshSession: true,
  disableRefresh: true,
  onAuthFailure: authRequired,
  onAuthError: failed,
  onWorkspaceError: denied,
}, async ({ request, session, user, assertWorkspaceAllowed }) => {
  try {
    const input = parseInput(new URL(request.url).searchParams, user.id)
    if (input.workspaceId) assertWorkspaceAllowed(input.workspaceId)
    // Inside actAs, a workspace token's scope reaches the task visibility check.
    const read = await actAs(user, () => readSearchPage(user.id, input))
    if (!await workspaceSessionStillValid(request, session)) return authRequired()
    return RouteResponse.json(await actAs(user, () => read.revalidate()), { headers })
  } catch (error) {
    if (error instanceof SearchInputError) return RouteResponse.json({ error: error.code }, { status: 400, headers })
    if (error instanceof UnsupportedSourceError) return RouteResponse.json({ error: 'searchSourceUnsupported', sources: unsupportedSources }, { status: 422, headers })
    if (error instanceof SearchAccessError || error instanceof WorkspaceError) return denied()
    // Never log queries, result metadata or database errors containing bound values.
    console.error('Site search failed')
    return failed()
  }
})
