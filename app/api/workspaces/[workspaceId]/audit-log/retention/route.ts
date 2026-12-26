import { z } from 'zod'
import { WorkspaceError } from '@/lib/workspace-access'
import { auditRetentionInput, configureAuditRetention, readAuditRetention } from '@/lib/audit/retention'
import { defineRoute } from '@/lib/primitives/define-route'

const headers = { 'cache-control': 'private, no-store' }
const workspaceIdParam = ({ params }: { params: { workspaceId: string } }) =>
  z.uuid().safeParse(params.workspaceId).success ? params.workspaceId : undefined

async function runRetention(action: () => Promise<unknown>) {
  try { return Response.json(await action(), { headers }) }
  catch (error) {
    if (error instanceof WorkspaceError) return new Response(null, { status: 404, headers })
    return Response.json({ error: 'auditRetentionUnavailable' }, { status: 503, headers })
  }
}

export const GET = defineRoute<'session', 'pat-scoped', { workspaceId: string }>(
  { route: '/api/workspaces/[workspaceId]/audit-log/retention', auth: 'session', origin: 'any', workspace: 'pat-scoped', workspaceId: workspaceIdParam },
  ({ session, params }) => !z.uuid().safeParse(params.workspaceId).success
    ? new Response(null, { status: 404, headers })
    : runRetention(() => readAuditRetention(session.user.id, params.workspaceId)),
)

// Credentials, permissions, money and deletion: the session is read from the database, not the cookie cache.
export const PUT = defineRoute<'session', 'pat-scoped', { workspaceId: string }, unknown, z.infer<typeof auditRetentionInput>>(
  { route: '/api/workspaces/[workspaceId]/audit-log/retention', auth: 'session', origin: 'same-origin-or-desktop', workspace: 'pat-scoped', workspaceId: workspaceIdParam, freshSession: true, bodySchema: auditRetentionInput },
  ({ request, session, params, body }) => {
    if (request.headers.get('origin') !== new URL(request.url).origin) return new Response(null, { status: 403, headers })
    if (!z.uuid().safeParse(params.workspaceId).success) return new Response(null, { status: 404, headers })
    return runRetention(() => configureAuditRetention(session.user.id, params.workspaceId, body))
  },
)
