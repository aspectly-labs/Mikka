import { accountApi, interopBody } from '@/lib/interop/http'
import { InteropError } from '@/lib/interop/errors'
import { stopInteropThread } from '@/lib/interop/stop-thread'
import { DEFAULT_MAX_BODY_BYTES, defineRoute } from '@/lib/primitives/define-route'

async function assertEmptyOrObjectBody(request: Request): Promise<void> {
  if (!request.body) return
  const text = await request.text()
  if (!text.trim()) return
  const body = await interopBody(new Request(request.url, { method: 'POST', body: text }))
  if (Object.keys(body).length > 0) throw new InteropError('interop_invalid_request')
}

/** Stop an active Foreman turn or Worker run on an owned Thread (idempotent when already idle). */
export const POST = defineRoute<'public', 'none', { runId: string }, unknown, undefined, 'optional'>(
  {
    route: '/api/v1/threads/[runId]/stop',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    idempotency: 'optional',
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
  },
  async ({ request, params: { runId } }) =>
    accountApi(request, 'threads:write', async manager => {
      await assertEmptyOrObjectBody(request)
      return stopInteropThread({ kind: 'account', ...manager }, runId)
    }),
)
