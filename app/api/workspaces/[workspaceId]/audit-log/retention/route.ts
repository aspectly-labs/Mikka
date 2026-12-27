import { z } from 'zod'
import { WorkspaceError } from '@/lib/workspace-access'
import { auditRetentionInput, configureAuditRetention, readAuditRetention } from '@/lib/audit/retention'
import { defineRoute } from '@/lib/primitives/define-route'

const headers = { 'cache-control': 'private, no-store' }

async function runRetention(action: () => Promise<unknown>) {
  try { return Response.json(await action(), { headers }) }
  catch (error) {
    if (error instanceof WorkspaceError) return new Response(null, { status: 404, headers })
    return Response.json({ error: 'auditRetentionUnavailable' }, { status: 503, headers })
  }
}

export const GET = defineRoute<'human-session-only', 'none', { workspaceId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/audit-log/retention',
    auth: 'human-session-only',
    origin: 'any',
    workspace: 'none',
  },
  ({ session, params }) => !z.uuid().safeParse(params.workspaceId).success
    ? new Response(null, { status: 404, headers })
    : runRetention(() => readAuditRetention(session.user.id, params.workspaceId)),
)

// Credentials, permissions, money and deletion: the session is read from the database, not the cookie cache.
export const PUT = defineRoute<'human-session-only', 'none', { workspaceId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/audit-log/retention',
    auth: 'human-session-only',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
    onOriginFailure: () => new Response(null, { status: 403, headers }),
  },
  async ({ request, session, params }) => {
    if (request.headers.get('origin') !== new URL(request.url).origin) {
      return new Response(null, { status: 403, headers })
    }
    if (!z.uuid().safeParse(params.workspaceId).success) {
      return new Response(null, { status: 404, headers })
    }
    let raw: unknown
    try {
      raw = await request.json()
    } catch {
      return Response.json({ error: 'invalidAuditRetention' }, { status: 400, headers })
    }
    const input = auditRetentionInput.safeParse(raw)
    if (!input.success) return Response.json({ error: 'invalidAuditRetention' }, { status: 400, headers })
    return runRetention(() => configureAuditRetention(session.user.id, params.workspaceId, input.data))
  },
)
