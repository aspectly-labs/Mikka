import { computerRoute, computerUnavailable } from '@/lib/computer/route'
import { DEFAULT_MAX_BODY_BYTES, defineRoute } from '@/lib/primitives/define-route'

export const maxDuration = 300

export const POST = defineRoute<'session', 'member', { botId: string }>(
  {
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'member',
    freshSession: true,
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    onAuthError: computerUnavailable,
  },
  ({ request, params, user, workspace }) => computerRoute({ userId: user.id, workspaceId: workspace.id }, request, params.botId, 'viewer'),
)
