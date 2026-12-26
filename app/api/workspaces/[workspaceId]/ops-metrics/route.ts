import { governanceResponse, governanceSession } from '@/lib/governance/http'
import { readWorkspaceOpsMetrics } from '@/lib/settings/ops-metrics'
import { defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute<'public', 'none', { workspaceId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/ops-metrics',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { workspaceId } }) => governanceResponse(async () => {
    const session = await governanceSession(request, workspaceId)
    return readWorkspaceOpsMetrics(session.user, workspaceId)
  }),
)
