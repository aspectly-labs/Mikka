import { z } from 'zod'
import { pool } from '@/lib/db'
import { forbiddenOrigin, json, unauthorized, writeAllowed } from '@/lib/mobile-api'
import { pushSession, removePushBinding, withPushSession } from '@/lib/mobile-push-session'
import { defineRoute } from '@/lib/primitives/define-route'

const changes = z.object({ label: z.string().trim().min(1).max(80) }).strict()

export const PATCH = defineRoute<'mobile-or-session', 'none', { id: string }>(
  { route: '/api/mobile/push-tokens/[id]', auth: 'mobile-or-session', origin: 'native-mobile-allowed', workspace: 'none', write: true, freshSession: true },
  async ({ request, params }) => {
    const session = await pushSession(request)
    if (!session) return unauthorized()
    if (!writeAllowed(request)) return forbiddenOrigin()
    if (!z.uuid().safeParse(params.id).success) return json({ error: 'invalidRequest' }, 400)
    let raw: unknown
    try {
      raw = await request.json()
    } catch {
      return json({ error: 'invalidRequest' }, 400)
    }
    const parsed = changes.safeParse(raw)
    if (!parsed.success) return json({ error: 'invalidRequest' }, 400)
    return withPushSession(session, async () => {
      const { rows } = await pool.query<{ id: string; label: string }>(
        `UPDATE mobile_push_tokens
            SET label = $4, "updatedAt" = CASE WHEN label IS DISTINCT FROM $4 THEN clock_timestamp() ELSE "updatedAt" END
          WHERE id = $1 AND "userId" = $2 AND "sessionId" = $3
          RETURNING id, label`,
        [params.id, session.userId, session.sessionId, parsed.data.label])
      return rows[0] ? json(rows[0]) : json({ error: 'installationUnavailable' }, 404)
    })
  },
)

export const DELETE = defineRoute<'mobile-or-session', 'none', { id: string }>(
  { route: '/api/mobile/push-tokens/[id]', auth: 'mobile-or-session', origin: 'native-mobile-allowed', workspace: 'none', write: true, freshSession: true },
  async ({ request, params }) => {
    const session = await pushSession(request)
    if (!session) return unauthorized()
    if (!writeAllowed(request)) return forbiddenOrigin()
    if (!z.uuid().safeParse(params.id).success) return json({ error: 'invalidRequest' }, 400)
    return removePushBinding(session, { id: params.id })
  },
)
