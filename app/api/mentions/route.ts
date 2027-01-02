import { RouteResponse } from '@/lib/server-runtime/server'
import { actAs } from '@/lib/acting-user'
import { SearchInputError } from '@/lib/issue-search'
import { parseInput, UnsupportedSourceError } from '@/lib/federated-search/input'
import { readSearchPage, SearchAccessError } from '@/lib/federated-search/store'
import { pool } from '@/lib/db'
import { WorkspaceError } from '@/lib/workspace-error'
import { workspaceIdQuery } from '@/lib/workspace-selection'
import { defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

export const maxDuration = 30
const headers = { 'Cache-Control': 'private, no-store', Vary: 'Cookie, Authorization' }

/** #2941 item 1: one mention search for every reference type. `type=task`
 * reuses the site-search store; the other types are owner/workspace-scoped
 * reads shaped like a picker page. */
export const GET = defineRoute({
  route: '/api/mentions',
  auth: 'session',
  origin: 'any',
  workspace: 'member',
  freshSession: true,
  disableRefresh: true,
  workspaceId: input => {
    const workspaceId = workspaceIdQuery(input)
    if (!workspaceId) throw new WorkspaceError('workspaceAccessDenied')
    return workspaceId
  },
  onAuthFailure: () => RouteResponse.json({ error: 'authRequired' }, { status: 401, headers }),
  onAuthError: () => RouteResponse.json({ error: 'searchFailed' }, { status: 500, headers }),
  onWorkspaceError: () => RouteResponse.json({ error: 'searchAccessDenied' }, { status: 403, headers }),
}, async ({ request, requestId, user, workspace: { id: workspaceId } }) => {
  try {
    const params = new URL(request.url).searchParams
    const type = params.get('type')
    const q = (params.get('q') ?? '').trim()
    const like = `%${q.replace(/[%_\\]/g, c => `\\${c}`)}%`

    if (type === 'task') {
      const input = parseInput(new URLSearchParams({ source: 'tasks', q, workspaceId }), user.id)
      const read = await actAs(user, () => readSearchPage(user.id, input))
      const page = await actAs(user, () => read.revalidate())
      return RouteResponse.json({ type, items: page.items.map(item => ({ type: 'task', id: item.id, title: item.title, detail: item.type === 'task' ? `${item.identifier ?? ''} ${item.status}`.trim() : null })) }, { headers })
    }
    if (type === 'bot') {
      const { rows } = await pool.query<{ id: string; name: string; publicRole: string }>(
        `SELECT id,name,"publicRole" FROM bots WHERE "workspaceId"=$1 AND "archivedAt" IS NULL AND ($2='' OR name ILIKE $3 ESCAPE '\\' OR alias ILIKE $3 ESCAPE '\\') ORDER BY name LIMIT 20`,
        [workspaceId, q, like])
      return RouteResponse.json({ type, items: rows.map(r => ({ type: 'bot', id: r.id, title: r.name, detail: r.publicRole || null })) }, { headers })
    }
    if (type === 'thread') {
      const { searchThreadMentions } = await import('@/lib/conversation-directory')
      const items = await searchThreadMentions(pool, user.id, workspaceId, q)
      return RouteResponse.json({ type, items }, { headers })
    }
    if (type === 'pr') {
      const { rows } = await pool.query<{ url: string; title: string | null; state: string | null }>(
        `SELECT p."pullRequest"->>'url' AS url,p."pullRequest"->>'title' AS title,p."pullRequest"->>'state' AS state
          FROM run_publications p JOIN issues i ON i.id=p."issueId" WHERE p."userId"=$1 AND i."workspaceId"=$2 AND p."pullRequest" IS NOT NULL
          AND ($3='' OR p."pullRequest"->>'title' ILIKE $4 ESCAPE '\\' OR p."pullRequest"->>'url' ILIKE $4 ESCAPE '\\')
          ORDER BY p."updatedAt" DESC LIMIT 20`, [user.id, workspaceId, q, like])
      return RouteResponse.json({ type, items: rows.map(r => ({ type: 'pr', id: r.url, title: r.title, detail: r.state })) }, { headers })
    }
    if (type === 'file') {
      const { rows } = await pool.query<{ id: string; files: { path?: string }[]; runId: string }>(
        `SELECT id,files,"runId" FROM coding_workspace_mentions
          WHERE "ownerId"=$1 AND "workspaceId"=$2 AND "expiresAt">clock_timestamp()
          AND ($3='' OR EXISTS (SELECT 1 FROM jsonb_array_elements(files) f WHERE f->>'path' ILIKE $4 ESCAPE '\\'))
          ORDER BY id DESC LIMIT 20`, [user.id, workspaceId, q, like])
      return RouteResponse.json({ type, items: rows.map(r => {
        const idx = q ? Math.max(0, (r.files ?? []).findIndex(f => f.path?.toLowerCase().includes(q.toLowerCase()))) : 0
        return { type: 'file', id: r.id, offset: idx, title: r.files?.[idx]?.path ?? null, detail: `${r.files?.length ?? 0} file${r.files?.length === 1 ? '' : 's'}` }
      }) }, { headers })
    }
    if (type === 'repo_file') {
      const { parseRepoFileMentionQuery, RepoFileMentionError } = await import('@/lib/threads/repo-file-mentions-query')
      try {
        const parsed = parseRepoFileMentionQuery(params)
        if (!('threadId' in parsed) && !parsed.environmentId && !parsed.repositoryKeys?.length && !parsed.repositoryKey) {
          return RouteResponse.json({ type, items: [] }, { headers })
        }
        const { searchReferencedRepositoryFiles } = await import('@/lib/threads/repo-file-mentions')
        const result = await actAs(user, () => searchReferencedRepositoryFiles({ userId: user.id, workspaceId }, parsed))
        return RouteResponse.json({ type, ...result }, { headers })
      } catch (error) {
        if (error instanceof RepoFileMentionError) {
          return routeError(toMikkaErrorContract(error.contractCode), {
            requestId,
            ...(error.param ? { param: error.param } : {}),
            headers,
          })
        }
        throw error
      }
    }
    return RouteResponse.json({ error: 'searchInvalidParam' }, { status: 400, headers })
  } catch (error) {
    if (error instanceof SearchInputError) return RouteResponse.json({ error: error.code }, { status: 400, headers })
    if (error instanceof UnsupportedSourceError) return RouteResponse.json({ error: 'searchSourceUnsupported' }, { status: 422, headers })
    if (error instanceof SearchAccessError) return RouteResponse.json({ error: 'searchAccessDenied' }, { status: 403, headers })
    console.error('Mention search failed')
    return RouteResponse.json({ error: 'searchFailed' }, { status: 500, headers })
  }
})
