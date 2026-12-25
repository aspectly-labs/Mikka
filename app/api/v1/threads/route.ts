import { accountApi, interopApi, interopBody, limitParam, param } from '@/lib/interop/http'
import { createDirectThread, extractCreateThreadInput } from '@/lib/interop/create-thread'
import { listThreads } from '@/lib/interop/threads'
import { DEFAULT_MAX_BODY_BYTES, IDEMPOTENCY_KEY_HEADER, defineRoute } from '@/lib/primitives/define-route'

/** Threads in the credential's Workspace it may read (decision 2026-11-19-2200). */
const handleGET = (request: Request) => interopApi(request, 'threads:read', async principal =>
  ({ threads: await listThreads(principal, { issueId: param(request, 'issueId'), limit: limitParam(request) }) }))

/** Create and dispatch a direct Thread from a message without a mandatory Task (#4072 / #4066). */
const handlePOST = (request: Request, idempotencyKey?: string) => accountApi(request, 'threads:write', async manager => {
  const body = await interopBody(request)
  const input = extractCreateThreadInput(body, idempotencyKey ?? request.headers.get(IDEMPOTENCY_KEY_HEADER))
  return createDirectThread({ kind: 'account', ...manager }, input)
}, 202)

export const GET = defineRoute(
  {
    route: '/api/v1/threads',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
  },
  async ({ request }) => handleGET(request),
)

export const POST = defineRoute(
  {
    route: '/api/v1/threads',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    idempotency: 'optional',
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
  },
  async ({ request, idempotencyKey }) => handlePOST(request, idempotencyKey),
)
