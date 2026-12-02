import { defineRoute } from '@/lib/primitives/define-route'
import { workspaceStorageResponse } from '@/lib/workspace-storage/http'

export const GET = defineRoute<'mobile-or-session', 'pat-scoped', { workspaceId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/storage', auth: 'mobile-or-session', origin: 'any',
    workspace: 'pat-scoped', workspaceId: ({ params }) => params.workspaceId,
  },
  ({ request, params, user }) => workspaceStorageResponse(request, params.workspaceId, user),
)

export const PATCH = defineRoute<'mobile-or-session', 'pat-scoped', { workspaceId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/storage', auth: 'mobile-or-session', origin: 'native-mobile-allowed',
    workspace: 'pat-scoped', workspaceId: ({ params }) => params.workspaceId, write: true,
  },
  ({ request, params, user }) => workspaceStorageResponse(request, params.workspaceId, user),
)
