import { RouteResponse } from '@/lib/server-runtime/server'
import { verifyRunToken, workerRun } from '@/lib/mcp/worker'
import { personalMailboxEnabled, personalWorkerMailbox } from '@/lib/personal-mailbox-runtime'
import { withMailboxDiagnostics } from '@/lib/mailbox-diagnostics'

export async function POST(request: Request) {
  if (!personalMailboxEnabled()) return RouteResponse.json({ error: 'personal_mailbox_unavailable' }, { status: 503 })
  const token = request.headers.get('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1]
  const auth = await verifyRunToken(request, token)
  if (!auth) return RouteResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const run = workerRun(auth)
  const result = await withMailboxDiagnostics(run.id, request.signal, async () => {
    let payload: unknown
    try { payload = await request.json() }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; return { status: 400, body: { error: 'Invalid mailbox request' } } }
    return personalWorkerMailbox(run.userId, run.id, payload, auth.token, request.signal)
  })
  return RouteResponse.json(result.body, { status: result.status, headers: { 'Cache-Control': 'private, no-store' } })
}
