import { defineRoute } from '@/lib/primitives/define-route'
import { importAgentHistoryForUser, parseAgentHistoryImport } from '@/lib/agent-history-import'

const headers = { 'Cache-Control': 'private, no-store' }
const MAX_BODY = 2 * 1024 * 1024

async function readLimitedBody(request: Request): Promise<{ status: 'ok'; text: string } | { status: 'too_large' }> {
  if (!request.body) {
    const text = await request.text()
    return text.length <= MAX_BODY ? { status: 'ok', text } : { status: 'too_large' }
  }
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  const parts: string[] = []
  let bytes = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > MAX_BODY) {
      await reader.cancel().catch(() => {
        // boundary-fallback: best-effort stream cancel after transcript exceeds MAX_BODY before returning 413
      })
      return { status: 'too_large' }
    }
    parts.push(decoder.decode(value, { stream: true }))
  }
  parts.push(decoder.decode())
  return { status: 'ok', text: parts.join('') }
}

export const POST = defineRoute(
  {
    route: '/api/agent-history/import',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'member',
    write: true,
  },
  async ({ request, user, workspace }) => {
    const length = Number(request.headers.get('content-length') ?? 0)
    if (length > MAX_BODY) return Response.json({ error: 'transcriptTooLarge' }, { status: 413, headers })
    const body = await readLimitedBody(request).catch(() => ({ status: 'too_large' as const }))
    if (body.status === 'too_large') return Response.json({ error: 'transcriptTooLarge' }, { status: 413, headers })
    let json: unknown = null
    try { json = JSON.parse(body.text) } catch { json = null }
    const transcript = parseAgentHistoryImport(json)
    if (!transcript) return Response.json({ error: 'invalidTranscript' }, { status: 400, headers })
    const imported = await importAgentHistoryForUser(user.id, workspace.id, transcript)
    return Response.json({ status: 'ok', ...imported }, { headers })
  },
)
