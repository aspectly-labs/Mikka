import { subagentRoute } from '@/lib/cloud-computer/route'
import { DEFAULT_MAX_BODY_BYTES, defineRoute } from '@/lib/primitives/define-route'

export const POST = defineRoute<'session', 'pat-scoped', { botId: string }, unknown, undefined, 'optional'>(
  {
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    write: true,
    idempotency: 'optional',
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
  },
  ({ request, params, idempotencyKey }) => subagentRoute(request, params.botId, undefined, undefined, idempotencyKey),
)
