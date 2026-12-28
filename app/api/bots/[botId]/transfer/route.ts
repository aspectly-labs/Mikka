import { z } from 'zod'
import { boundedJson } from '@mikka/protocol/bounded-json'
import { workspaceSessionStillValid } from '@/lib/http-security'
import { botFailure, botNotFound, botRequestError } from '@/lib/bot-route'
import { DEFAULT_MAX_BODY_BYTES, defineRoute, routeJson } from '@/lib/primitives/define-route'
import { workspaceIdQuery } from '@/lib/workspace-selection'

const transfer = z.strictObject({ ownerId: z.string().min(1).max(128) })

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
  async ({ request, params: { botId }, user, workspace, session }) => {
    const invalid = botRequestError(request, botId)
    if (invalid) return invalid
    if (workspaceIdQuery({ request }) === null) return routeJson({ error: 'validationGeneric' }, 400)
    let ownerId: string
    try {
      ownerId = transfer.parse(await boundedJson(request, DEFAULT_MAX_BODY_BYTES)).ownerId
    } catch (error) {
      return routeJson({ error: 'validationGeneric' }, error instanceof RangeError && request.body ? 413 : 400)
    }
    try {
      const { transferBotOwnership } = await import('@/lib/bot-access')
      if (!await workspaceSessionStillValid(request, session)) return routeJson({ error: 'authRequired' }, 401)
      return routeJson(await transferBotOwnership({ userId: user.id, workspaceId: workspace.id }, botId, ownerId))
    } catch (error) { return botFailure(error) }
  },
)
