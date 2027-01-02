import { z } from 'zod'
import { loadWorkspaceContext } from '@/lib/workspace-access'
import { pool } from '@/lib/db'
import { workspacePool } from '@/lib/workspace-db'
import { discoverRunWorktree } from '@/lib/coding-workspace/identity'
import { workspaceSessionStillValid } from '@/lib/http-security'
import { runWorkspaceFailure, runWorkspaceHeaders as headers } from '@/lib/coding-workspace/http'
import { defineRoute } from '@/lib/primitives/define-route'

const workspaceId = ({ request }: { request: Request }) => new URL(request.url).searchParams.get('workspaceId')

export const GET = defineRoute<'session', 'pat-scoped', { runId: string }>(
  {
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    workspaceId,
    freshSession: true,
    onWorkspaceError: () => Response.json({ ok: false, code: 'workspace_not_found' }, { status: 404, headers }),
  },
  async ({ request, params, session, user }) => {
    try {
      const runId = z.uuid().parse(params.runId)
      const search = new URL(request.url).searchParams
      const repoId = search.has('repoId') ? z.uuid().parse(search.get('repoId')) : undefined
      const repositoryKey = search.has('repositoryKey') ? z.string().min(1).max(4000).parse(search.get('repositoryKey')) : undefined
      const workspace = await loadWorkspaceContext(search.get('workspaceId') ?? undefined, user)
      const { identity } = await discoverRunWorktree(pool, workspacePool, { userId: user.id, workspaceId: workspace.workspace.id }, runId, { repoId, repositoryKey })
      if (!await workspaceSessionStillValid(request, session)) return Response.json({ ok: false, code: 'authRequired' }, { status: 401, headers })
      return Response.json({ ok: true, identity }, { headers })
    } catch (error) {
      return runWorkspaceFailure(error)
    }
  },
)
