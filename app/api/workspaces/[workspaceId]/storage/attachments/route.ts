import { defineRoute } from '@/lib/primitives/define-route'
import { workspaceStorageResponse } from '@/lib/workspace-storage/http'

export const DELETE = defineRoute<'session', 'pat-scoped', { workspaceId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/storage/attachments', auth: 'session',
    origin: 'native-mobile-allowed', workspace: 'pat-scoped', workspaceId: ({ params }) => params.workspaceId,
  },
  ({ request, params, user }) => workspaceStorageResponse(request, params.workspaceId, user),
)
