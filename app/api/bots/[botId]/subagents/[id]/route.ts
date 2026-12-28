import { subagentRoute, browserUnavailable } from '@/lib/cloud-computer/route'
import { defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute<'session', 'member', { botId: string; id: string }>(
  {
    auth: 'session',
    origin: 'any',
    workspace: 'member',
    onAuthError: browserUnavailable,
  },
  context => subagentRoute(context),
)
