import { respondGroup } from '@/lib/group-conversations-route'
import { DEFAULT_MAX_BODY_BYTES, defineRoute } from '@/lib/primitives/define-route'
export const maxDuration = 300

export const GET = defineRoute<'session', 'pat-scoped', { id: string }>(
  {
    route: '/api/conversations/[id]/messages',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
  },
  ({ request, params }) => respondGroup(request, 'messages', params.id),
)

export const POST = defineRoute<'session', 'pat-scoped', { id: string }, unknown, undefined, 'optional'>(
  {
    route: '/api/conversations/[id]/messages',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    write: true,
    idempotency: 'optional',
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
  },
  ({ request, params, idempotencyKey }) => respondGroup(request, 'messages', params.id, idempotencyKey),
)
