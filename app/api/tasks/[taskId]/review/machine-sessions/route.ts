import { ReviewAuthorityError } from '@/lib/coding-workspace/review-authority'
import { withTaskReviewAuthority } from '@/lib/coding-workspace/http'
import { listReviewSessions } from '@/lib/coding-workspace/review-sessions'
import { defineRoute } from '@/lib/primitives/define-route'

export const maxDuration = 30

const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }
const json = (body: unknown, status = 200) => Response.json(body, { status, headers })

export const GET = defineRoute<'public','none',{ taskId: string }>(
  {
    route: '/api/tasks/[taskId]/review/machine-sessions',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
  },
  async ({ request, params: { taskId } }) => {
    try {
      return await withTaskReviewAuthority(request, taskId, async (authority, client) => {
        if (new URL(request.url).search) return json({ error: 'invalid_request' }, 400)
        if (authority.machineKind !== 'cloud') return json({ error: 'workspace_unsupported' }, 422)
        return json({ runId: authority.runId, sessions: await listReviewSessions(authority, client) })
      })
    } catch (error) {
      if (error instanceof ReviewAuthorityError) return json({ error: error.code }, error.status)
      throw error
    }
  },
)
