import { auth } from "@/lib/auth";
import { humanSessionHeaders } from "@/lib/desktop-rpc/handler";
import {
  GitHubAccessError,
  readPullRequestFileContents,
  type PullRequestFileContents,
} from "@/lib/github/user-access";
import { defineRoute } from '@/lib/primitives/define-route'
import { pullFileQuery } from "@/lib/pull-directory";
import { withRequestLog } from "@/lib/request-log";

const headers = { "Cache-Control": "private, no-store" };
const unguardedGET = withRequestLog(
  "/api/integrations/github/repositories/pulls/file",
  async (request: Request) => {
    const sessionHeaders = humanSessionHeaders(request);
    const session =
      sessionHeaders &&
      (await auth.api.getSession({
        headers: sessionHeaders,
        query: { disableCookieCache: true },
      }));
    if (!session?.user)
      return Response.json({ error: "authRequired" }, { status: 401, headers });
    const params = new URL(request.url).searchParams;
    const allowed = new Set(["repo", "baseSha", "headSha", "path", "oldPath"]);
    if (
      [...params.keys()].some((key) => !allowed.has(key)) ||
      [...allowed].some((key) => params.getAll(key).length > 1)
    )
      return Response.json({ error: "invalidInput" }, { status: 400, headers });
    const oldPath = params.get("oldPath");
    const input = pullFileQuery.safeParse({
      repo: params.get("repo"),
      baseSha: params.get("baseSha"),
      headSha: params.get("headSha"),
      path: params.get("path"),
      ...(oldPath !== null ? { oldPath } : {}),
    });
    if (!input.success)
      return Response.json({ error: "invalidInput" }, { status: 400, headers });
    try {
      const contents: PullRequestFileContents = await readPullRequestFileContents(
        session.user.id,
        input.data.repo,
        {
          baseSha: input.data.baseSha,
          headSha: input.data.headSha,
          path: input.data.path,
          ...(input.data.oldPath ? { oldPath: input.data.oldPath } : {}),
        },
        { deadline: Date.now() + 25_000, signal: request.signal },
      );
      return Response.json(contents, { headers });
    } catch (error) {
      if (request.signal.aborted) throw error;
      const failure =
        error instanceof GitHubAccessError
          ? error
          : new GitHubAccessError("githubUnavailable", 502);
      return Response.json(
        { error: failure.code },
        { status: failure.status, headers },
      );
    }
  },
);

export const GET = defineRoute(
  {
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request }) => unguardedGET(request),
)
