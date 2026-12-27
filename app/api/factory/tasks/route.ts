import { factoryWorkspaceReader } from '@/lib/factory/workspace-reader';
import { taskReaderScope } from '@/lib/task-workspace';
import { factoryHumanMembershipResponse, factoryHumanWorkspaceResponse } from '@/lib/factory/workspace-http';
import { RouteResponse } from "@/lib/server-runtime/server";
import { z } from "zod";
import { issueForUser } from "@/lib/issue-access";
import { singleFlight } from "@/lib/single-flight";
import { type ApiSession } from "@/lib/api-auth";
import { handleFactoryList, handleFactoryPost } from "@/lib/factory/http";
import { factoryHumanStore } from "@/lib/factory/server";
import { FactoryError } from "@/lib/factory/contract";
import { withFactoryTransaction } from "@/lib/factory/transaction";
import { pool } from "@/lib/db";
import { defineRoute } from '@/lib/primitives/define-route'

/** GET /api/factory/tasks?issueId=...: session-owned task discovery, no writes. */
async function unguardedGET(request: Request, session: ApiSession) {
  return factoryHumanMembershipResponse(session.user, async () => {
    const issueId = new URL(request.url).searchParams.get("issueId");
    const userId = session.user.id;
    // The list holds only this user's own tasks of this issue. Each request checks
    // its own access to the issue, then identical concurrent requests share one read.
    const reader = await factoryWorkspaceReader(userId);
    const workspaceId = taskReaderScope(reader).workspaceId;
    const readable = workspaceId && issueId && z.uuid().safeParse(issueId).success && Boolean(await issueForUser(reader, issueId, false));
    const list = () => handleFactoryList(factoryHumanStore, { userId, issueId });
    const result = readable ? await singleFlight(["/api/factory/tasks", userId, workspaceId, issueId], list) : await list();
    // A successful store read reauthorized the bound issue inside this exact
    // Workspace lease. Its live channel uses that same immutable tenant.
    const liveWorkspaceId = result.status === 200 ? workspaceId ?? null : null;
    return RouteResponse.json(result.status === 200 ? { ...(result.body as Record<string, unknown>), liveWorkspaceId } : result.body, {
      status: result.status,
      headers: { "Cache-Control": "private, no-store" },
    });
  });
}
export const GET = defineRoute(
  {
    route: '/api/factory/tasks',
    auth: 'session',
    origin: 'any',
    workspace: 'none',
  },
  ({ request, session }) => unguardedGET(request, session),
)

export const POST = defineRoute(
  {
    route: '/api/factory/tasks',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    onOriginFailure: () => RouteResponse.json({ error: 'originRejected' }, { status: 403, headers: { 'Cache-Control': 'private, no-store' } }),
  },
  ({ request, session }) => factoryHumanWorkspaceResponse(session.user, () =>
    handleFactoryPost(request, session.user.id, {
      async dispatch(userId, input) {
        const { factoryLifecycleEnabled, factoryRuntimeForBot } = await import("@/lib/factory/runtime");
        if (!factoryLifecycleEnabled()) throw new FactoryError("factoryLifecycleUnavailable");
        // Only resolve the authorized Bot here. Dispatch locks the task and checks the binding itself.
        const { botId } = await withFactoryTransaction(pool, tx =>
          factoryHumanStore.readTask(tx, userId, input.binding.taskId));
        return factoryRuntimeForBot(botId).dispatch(userId, input);
      },
    })),
)
