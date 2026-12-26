import { z } from 'zod'
import { DEFAULT_MAX_BODY_BYTES, defineRoute } from '@/lib/primitives/define-route'
import { spawnFields, spawnResponse } from '../spawn'

export const maxDuration = 60

const bodySchema = z.object({
  messageId: z.uuid().nullish(),
  question: z.string().trim().min(1).max(4000).optional(),
  ...spawnFields,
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
  ctx => {
    const { messageId, ...body } = ctx.body
    return spawnResponse(ctx, { relation: 'side', fromMessageId: messageId, ...body })
  },
)
