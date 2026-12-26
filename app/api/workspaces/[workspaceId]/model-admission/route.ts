import { humanWorkspacePrincipal } from '@/lib/api-auth'
import { modelAdmission } from '@/lib/model-admission/runtime'
import { createModelAdmissionHandler } from '@/lib/model-admission/http'
import { defineRoute } from '@/lib/primitives/define-route'

const handle = createModelAdmissionHandler({
  store: modelAdmission,
  principal: humanWorkspacePrincipal,
})

export const GET = defineRoute<'public', 'none', { workspaceId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/model-admission',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
  },
  ({ request, params }) => handle(request, params.workspaceId),
)

export const POST = defineRoute<'public', 'none', { workspaceId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/model-admission',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params }) => handle(request, params.workspaceId),
)
