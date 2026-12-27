import { humanWorkspacePrincipal } from '@/lib/api-auth'
import { teamSkillStore,skillAssignments } from '@/lib/self-improvement/server'
import { createTeamSkillHandler } from '@/lib/self-improvement/team-skill-http'
import { defineRoute } from '@/lib/primitives/define-route'

const handle = createTeamSkillHandler({
  store: teamSkillStore,
  assignments: skillAssignments,
  principal: humanWorkspacePrincipal,
})

export const GET = defineRoute<'public', 'none', { workspaceId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/skills',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
  },
  ({ request, params }) => handle(request, params.workspaceId),
)

export const POST = defineRoute<'public', 'none', { workspaceId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/skills',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
  },
  ({ request, params }) => handle(request, params.workspaceId),
)
