import { z } from 'zod'
import { DEFAULT_MAX_BODY_BYTES, defineRoute } from '@/lib/primitives/define-route'
import { askSideQuestion } from '@/lib/thread-lifecycle'
import { respondThreadCreateAction, threadIdempotencyKeySchema } from '@/lib/threads/route-action'

export const maxDuration = 60

const bodySchema = z.strictObject({
  messageId: z.uuid().nullish(),
  question: z.string().trim().min(1).max(10_000),
  idempotencyKey: threadIdempotencyKeySchema,
})

export const POST = defineRoute<'session', 'pat-scoped', { runId: string }, unknown, z.infer<typeof bodySchema>, 'optional'>(
  {
    route: '/api/threads/[runId]/side-threads',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    idempotency: 'optional',
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    bodySchema,
  },
  ctx => respondThreadCreateAction(ctx, (threadId, idempotencyKey) =>
    askSideQuestion(ctx.user, threadId, { ...ctx.body, idempotencyKey }),
  ),
)
