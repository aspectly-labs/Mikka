import { botFailure, botNotFound, botRequestError } from '@/lib/bot-route'
import { defineRoute, routeJson } from '@/lib/primitives/define-route'
import { workspaceIdQuery } from '@/lib/workspace-selection'

/** Follow (PUT) or stop following (DELETE) a Bot the person can find. */
const handle = defineRoute<'session', 'member', { botId: string }>(
  {
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'member',
    workspaceId: workspaceIdQuery,
    freshSession: true,
    onWorkspaceError: botNotFound,
  },
  async ({ request, params: { botId }, user, workspace }) => {
    const invalid = botRequestError(request, botId)
    if (invalid) return invalid
    if (workspaceIdQuery({ request }) === null) return routeJson({ error: 'validationGeneric' }, 400)
    try {
      const { followBot } = await import('@/lib/bot-access')
      return routeJson(await followBot({ userId: user.id, workspaceId: workspace.id }, botId, request.method === 'PUT'))
    } catch (error) { return botFailure(error) }
  },
)
export const PUT = handle
export const DELETE = handle
