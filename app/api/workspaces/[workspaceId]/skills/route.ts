import { auth,apiWorkspaceAllowed } from '@/lib/api-auth'
import { teamSkillStore,skillAssignments } from '@/lib/self-improvement/server'
import { createTeamSkillHandler } from '@/lib/self-improvement/team-skill-http'
import { humanSessionHeaders } from '@/lib/desktop-rpc/handler'
import { defineRoute } from '@/lib/primitives/define-route'

const handle=createTeamSkillHandler({store:teamSkillStore,assignments:skillAssignments,
  async principal(request,workspaceId) {
    const sessionHeaders=humanSessionHeaders(request)
    if(!sessionHeaders)return null
    const session=await auth.api.getSession({headers:sessionHeaders,query:{disableCookieCache:true}})
    return session?.user&&apiWorkspaceAllowed(session,workspaceId)?session.user.id:null
  },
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
