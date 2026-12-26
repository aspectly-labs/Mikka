import { z } from 'zod'
import { json } from '@/lib/mobile-api'
import { reactionsFor, visibleReactableMessages, REACTIONS, setReaction } from '@/lib/reactions'
import { messagesOutsideToken } from '@/lib/tokens/scope'
import { defineRoute } from '@/lib/primitives/define-route'

const input = z.object({ messageId: z.uuid(), emoji: z.enum(REACTIONS).nullable() }).strict()

/**
 * `GET /api/mobile/reactions?ids=<id>,<id>`: reactions on up to 100 group-chat
 * or Bot-chat messages. Only messages this person may currently access count;
 * others read as having none.
 */
export const GET = defineRoute(
  {
    route: '/api/mobile/reactions',
    auth: 'mobile-or-session',
    origin: 'any',
    workspace: 'pat-scoped',
  },
  async ({ request, user }) => {
    const ids = z.array(z.uuid()).max(100).safeParse((new URL(request.url).searchParams.get('ids') ?? '').split(',').filter(Boolean))
    if (!ids.success) return json({ error: 'invalidIds' }, 400)
    const outside = await messagesOutsideToken(user, ids.data)
    return json({ reactions: await reactionsFor(user.id, await visibleReactableMessages(user.id, ids.data.filter(id => !outside.has(id)))) })
  },
)

/**
 * `POST /api/mobile/reactions` with `{ messageId, emoji }`: the person's reaction to a message,
 * or none (`emoji: null`). Returns `{ ok: true, messageId, reactions }` with the updated counts.
 */
export const POST = defineRoute(
  {
    route: '/api/mobile/reactions',
    auth: 'mobile-or-session',
    origin: 'native-mobile-allowed',
    workspace: 'pat-scoped',
    write: true,
    bodySchema: input,
  },
  async ({ body, user }) => {
    if ((await messagesOutsideToken(user, [body.messageId])).size || !await setReaction(user.id, body.messageId, body.emoji)) return json({ error: 'notFound' }, 404)
    const updated = await reactionsFor(user.id, [body.messageId])
    return json({ ok: true, messageId: body.messageId, reactions: updated[body.messageId] ?? [] })
  },
)
