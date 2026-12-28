import { computerRoute, computerUnavailable } from '@/lib/computer/route'
import { defineRoute } from '@/lib/primitives/define-route'

export const maxDuration = 300

export const POST = defineRoute<'session', 'member', { botId: string }>(
  {
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'member',
    onAuthError: computerUnavailable,
  },
  ({ request, params, user, workspace }) => computerRoute({ userId: user.id, workspaceId: workspace.id }, request, params.botId, 'handback'),
)
