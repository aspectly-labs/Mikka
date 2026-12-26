import { getComposio } from '@/lib/composio'
import { pluginActor } from '@/lib/plugins/actor'
import { pluginResponse } from '@/lib/plugins/http'
import { composioToolkitLister, listStoreCatalog } from '@/lib/plugins/catalog'
import { defineRoute } from '@/lib/primitives/define-route'

/** The 插件 store: every Composio toolkit a person can connect, with Composio's own sections. */
export const GET = defineRoute(
  {
    route: '/api/integrations/composio/catalog',
    auth: 'session',
    origin: 'any',
    workspace: 'none',
  },
  ({ request, session }) => pluginResponse(async () => {
    await pluginActor(request, {}, session)
    const client = getComposio()
    if (!client) return { configured: false, apps: [], popular: [], latest: [], categories: [] }
    return { configured: true, ...await listStoreCatalog(composioToolkitLister(client)) }
  }),
)
