import { resetWorkspaceSettings } from '@/app/actions/settings'
import { settingsBody, settingsResponse } from '@/lib/settings/http'
import { defineRoute } from '@/lib/primitives/define-route'

export const POST = defineRoute<'session', 'pat-scoped', { workspaceId: string }>(
  {
    route: '/api/settings/workspace/[workspaceId]/reset',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    workspaceId: ({ params }) => params.workspaceId,
    freshSession: true,
  },
  ({ request, params }) => settingsResponse(async () => resetWorkspaceSettings(params.workspaceId, await settingsBody(request))),
)
