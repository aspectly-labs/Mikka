import { z } from 'zod'
import { pool } from '@/lib/db'
import { pushSession, removePushBinding, withPushSession } from '@/lib/mobile-push-session'
import { json, unauthorized } from '@/lib/mobile-api'
import { defineRoute } from '@/lib/primitives/define-route'

/** Existing subscriptions can be inspected and revoked until their sessions expire. */
export const GET = defineRoute(
  {
    route: '/api/mobile/push-tokens',
    auth: 'human-session-only',
    onAuthFailure: unauthorized,
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ session }) => {
    const viewer = pushSession(session)
    if (!viewer) return unauthorized()
    return withPushSession(viewer, async () => {
      const { rows } = await pool.query(
        `SELECT binding.id, binding.platform, binding."deviceName", binding.label, binding."updatedAt",
                binding."sessionId" = $2 AS "currentSession"
           FROM mobile_push_tokens AS binding
           JOIN "session" AS active ON active.id = binding."sessionId" AND active."userId" = binding."userId"
          WHERE binding."userId" = $1 AND active."expiresAt" > clock_timestamp()
          ORDER BY binding."updatedAt" DESC, binding.id`,
        [viewer.userId, viewer.sessionId])
      return json({ installations: rows })
    })
  },
)

const unsubscribe = z.strictObject({ token: z.string().regex(/^(?:Exponent|Expo)PushToken\[[A-Za-z0-9_-]{10,200}\]$/) })

/** An old sign-out must not remove a token rebound to a newer session. */
export const DELETE = defineRoute(
  {
    route: '/api/mobile/push-tokens',
    auth: 'human-session-only',
    onAuthFailure: unauthorized,
    origin: 'native-mobile-allowed',
    workspace: 'none',
    write: true,
    freshSession: true,
    maxBodyBytes: 1024,
    bodySchema: unsubscribe,
  },
  ({ session, body }) => {
    const viewer = pushSession(session)
    return viewer ? removePushBinding(viewer, body) : unauthorized()
  },
)
