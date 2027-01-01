import { z } from 'zod'
import { loadWorkspaceContext } from '@/lib/workspace-access'
import { pool } from '@/lib/db'
import { workspacePool } from '@/lib/workspace-db'
import { createFileMention, resolveFileMentions, mentionCommand } from '@/lib/coding-workspace/mentions'
import { resolveRunWorktree } from '@/lib/coding-workspace/identity'
import { fileMentionReceipt, submitFileMentions } from '@/lib/coding-workspace/submit'
import { workspaceReadResponse } from '@/lib/coding-workspace/response'
import { assertCredentialSafeChat } from '@/lib/credentials/chat-guard'
import { unavailableReferences } from '@/lib/message-references'
import { ActionFailureError } from '@/lib/action-error'
import { workspaceSessionStillValid } from '@/lib/http-security'
import { workspaceJSON, runWorkspaceFailure, runWorkspaceHeaders as headers } from '@/lib/coding-workspace/http'
import { defineRoute } from '@/lib/primitives/define-route'

export const maxDuration = 30

export const POST = defineRoute<'session', 'pat-scoped', { runId: string }>(
  {
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    freshSession: true,
    onWorkspaceError: () => Response.json({ ok: false, code: 'workspace_not_found' }, { status: 404, headers }),
  },
  async ({ request, params, session, user }) => {
    if (!session.tokenWorkspaceId && request.headers.get('origin') !== new URL(request.url).origin)
      return Response.json({ ok: false, code: 'workspace_not_found' }, { status: 403, headers })
    try {
      const runId = z.uuid().parse(params.runId)
      const input = mentionCommand.parse(await workspaceJSON(request))
      const workspace = await loadWorkspaceContext(input.workspaceId, user)
      const actor = { userId: user.id, workspaceId: workspace.workspace.id }
      if (input.action === 'create') {
        const mention = await createFileMention(pool, workspacePool, actor, runId, input.repoId, input.selection, request.signal)
        if (!await workspaceSessionStillValid(request, session)) return Response.json({ ok: false, code: 'authRequired' }, { status: 401, headers })
        return await workspaceReadResponse(pool, workspacePool, request, session, actor, mention,
          () => Response.json({ ok: true, mention }, { status: 201, headers }))
      }
      if (input.action === 'submit' && session.tokenWorkspaceId) return Response.json({ ok: false, code: 'workspace_not_found' }, { status: 403, headers })
      if (input.action === 'submit') {
        const receipt = await fileMentionReceipt(pool, actor, { ...input, runId }, input.ids)
        if (receipt) {
          await resolveRunWorktree(pool, workspacePool, actor, runId, input.repoId)
          if (!await workspaceSessionStillValid(request, session)) return Response.json({ ok: false, code: 'authRequired' }, { status: 401, headers })
          return Response.json({ ok: true, ...receipt }, { headers })
        }
        await assertCredentialSafeChat(actor.userId, input.text)
        if ((await unavailableReferences(actor, input.text)).length) throw new ActionFailureError('referenceBroken')
      }
      const resolved = await resolveFileMentions(pool, workspacePool, actor, runId, input.repoId, input.ids, request.signal)
      if (!await workspaceSessionStillValid(request, session)) return Response.json({ ok: false, code: 'authRequired' }, { status: 401, headers })
      if (input.action === 'resolve') {
        return await workspaceReadResponse(pool, workspacePool, request, session, actor, resolved, () => Response.json(resolved, { headers }))
      }
      const result = await submitFileMentions(pool, workspacePool, { ...actor, sessionId: session.session.id },
        { ...input, runId }, resolved, request.signal)
      return Response.json({ ok: true, ...result }, { headers })
    } catch (error) {
      if (error instanceof ActionFailureError) return Response.json({ ok: false, code: error.code }, { status: 409, headers })
      return runWorkspaceFailure(error)
    }
  },
)
