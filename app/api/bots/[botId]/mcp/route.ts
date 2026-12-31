import { z } from 'zod'
import { pluginActor } from '@/lib/plugins/actor'
import { pluginResponse } from '@/lib/plugins/http'
import { attachBotMcpSchema, type AttachBotMcpInput } from '@/lib/plugins/mcp-schema'
import { mcpDiscovery } from '@/lib/plugins/runtime'
import { defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

type Params = { botId: string }

/** Lists MCP servers attached/available to a Bot/Factory. Personal MCP never appears on shared or other users' Bots. */
export const GET = defineRoute<'human-session-only', 'none', Params>(
  {
    auth: 'human-session-only',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  async ({ request, params, session, requestId }) => {
    const botId = z.uuid().safeParse(params.botId)
    if (!botId.success) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'botId' })
    }
    return pluginResponse(async () => {
      const userId = await pluginActor(request, { humanOnly: true }, session)
      return mcpDiscovery.listBotMcp(userId, botId.data)
    })
  },
)

/**
 * Attaches or detaches a Workspace or Personal MCP server on a Bot/Factory.
 * Enforces Decision 2026-11-27-1700: Personal MCP (`scope='personal'`) can NEVER be
 * attached to another user's Bot or any shared team workspace Bot (HTTP 403).
 */
export const PUT = defineRoute<'human-session-only', 'none', Params, unknown, AttachBotMcpInput, 'optional'>(
  {
    auth: 'human-session-only',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
    idempotency: 'optional',
    maxBodyBytes: 16_000,
    bodySchema: attachBotMcpSchema,
  },
  async ({ request, params, session, requestId, body }) => {
    const botId = z.uuid().safeParse(params.botId)
    if (!botId.success) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'botId' })
    }
    return pluginResponse(async () => {
      const userId = await pluginActor(request, { humanOnly: true }, session)
      return mcpDiscovery.setBotMcpAttachment(userId, botId.data, body)
    })
  },
)
