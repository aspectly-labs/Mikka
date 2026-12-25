import { z } from 'zod'
import { readAppToolCatalogue } from '@/lib/app-tool-catalogue'
import { hasPatAuthorizationHeader, isPatSession } from '@/lib/http-security'
import { defineRoute, NO_STORE_PRIVATE_HEADERS, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

const toolEntrySchema = z.object({
  name: z.string().min(1).max(256),
  displayName: z.string().min(1).max(256),
  readOnly: z.boolean(),
  description: z.string().max(2048).optional(),
})

const catalogueSuccessSchema = z.object({
  tools: z.array(toolEntrySchema),
  count: z.number().int().nonnegative(),
  readOnlyCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
})

/**
 * Plugins › GitHub's abilities: the tools GitHub's hosted MCP server lists for this person, read live with their
 * own credential through the same runtime the Coordinator's `github_tools` uses (lib/github/mcp.ts), every page.
 * Names, titles, descriptions and the read-only mark are GitHub's; no credential leaves the server.
 */
export const GET = defineRoute(
  {
    route: '/api/integrations/github/tools',
    auth: 'session',
    origin: 'any',
    workspace: 'none',
  },
  async ({ request, session, requestId }) => {
    if (hasPatAuthorizationHeader(request) || isPatSession(session)) {
      return routeError(toMikkaErrorContract('WORKSPACE_ACCESS_DENIED'), { requestId })
    }
    if (request.url) {
      const unexpectedKey = new URL(request.url).searchParams.keys().next().value
      if (unexpectedKey !== undefined) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: unexpectedKey })
      }
    }

    const viewerId = session.user.id
    try {
      const catalogue = await readAppToolCatalogue(viewerId, 'github')
      if (catalogue.error) {
        const error = catalogue.error
        if (error === 'githubNotConnected' || error === 'githubNotConfigured') {
          return Response.json({ viewerId, error: 'githubNotConnected' }, { status: 409, headers: NO_STORE_PRIVATE_HEADERS })
        }
        if (error === 'githubReconnectRequired') {
          return Response.json({ viewerId, error }, { status: 401, headers: NO_STORE_PRIVATE_HEADERS })
        }
        if (error === 'authRequired') {
          return Response.json({ viewerId, error }, { status: 401, headers: NO_STORE_PRIVATE_HEADERS })
        }
        return Response.json({ viewerId, error: 'githubUnavailable' }, { status: 502, headers: NO_STORE_PRIVATE_HEADERS })
      }
      const validated = catalogueSuccessSchema.safeParse(catalogue)
      if (!validated.success) {
        return Response.json({ viewerId, error: 'githubUnavailable' }, { status: 502, headers: NO_STORE_PRIVATE_HEADERS })
      }
      return Response.json(
        {
          viewerId,
          tools: validated.data.tools.map(tool => ({
            name: tool.name,
            displayName: tool.displayName,
            readOnly: tool.readOnly,
            ...(tool.description ? { description: tool.description } : {}),
          })),
          count: validated.data.count,
          readOnlyCount: validated.data.readOnlyCount,
          truncated: validated.data.truncated,
        },
        { headers: NO_STORE_PRIVATE_HEADERS },
      )
    } catch {
      return Response.json({ viewerId, error: 'githubUnavailable' }, { status: 502, headers: NO_STORE_PRIVATE_HEADERS })
    }
  },
)

