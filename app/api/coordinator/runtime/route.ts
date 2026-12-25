import { defineRoute, routeError, routeJson } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

export const GET = defineRoute<'session', 'pat-scoped'>(
  {
    route: '/api/coordinator/runtime',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
  },
  ({ request, requestId }) => {
    const firstQueryKey = new URL(request.url).searchParams.keys().next().value
    if (firstQueryKey !== undefined) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: firstQueryKey })
    }
    return routeJson({ available: false, runtime: { harness: 'ai_sdk' } }, 200)
  },
)

// Retired selector: refuses mutations fail-closed without ever reading or parsing the body.
export const PUT = defineRoute<'session', 'pat-scoped'>(
  {
    route: '/api/coordinator/runtime',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    write: true,
  },
  ({ request, requestId }) => {
    const firstQueryKey = new URL(request.url).searchParams.keys().next().value
    if (firstQueryKey !== undefined) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: firstQueryKey })
    }
    return routeJson({ error: 'notEnabled' }, 404)
  },
)
