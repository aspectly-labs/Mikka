import { z } from 'zod'
import { json, unauthorized } from '@/lib/mobile-api'
import { pushSession, removePushBinding } from '@/lib/mobile-push-session'
import { defineRoute } from '@/lib/primitives/define-route'

export const DELETE = defineRoute<'human-session-only', 'none', { id: string }>(
  {
    route: '/api/mobile/push-tokens/[id]',
    auth: 'human-session-only',
    onAuthFailure: unauthorized,
    origin: 'native-mobile-allowed',
    workspace: 'none',
    write: true,
    freshSession: true,
  },
  ({ session, params }) => {
    const viewer = pushSession(session)
    if (!viewer) return unauthorized()
    if (!z.uuid().safeParse(params.id).success) return json({ error: 'invalidRequest' }, 400)
    return removePushBinding(viewer, { id: params.id })
  },
)
