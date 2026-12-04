import { defineRoute } from '@/lib/primitives/define-route'
import { importAgentHistoryForUser, parseAgentHistoryImport } from '@/lib/agent-history-import'

const headers = { 'Cache-Control': 'private, no-store' }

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
    if (length > 2 * 1024 * 1024) return Response.json({ error: 'transcriptTooLarge' }, { status: 413, headers })
    const transcript = parseAgentHistoryImport(await request.json().catch(() => null))
    if (!transcript) return Response.json({ error: 'invalidTranscript' }, { status: 400, headers })
    const imported = await importAgentHistoryForUser(user.id, workspace.id, transcript)
    return Response.json(imported, { headers })
  },
)
