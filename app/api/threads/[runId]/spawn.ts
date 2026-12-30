import { z } from 'zod'
import { ComputerError } from '@/lib/computer/store'
import { FACTORY_OUTCOMES } from '@/lib/factory/contract'
import { routeJson, type RouteContext } from '@/lib/primitives/define-route'
import { spawnThread, ThreadSpawnConflictError } from '@/lib/thread-lifecycle'

export const spawnFields = {
  outcome: z.enum(FACTORY_OUTCOMES).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
}

export async function spawnResponse(
  { request, params, user, idempotencyKey }: RouteContext<'session', 'pat-scoped', { runId: string }, unknown, unknown, 'optional'>,
  input: Parameters<typeof spawnThread>[2],
) {
  try {
    if (request.headers.get('origin') !== new URL(request.url).origin) return routeJson({ error: 'Invalid origin' }, 403)
    const runId = z.uuid().parse(params.runId)
    const headerKey = spawnFields.idempotencyKey.parse(idempotencyKey)
    if (headerKey && input.idempotencyKey && headerKey !== input.idempotencyKey) {
      return routeJson({ error: 'Invalid request' }, 400)
    }
    const run = await spawnThread(user, runId, { ...input, idempotencyKey: headerKey ?? input.idempotencyKey ?? null })
    if (!run) return routeJson({ error: 'threadNotFound' }, 404)
    return routeJson(run.threadId && !run.id ? run : { run }, 201)
  } catch (error) {
    if (error instanceof ThreadSpawnConflictError) return routeJson({ error: error.code }, 409)
    if (error instanceof ComputerError) return routeJson({ error: error.message }, error.status)
    if (error instanceof z.ZodError) return routeJson({ error: 'Invalid request' }, 400)
    return routeJson({ error: input.relation === 'fork' ? 'Thread fork unavailable' : 'Side thread unavailable' }, 503)
  }
}
