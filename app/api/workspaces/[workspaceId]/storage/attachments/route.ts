import { defineRoute } from '@/lib/primitives/define-route'
import { workspaceStorageResponse } from '@/lib/workspace-storage/http'

export const DELETE = defineRoute<'mobile-or-session', 'pat-scoped', { workspaceId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/storage/attachments', auth: 'mobile-or-session',
    origin: 'native-mobile-allowed', workspace: 'pat-scoped', workspaceId: ({ params }) => params.workspaceId, write: true,
  },
  ({ request, params, user }) => workspaceStorageResponse(request, params.workspaceId, user),
)
