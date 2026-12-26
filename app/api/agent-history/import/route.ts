import { boundedBytes } from '@mikka/protocol/bounded-json'
import { ActionFailureError } from '@/lib/action-error'
import { WorkspaceError } from '@/lib/workspace-error'
import { withTaskWorkspace } from '@/lib/task-workspace'
import { defineRoute } from '@/lib/primitives/define-route'
import { importAgentHistoryForUser, parseAgentHistoryImport } from '@/lib/agent-history-import'

const headers = { 'Cache-Control': 'private, no-store' }
const MAX_BODY = 2 * 1024 * 1024

async function readLimitedBody(request: Request): Promise<{ status: 'ok'; text: string } | { status: 'too_large' }> {
  if (!request.body) {
    const text = await request.text()
    return text.length <= MAX_BODY ? { status: 'ok', text } : { status: 'too_large' }
  }
  const bytes = await boundedBytes(request.body, MAX_BODY)
  return bytes ? { status: 'ok', text: new TextDecoder().decode(bytes) } : { status: 'too_large' }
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
    try {
      const imported = await withTaskWorkspace(user, workspace.id, () => importAgentHistoryForUser(user.id, workspace.id, transcript))
      return Response.json({ status: 'ok', ...imported }, { headers })
    } catch (error) {
      if (error instanceof ActionFailureError && error.code === 'workspaceAccessDenied') throw new WorkspaceError(error.code, { cause: error })
      throw error
    }
  },
)
