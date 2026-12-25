import { RouteResponse } from '@/lib/server-runtime/server'
import { z } from 'zod'
import { DEFAULT_MAX_BODY_BYTES, defineRoute } from '@/lib/primitives/define-route'
import { ComputerError } from '@/lib/computer/store'
import { FACTORY_OUTCOMES } from '@/lib/factory/contract'
import { spawnThread, ThreadSpawnConflictError } from '@/lib/thread-lifecycle'

export const maxDuration = 60

const idempotencyKeySchema = z.string().trim().min(1).max(128)

const bodySchema = z.object({
  messageId: z.uuid().nullish(),
  question: z.string().trim().min(1).max(4000).optional(),
  outcome: z.enum(FACTORY_OUTCOMES).optional(),
  idempotencyKey: idempotencyKeySchema.optional(),
}).strict()

export const POST = defineRoute<'session', 'pat-scoped', { runId: string }, unknown, z.infer<typeof bodySchema>, 'optional'>(
  {
    route: '/api/threads/[runId]/side-threads',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    write: true,
    idempotency: 'optional',
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    bodySchema,
  },
  async ({ request, params, user, body, idempotencyKey: headerKey }) => {
    const respond = (payload: unknown, status: number) => RouteResponse.json(payload, { status, headers: { 'Cache-Control': 'private, no-store' } })
    try {
      if (request.headers.get('origin') !== new URL(request.url).origin) return respond({ error: 'Invalid origin' }, 403)
      const runId = z.uuid().parse(params.runId)
      // `messageId` anchors the side thread at that message; omitted, the branch is the whole thread (#2924 ＋ menu).
      const parsedHeader = headerKey === undefined ? undefined : idempotencyKeySchema.parse(headerKey)
      if (parsedHeader && body.idempotencyKey && parsedHeader !== body.idempotencyKey) {
        return respond({ error: 'Invalid request' }, 400)
      }
      const idempotencyKey = parsedHeader ?? body.idempotencyKey ?? null
      const run = await spawnThread(user, runId, {
        relation: 'side',
        fromMessageId: body.messageId,
        question: body.question,
        outcome: body.outcome,
        idempotencyKey,
      })
      if (!run) return respond({ error: 'threadNotFound' }, 404)
      return respond({ run }, 201)
    } catch (error) {
      if (error instanceof ThreadSpawnConflictError) return respond({ error: error.code }, 409)
      if (error instanceof ComputerError) return respond({ error: error.message }, error.status)
      if (error instanceof z.ZodError) return respond({ error: 'Invalid request' }, 400)
      return respond({ error: 'Side thread unavailable' }, 503)
    }
  },
)
