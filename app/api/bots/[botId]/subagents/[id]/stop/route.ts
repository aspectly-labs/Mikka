import { subagentRoute } from '@/lib/cloud-computer/route'
import { defineRoute } from '@/lib/primitives/define-route'

export const POST = defineRoute<'session', 'member', { botId: string; id: string }, unknown, undefined, 'optional'>(
  {
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'member',
    idempotency: 'optional',
  },
  context => subagentRoute(context, 'stop'),
)
