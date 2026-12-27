import { factoryHumanWorkspaceResponse } from '@/lib/factory/workspace-http';
import { RouteResponse } from "@/lib/server-runtime/server";
import { handleFactoryPost } from "@/lib/factory/http";
import { defineRoute } from '@/lib/primitives/define-route'

export const POST = defineRoute(
  {
    route: '/api/factory/tasks/route',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    onOriginFailure: () => RouteResponse.json({ error: 'originRejected' }, { status: 403, headers: { 'Cache-Control': 'private, no-store' } }),
  },
  ({ request, session }) => factoryHumanWorkspaceResponse(session.user, () =>
    handleFactoryPost(request, session.user.id, {
      async route(userId, input) {
        const { factoryRuntimeForBot } = await import("@/lib/factory/runtime");
        return factoryRuntimeForBot(null).store.route(userId, input);
      },
    })),
)
