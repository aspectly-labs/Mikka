import { factoryHumanWorkspaceResponse } from '@/lib/factory/workspace-http';
import { RouteResponse } from "@/lib/server-runtime/server";
import { getApiSession } from "@/lib/api-auth";
import { factoryApprovals, factoryMerges } from "@/lib/factory/server";
import { GitHubAccessError, githubUserToken } from "@/lib/github/user-access";
import { handleFactoryApproval } from "@/lib/factory/approval-http";
import { FactoryMergeRefused } from "@/lib/factory/merge";
import { factoryBrowserSession } from "@/lib/factory/browser-human";
import { defineRoute } from '@/lib/primitives/define-route'
import { readJsonBodyResult } from '@/lib/primitives/http-body'

async function respond(
  request: Request,
  taskId: string,
) {
  // Do not permit delegated OAuth/worker credentials to acquire a human actor.
  const authorization = request.headers.get("authorization");
  const session = await factoryBrowserSession(request, (headers) =>
    getApiSession({ headers, query: { disableCookieCache: true } }),
  );
  const expectedOwner = request.headers.get('x-mikka-expected-owner');
  if (expectedOwner && expectedOwner !== session?.user.id) return RouteResponse.json({ error: 'authRequired' }, { status: 401 });
  const actor = session ? { userId: session.user.id, sessionId: session.session.id } : null;
  return factoryHumanWorkspaceResponse(session?.user, async () => {
    const rawBody = request.method === "POST" ? await readJsonBodyResult(request) : null;
    const result = await handleFactoryApproval(factoryApprovals, {
      actor,
      // A real native session was checked above; delegated tokens never yield actor.
      authorization: actor ? null : authorization,
      method: request.method,
      taskId,
      origin: request.headers.get("origin"),
      url: request.url,
      body: rawBody ? (rawBody.ok ? rawBody.value : null) : undefined,
      // Only the explicit merge and its status check need this person's GitHub authorization.
      githubToken: async () => {
        try {
          return (await githubUserToken(request.headers)).token;
        } catch (error) {
          if (error instanceof GitHubAccessError && error.code === "githubUnavailable")
            throw new FactoryMergeRefused("githubUnavailable", null, { cause: error });
          if (error instanceof GitHubAccessError) return null;
          throw error;
        }
      },
    }, factoryMerges);
    return RouteResponse.json(result.body, {
      status: result.status,
      headers: { "Cache-Control": "private, no-store" },
    });
  });

}
const route = defineRoute<'public','none',{ taskId: string }>(
  {
    route: '/api/factory/tasks/[taskId]/approval',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params }) => respond(request, params.taskId),
)

export const GET = route
export const POST = route
