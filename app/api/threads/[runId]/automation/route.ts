import { RouteResponse } from '@/lib/server-runtime/server'
import { z } from 'zod'
import { DEFAULT_MAX_BODY_BYTES, defineRoute } from '@/lib/primitives/define-route'
import { threadToAutomation } from '@/lib/thread-lifecycle'
import { ScheduleError } from '@/lib/schedules/contract'

export const maxDuration = 60

const bodySchema = z.object({
  definition: z.record(z.string(), z.unknown()),
}).strict()

export const POST = defineRoute<'session', 'pat-scoped', { runId: string }, unknown, z.infer<typeof bodySchema>, 'optional'>(
  {
    route: '/api/threads/[runId]/automation',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    write: true,
    idempotency: 'optional',
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    bodySchema,
  },
  async ({ request, params, user, body, idempotencyKey }) => {
    const respond = (payload: unknown, status: number) => RouteResponse.json(payload, { status, headers: { 'Cache-Control': 'private, no-store' } })
    try {
      if (request.headers.get('origin') !== new URL(request.url).origin) return respond({ error: 'Invalid origin' }, 403)
      const runId = z.uuid().parse(params.runId)
      const result = await threadToAutomation(user, runId, body.definition, idempotencyKey)
      if (result === 'forbidden') return respond({ error: 'scheduleRejected' }, 403)
      if (!result) return respond({ error: 'threadNotFound' }, 404)
      return respond(result, 201)
    } catch (error) {
      if (error instanceof ScheduleError) return respond({ error: error.message }, error.status)
      if (error instanceof z.ZodError) return respond({ error: 'Invalid request' }, 400)
      return respond({ error: 'Thread automation unavailable' }, 503)
    }
  },
)
