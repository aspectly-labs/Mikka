import { cloudComputerTasksEnabled } from '@/lib/cloud-computer-flag'
import type { ApiSession } from '@/lib/api-auth'
import { workspaceSessionStillValid } from '@/lib/http-security'
import { pool } from '@/lib/db'
import { workspaceDb } from '@/lib/workspace-db'
import { requireWorkspace, WorkspaceError } from '@/lib/workspace-access'
import { enterprisePrincipal } from '@/lib/enterprise/principal'
import { ComputerStore } from '@/lib/computer/store'
import { createComputerPolicyHandler } from '@/lib/computer/policy-route'
import { defineRoute } from '@/lib/primitives/define-route'

export const maxDuration = 120
const store = new ComputerStore(pool)
const handle = (session: ApiSession) => createComputerPolicyHandler({
  enabled: () => cloudComputerTasksEnabled(),
  store,
  withMember: async (request, workspaceId, admin, operation) => {
    // Revalidate credentials after body streaming completes so a stalled write cannot outlive revocation.
    if (admin && !await workspaceSessionStillValid(request, session)) return null
    try {
      return await workspaceDb.transaction(async tx => {
        const { membership } = await requireWorkspace(tx, workspaceId, session.user.id, admin, session.user[enterprisePrincipal])
        // Keep the workspace role authoritative through the application database commit.
        return operation(membership.role === 'admin')
      })
    } catch (error) {
      if (error instanceof WorkspaceError) return null
      throw error
    }
  },
})

export const GET = defineRoute<'session', 'pat-scoped', { workspaceId: string }>(
  {
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    workspaceId: ({ params }) => params.workspaceId,
  },
  async ({ request, session, params }) => handle(session)(request, params.workspaceId),
)

export const POST = defineRoute<'session', 'pat-scoped', { workspaceId: string }>(
  {
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    workspaceId: ({ params }) => params.workspaceId,
    freshSession: true,
  },
  async ({ request, session, params }) => handle(session)(request, params.workspaceId),
)
