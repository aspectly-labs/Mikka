import { ActionFailureError } from '@/lib/action-error'
import { WorkspaceError } from '@/lib/workspace-error'
import { withTaskWorkspace } from '@/lib/task-workspace'
import { defineRoute, readBoundedBodyBytes } from '@/lib/primitives/define-route'
import { importAgentHistoryForUser, parseAgentHistoryImport } from '@/lib/agent-history-import'

const headers = { 'Cache-Control': 'private, no-store' }
const MAX_BODY = 2 * 1024 * 1024

export const POST = defineRoute(
  {
    route: '/api/agent-history/import',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'member',
    write: true,
  },
  async ({ request, user, workspace }) => {
    const body = await readBoundedBodyBytes(request, MAX_BODY)
    if (!body.ok) return Response.json({ error: 'transcriptTooLarge' }, { status: 413, headers })
    let json: unknown
    try { json = JSON.parse(new TextDecoder().decode(body.bytes ?? undefined)) } catch { json = null }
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
