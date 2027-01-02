import { z } from 'zod'
import { ActionFailureError } from '@/lib/action-error'
import { DEFAULT_MAX_BODY_BYTES, defineRoute, routeError, routeJson } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
import { branchThreadFromAnchor } from '@/lib/threads/branch'
import { foremanModel, threadBranchAnchor } from '@/lib/threads/foreman-input'

export const maxDuration = 60

const bodySchema = z.strictObject({
  anchor: threadBranchAnchor,
  message: z.string().trim().min(1).max(10_000),
  foremanModel: foremanModel.optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})

export const POST = defineRoute<'session', 'pat-scoped', { runId: string }, unknown, z.infer<typeof bodySchema>, 'optional'>(
  {
    route: '/api/threads/[runId]/branch',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    idempotency: 'optional',
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    bodySchema,
  },
  async ({ request, params, user, body, requestId, idempotencyKey }) => {
    if (request.headers.get('origin') !== new URL(request.url).origin)
      return routeError(toMikkaErrorContract('INVALID_ORIGIN'), { requestId })
    if (!z.uuid().safeParse(params.runId).success || !bodySchema.shape.idempotencyKey.safeParse(idempotencyKey).success ||
        (idempotencyKey && body.idempotencyKey && idempotencyKey !== body.idempotencyKey))
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId })
    try {
      const receipt = await branchThreadFromAnchor(user, params.runId, {
        ...body,
        idempotencyKey: idempotencyKey ?? body.idempotencyKey,
      })
      return receipt ? routeJson(receipt, 201) : routeError(toMikkaErrorContract('RESOURCE_NOT_FOUND'), { requestId })
    } catch (error) {
      if (!(error instanceof ActionFailureError)) throw error
      const code = error.code === 'botEnvironmentUnavailable' || error.code === 'projectEnvironmentUnavailable'
        ? 'RESOURCE_CONFLICT'
        : error.code === 'projectRepositoryDenied'
          ? 'WORKSPACE_ACCESS_DENIED'
          : error.code
      return routeError(toMikkaErrorContract(code), { requestId })
    }
  },
)
