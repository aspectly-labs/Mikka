import { z } from 'zod'
import { attentionBudgets, setAttentionEnabled } from '@/lib/attention/store'
import { afterJob } from '@/lib/background'
import { wakeCoordinator } from '@/lib/coordinator/wake'
import { defineRoute, routeError, routeJson } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

const attentionUpdateSchema = z.object({ enabled: z.boolean() }).strict()
type AttentionUpdateBody = z.infer<typeof attentionUpdateSchema>

/** Whether the Coordinator is handed matters from connected apps (R-20), and both budgets as they stand. */
export const GET = defineRoute<'session', 'pat-scoped'>(
  {
    route: '/api/coordinator/attention',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
  },
  async ({ request, user, requestId }) => {
    const firstQueryKey = new URL(request.url).searchParams.keys().next().value
    if (firstQueryKey !== undefined) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: firstQueryKey })
    }
    try {
      return routeJson(await attentionBudgets(user.id), 200)
    } catch {
      return routeError(toMikkaErrorContract('UPSTREAM_UNAVAILABLE', { status: 503 }), { requestId })
    }
  },
)

/** The person's off switch. Naturally idempotent boolean PUT; off settles what waits as quiet while 建议 keeps filling. */
export const PUT = defineRoute<'session', 'pat-scoped', Record<string, string>, unknown, AttentionUpdateBody, 'optional'>(
  {
    route: '/api/coordinator/attention',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    write: true,
    idempotency: 'optional',
    maxBodyBytes: 4_096,
    bodySchema: attentionUpdateSchema,
  },
  async ({ request, user, body, requestId }) => {
    if (request.headers.get('origin') !== new URL(request.url).origin) {
      return routeError(toMikkaErrorContract('WORKSPACE_ACCESS_DENIED'), { requestId })
    }
    const firstQueryKey = new URL(request.url).searchParams.keys().next().value
    if (firstQueryKey !== undefined) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: firstQueryKey })
    }
    try {
      await setAttentionEnabled(user.id, body.enabled)
      if (body.enabled) afterJob('after:coordinator-wake', () => wakeCoordinator(user.id))
      return routeJson(await attentionBudgets(user.id), 200)
    } catch {
      return routeError(toMikkaErrorContract('UPSTREAM_UNAVAILABLE', { status: 503 }), { requestId })
    }
  },
)
