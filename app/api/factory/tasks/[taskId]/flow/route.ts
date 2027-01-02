import { factoryHumanWorkspaceResponse } from '@/lib/factory/workspace-http';
import { RouteResponse } from '@/lib/server-runtime/server';
import { getApiSession } from '@/lib/api-auth';
import { pool } from '@/lib/db';
import { noteLogUser } from '@/lib/request-log';
import { factoryBrowserSession } from '@/lib/factory/browser-human';
import { factoryHumanStore, factorySpecApproval } from '@/lib/factory/server';
import { handleFactoryFlow } from '@/lib/factory/flow-http';
import { defineRoute } from '@/lib/primitives/define-route'
import { readJsonBodyResult } from '@/lib/primitives/http-body'
async function respond(request: Request, taskId: string) {
  const session = await factoryBrowserSession(request,headers => getApiSession({ headers, query: { disableCookieCache: true } }));
  const actor = session ? { userId: session.user.id, sessionId: session.session.id } : null;
  noteLogUser(actor?.userId);
  return factoryHumanWorkspaceResponse(session?.user, async () => {
    const rawBody = request.method === 'POST' ? await readJsonBodyResult(request) : null;
    const result = await handleFactoryFlow(pool,factoryHumanStore,factorySpecApproval,{
      // Only the fresh human session verified above may cross the browser/native
      // adapter. Invalid or delegated credentials retain the core's refusal.
      actor, authorization: actor ? null : request.headers.get('authorization'), method: request.method, taskId,
      origin: request.headers.get('origin'), url: request.url,
      ...(rawBody ? { body: rawBody.ok ? rawBody.value : null } : {}),
    });
    return RouteResponse.json(result.body,{ status: result.status, headers: { 'Cache-Control': 'private, no-store' } });
  });
}

const route = defineRoute<'public','none',{ taskId: string }>(
  {
    route: '/api/factory/tasks/[taskId]/flow',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params }) => respond(request, params.taskId),
)

export const GET = route
export const POST = route
