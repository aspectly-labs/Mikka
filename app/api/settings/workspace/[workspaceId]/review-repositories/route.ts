import { getCodeReviewRepositories, saveCodeReviewRepository, deleteCodeReviewRepository } from '@/app/actions/review-settings'
import { settingsBody, settingsResponse } from '@/lib/settings/http'
import { defineRoute } from '@/lib/primitives/define-route'

const route = '/api/settings/workspace/[workspaceId]/review-repositories'

export const GET = defineRoute<'session', 'pat-scoped', { workspaceId: string }>(
  {
    route,
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    workspaceId: ({ params }) => params.workspaceId,
  },
  ({ params }) => settingsResponse(() => getCodeReviewRepositories(params.workspaceId)),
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
  ({ request, params }) => settingsResponse(async () => saveCodeReviewRepository(params.workspaceId, await settingsBody(request))),
)

export const DELETE = defineRoute<'session', 'pat-scoped', { workspaceId: string }>(
  {
    route,
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    workspaceId: ({ params }) => params.workspaceId,
    freshSession: true,
  },
  ({ request, params }) => settingsResponse(async () => deleteCodeReviewRepository(params.workspaceId, await settingsBody(request))),
)
