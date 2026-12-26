import { subagentRoute } from '@/lib/cloud-computer/route'
import { defineRoute } from '@/lib/primitives/define-route'

export const POST = defineRoute<'session', 'pat-scoped', { botId: string; id: string }, unknown, undefined, 'optional'>(
  {
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    write: true,
    idempotency: 'optional',
  },
  ({ request, params }) => subagentRoute(request, params.botId, params.id, 'stop'),
)
