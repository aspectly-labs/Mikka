import { z } from 'zod'
import { DEFAULT_MAX_BODY_BYTES, defineRoute } from '@/lib/primitives/define-route'
import { branchThreadFromAnchor } from '@/lib/threads/branch'
import { foremanModel, threadBranchAnchor } from '@/lib/threads/foreman-input'
import { respondThreadCreateAction, threadIdempotencyKeySchema } from '@/lib/threads/route-action'

export const maxDuration = 60

const bodySchema = z.strictObject({
  anchor: threadBranchAnchor,
  message: z.string().trim().min(1).max(10_000),
  foremanModel: foremanModel.optional(),
  idempotencyKey: threadIdempotencyKeySchema,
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
  ctx => respondThreadCreateAction(ctx, (threadId, idempotencyKey) =>
    branchThreadFromAnchor(ctx.user, threadId, { ...ctx.body, idempotencyKey }),
  ),
)
