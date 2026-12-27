import { getWorkspaceSettings, patchWorkspaceSettings } from '@/app/actions/settings'
import { settingsBody, settingsResponse } from '@/lib/settings/http'
import { defineRoute } from '@/lib/primitives/define-route'

const route = '/api/settings/workspace/[workspaceId]'

export const GET = defineRoute<'session', 'pat-scoped', { workspaceId: string }>(
  {
    route,
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    workspaceId: ({ params }) => params.workspaceId,
  },
  ({ params }) => settingsResponse(() => getWorkspaceSettings(params.workspaceId)),
)

export const PATCH = defineRoute<'session', 'pat-scoped', { workspaceId: string }>(
  {
    route,
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    workspaceId: ({ params }) => params.workspaceId,
    freshSession: true,
  },
  ({ request, params }) => settingsResponse(async () => patchWorkspaceSettings(params.workspaceId, await settingsBody(request))),
)
