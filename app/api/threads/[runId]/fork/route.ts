import { z } from 'zod'
import { DEFAULT_MAX_BODY_BYTES, defineRoute } from '@/lib/primitives/define-route'
import { spawnFields, spawnResponse } from '../spawn'

export const maxDuration = 60

const bodySchema = z.object({
  mode: z.enum(['full', 'summary']).default('full'),
  fromMessageId: z.uuid().nullish(),
  ...spawnFields,
}).strict()

export const POST = defineRoute<'session', 'pat-scoped', { runId: string }, unknown, z.infer<typeof bodySchema>, 'optional'>(
  {
    route: '/api/threads/[runId]/fork',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    write: true,
    idempotency: 'optional',
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    bodySchema,
  },
  ctx => spawnResponse(ctx, { relation: 'fork', ...ctx.body }),
)
