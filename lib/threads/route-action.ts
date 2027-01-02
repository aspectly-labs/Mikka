import 'server-only'
import { z } from 'zod'
import { ActionFailureError } from '../action-error'
import { routeError, routeJson } from '../primitives/define-route'
import { toMikkaErrorContract } from '../primitives/error-contract'

export const threadIdempotencyKeySchema = z.string().trim().min(1).max(128).optional()

export async function respondThreadCreateAction<T>(
  ctx: {
    request: Request
    params: { runId: string }
    body: { idempotencyKey?: string }
    requestId: string
    idempotencyKey?: string
  },
  execute: (threadId: string, idempotencyKey: string | undefined) => Promise<T | null>,
): Promise<Response> {
  if (ctx.request.headers.get('origin') !== new URL(ctx.request.url).origin) {
    return routeError(toMikkaErrorContract('INVALID_ORIGIN'), { requestId: ctx.requestId })
  }
  if (
    !z.uuid().safeParse(ctx.params.runId).success ||
    !threadIdempotencyKeySchema.safeParse(ctx.idempotencyKey).success ||
    (ctx.idempotencyKey && ctx.body.idempotencyKey && ctx.idempotencyKey !== ctx.body.idempotencyKey)
  ) {
    return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId: ctx.requestId })
  }
  try {
    const receipt = await execute(ctx.params.runId, ctx.idempotencyKey ?? ctx.body.idempotencyKey)
    return receipt
      ? routeJson(receipt, 201)
      : routeError(toMikkaErrorContract('RESOURCE_NOT_FOUND'), { requestId: ctx.requestId })
  } catch (error) {
    if (!(error instanceof ActionFailureError)) throw error
    const code =
      error.code === 'botEnvironmentUnavailable' || error.code === 'projectEnvironmentUnavailable'
        ? 'RESOURCE_CONFLICT'
        : error.code === 'projectRepositoryDenied'
          ? 'WORKSPACE_ACCESS_DENIED'
          : error.code
    return routeError(toMikkaErrorContract(code), { requestId: ctx.requestId })
  }
}
