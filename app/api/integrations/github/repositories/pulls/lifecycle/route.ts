import { defineRoute } from "@/lib/primitives/define-route";
import { GitHubAccessError } from "@/lib/github/user-access";
import {
  mutatePullLifecycle,
  pullActionsDependencies,
} from "@/lib/github/pull-actions";
import { pullLifecycleInput } from "@/lib/pull-directory";

export const maxDuration = 60;
const headers = { "Cache-Control": "private, no-store" };
const permission = new Set([
  "githubPullAuthorizationRequired",
  "githubPullForbidden",
]);

/** Executes PR lifecycle mutations (draft/ready, close/reopen, update branch) as the signed-in person. */
export const POST = defineRoute<"human-session-only", "none">(
  {
    route: "/api/integrations/github/repositories/pulls/lifecycle",
    auth: "human-session-only",
    origin: "native-mobile-allowed",
    workspace: "none",
    freshSession: true,
    write: true,
  },
  async ({ request, user }) => {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "invalidInput" }, { status: 400, headers });
    }
    const input = pullLifecycleInput.safeParse(body);
    if (!input.success)
      return Response.json({ error: "invalidInput" }, { status: 400, headers });
    try {
      const result = await mutatePullLifecycle(
        user.id,
        input.data,
        pullActionsDependencies({
          deadline: Date.now() + 55_000,
          signal: request.signal,
        }),
      );
      const status =
        result.kind === "updated"
          ? 200
          : permission.has(result.code)
            ? 403
            : 409;
      return Response.json(result, { status, headers });
    } catch (error) {
      if (request.signal.aborted) throw error;
      console.error("Pull request lifecycle mutation failed", {
        name: error instanceof Error ? error.name : "UnknownError",
        code: error instanceof GitHubAccessError ? error.code : null,
      });
      const failure =
        error instanceof GitHubAccessError
          ? error
          : new GitHubAccessError("githubUnavailable", 502, { cause: error });
      return Response.json(
        { error: failure.code },
        { status: failure.status, headers },
      );
    }
  },
);
