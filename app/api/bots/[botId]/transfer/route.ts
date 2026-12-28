import { z } from 'zod'
import { botFailure, botNotFound, botRequestError } from '@/lib/bot-route'
import { defineRoute, routeJson } from '@/lib/primitives/define-route'
import { workspaceIdQuery } from '@/lib/workspace-selection'

/** The owner hands the Bot to another active member of the workspace. */
export const POST = defineRoute<'session', 'member', { botId: string }>(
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
      const { ownerId } = z.strictObject({ ownerId: z.string().min(1).max(128) }).parse(await request.json().catch(() => null))
      const { transferBotOwnership } = await import('@/lib/bot-access')
      return routeJson(await transferBotOwnership({ userId: user.id, workspaceId: workspace.id }, botId, ownerId))
    } catch (error) { return botFailure(error) }
  },
)
