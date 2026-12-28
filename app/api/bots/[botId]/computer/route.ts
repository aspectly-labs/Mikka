import { computerRoute } from '@/lib/computer/route'
import { defineRoute } from '@/lib/primitives/define-route'

export const maxDuration = 300

export const GET = defineRoute<'session', 'member', { botId: string }>(
  {
    auth: 'session',
    origin: 'any',
    workspace: 'member',
  },
  ({ request, params, user, workspace }) => computerRoute({ userId: user.id, workspaceId: workspace.id }, request, params.botId),
)
