import { agentProfileHandler } from '@/lib/factory/agent-profile-server'
import { defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute<'session', 'none', { profileId: string }>(
  {
    route: '/api/factory/agent-profiles/[profileId]',
    auth: 'session',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params, session }) => agentProfileHandler(request, params.profileId, session),
)
