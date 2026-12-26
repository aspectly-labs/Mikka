import { pluginActor } from '@/lib/plugins/actor'
import { pluginBody, pluginResponse } from '@/lib/plugins/http'
import { personalPlugins } from '@/lib/plugins/runtime'
import { addCatalogMcp, installMcpCatalog, searchMcpCatalog } from '@/lib/plugins/mcp-catalog'
import { defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute(
  {
    route: '/api/integrations/mcp/catalog',
    auth: 'session',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, session }) => pluginResponse(async () => {
    await pluginActor(request, {}, session)
    const query = new URL(request.url).searchParams
    return searchMcpCatalog(query.get('q') ?? '', query.get('cursor') ?? undefined)
  }),
)

export const POST = defineRoute(
  {
    route: '/api/integrations/mcp/catalog',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, session }) => pluginResponse(async () => {
    const userId = await pluginActor(request, { humanOnly: true }, session)
    return { server: await addCatalogMcp(personalPlugins, userId, await pluginBody(request, installMcpCatalog)) }
  }, 201),
)
