import "../../../../../../tests/support/server-only.mjs";
import assert from "node:assert/strict";
import { after, before, beforeEach, mock, test } from "node:test";
import { startGitHubAccessHttp } from "../../../../../../tests/fakes/github-access-http.mjs";

let owner: string | null = "owner";
let originOk = true;
const SHA = "a".repeat(40);
let prDraft = false;
let prState: "OPEN" | "CLOSED" | "MERGED" = "OPEN";

const stub = (path: string, namedExports: Record<string, unknown>) =>
  mock.module(new URL(path, import.meta.url).href, { namedExports });

stub("../../../../../../lib/api-auth.ts", {
  auth: {
    api: {
      getSession: async () =>
        owner ? { user: { id: owner }, session: { id: "s1" } } : null,
    },
  },
  getApiSession: async () =>
    owner ? { user: { id: owner }, session: { id: "s1" } } : null,
});
stub("../../../../../../lib/auth.ts", {
  auth: {
    api: {
      getSession: async () =>
        owner ? { user: { id: owner }, session: { id: "s1" } } : null,
    },
    $context: Promise.resolve({
      internalAdapter: { findAccounts: async () => [] },
    }),
  },
});
stub("../../../../../../lib/desktop-rpc/handler.ts", {
  humanSessionHeaders: (request: Request) => request.headers,
});
stub("../../../../../../lib/mobile-api.ts", {
  writeAllowed: () => originOk,
  mobileUser: async () => (owner ? { id: owner } : null),
});
stub("../../../../../../lib/request-log.ts", {
  noteLogUser: () => {},
  noteLogRpcAction: () => {},
  withRequestLog: (_path: string, handler: unknown) => handler,
});
stub("../../../../../../lib/github/app-config.ts", {
  readGitHubAppConfig: async () => ({ id: "4840908", source: "database" }),
});
stub("../../../../../../lib/github/connection.ts", {
  githubConnectionToken: async () => ({
    token: "synthetic-user-token",
    githubAccountId: "42",
    expiresAt: null,
  }),
});

const realFetch = globalThis.fetch;
let githubHttp: Awaited<ReturnType<typeof startGitHubAccessHttp>>;
let replyRoute: typeof import("./threads/reply/route");
let resolveRoute: typeof import("./threads/resolve/route");
let commentsRoute: typeof import("./comments/route");
let lifecycleRoute: typeof import("./lifecycle/route");
let viewedRoute: typeof import("./files/viewed/route");

before(async () => {
  githubHttp = await startGitHubAccessHttp({
    getUser: () => ({ id: 42, login: "owner" }),
    getRepositories: () => [
      { id: 91, full_name: "Owner/Repo", private: true },
    ],
    onRequest: (url, request, bodyText) => {
      const method = request.method ?? "GET";
      const parsed = bodyText
        ? (JSON.parse(bodyText) as Record<string, unknown>)
        : {};
      if (url.pathname === "/graphql" && method === "POST") {
        const queryText = String(parsed.query ?? "");
        const variables = (parsed.variables ?? {}) as Record<string, unknown>;
        if (queryText.startsWith("query PullDetail(")) {
          return Response.json({
            data: {
              repository: {
                databaseId: 91,
                nameWithOwner: "Owner/Repo",
                pullRequest: {
                  id: "PR_7",
                  number: 7,
                  title: "Workbench route test",
                  body: "Body",
                  bodyText: "Body",
                  state: prState,
                  isDraft: prDraft,
                  createdAt: "2026-11-17T00:00:00Z",
                  updatedAt: "2026-11-18T00:00:00Z",
                  additions: 1,
                  deletions: 0,
                  changedFiles: 1,
                  headRefName: "feat",
                  baseRefName: "main",
                  headRefOid: SHA,
                  mergeStateStatus: "CLEAN",
                  mergeable: "MERGEABLE",
                  reviewDecision: null,
                  author: {
                    login: "owner",
                    avatarUrl: "https://avatars.githubusercontent.com/u/42",
                  },
                  labels: { nodes: [] },
                  commits: {
                    nodes: [{ commit: { oid: SHA, statusCheckRollup: null } }],
                  },
                  reviews: { nodes: [] },
                  reviewThreads: {
                    totalCount: 1,
                    pageInfo: { hasNextPage: false },
                    nodes: [
                      {
                        id: "PRRT_7",
                        isResolved: false,
                        path: "lib/a.ts",
                        line: 10,
                        comments: { totalCount: 1, nodes: [] },
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        if (queryText.startsWith("query VerifyPullReviewThread(")) {
          return Response.json({ data: { node: null } });
        }
        if (queryText.startsWith("mutation ReplyPullReviewThread(")) {
          return Response.json({
            data: {
              addPullRequestReviewThreadReply: {
                comment: {
                  id: "PRRC_9",
                  fullDatabaseId: "9009",
                  body: variables.body,
                  bodyText: variables.body,
                  createdAt: "2026-11-18T01:00:00Z",
                  updatedAt: "2026-11-18T01:00:00Z",
                  url: "https://github.com/Owner/Repo/pull/7#discussion_r9009",
                  outdated: false,
                  author: {
                    __typename: "User",
                    login: "owner",
                    avatarUrl: "https://avatars.githubusercontent.com/u/42",
                  },
                },
              },
            },
          });
        }
        if (queryText.startsWith("mutation ResolvePullReviewThread(")) {
          return Response.json({
            data: {
              resolveReviewThread: {
                thread: {
                  id: variables.threadId,
                  isResolved: true,
                  resolvedBy: { login: "owner" },
                },
              },
            },
          });
        }
        if (queryText.startsWith("mutation ConvertPullToDraft(")) {
          return Response.json({
            data: {
              convertPullRequestToDraft: {
                pullRequest: { id: "PR_7", isDraft: true, state: "OPEN" },
              },
            },
          });
        }
        if (queryText.startsWith("mutation MarkPullFileViewed(")) {
          return Response.json({
            data: { markFileAsViewed: { pullRequest: { id: "PR_7" } } },
          });
        }
      }
      if (url.pathname === "/repos/Owner/Repo/issues/7/comments" && method === "POST") {
        return Response.json(
          {
            id: 700,
            node_id: "IC_700",
            body: parsed.body,
            created_at: "2026-11-18T01:00:00Z",
            updated_at: "2026-11-18T01:00:00Z",
            html_url: "https://github.com/Owner/Repo/pull/7#issuecomment-700",
            user: { login: "owner", avatar_url: "https://avatars.githubusercontent.com/u/42", type: "User" },
          },
          { status: 201 },
        );
      }
      if (url.pathname === "/repos/Owner/Repo/pulls/7/update-branch" && method === "PUT") {
        return Response.json({ message: "Updating pull request branch." }, { status: 202 });
      }
      return undefined;
    },
  });
  globalThis.fetch = githubHttp.routeFetch(realFetch) as typeof fetch;
  replyRoute = await import("./threads/reply/route");
  resolveRoute = await import("./threads/resolve/route");
  commentsRoute = await import("./comments/route");
  lifecycleRoute = await import("./lifecycle/route");
  viewedRoute = await import("./files/viewed/route");
});

after(async () => {
  globalThis.fetch = realFetch;
  await githubHttp.close();
});

beforeEach(() => {
  owner = "owner";
  originOk = true;
  prDraft = false;
  prState = "OPEN";
});

const post = (
  path: string,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
) =>
  new Request(
    `https://mikka.example/api/integrations/github/repositories/pulls/${path}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: "session=synthetic",
        ...extraHeaders,
      },
      body: typeof payload === "string" ? payload : JSON.stringify(payload),
    },
  );

test("all five PR action routes succeed end-to-end with private no-store headers", async () => {
  const r1 = await replyRoute.POST(
    post("threads/reply", {
      repo: "Owner/Repo",
      number: 7,
      threadId: "PRRT_7",
      body: "Fixed",
    }),
  );
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("cache-control"), "private, no-store");
  assert.equal((await r1.json()).kind, "replied");

  const r2 = await resolveRoute.POST(
    post("threads/resolve", {
      repo: "Owner/Repo",
      number: 7,
      threadId: "PRRT_7",
      resolved: true,
    }),
  );
  assert.equal(r2.status, 200);
  assert.deepEqual(await r2.json(), {
    kind: "updated",
    threadId: "PRRT_7",
    isResolved: true,
    resolvedBy: "owner",
  });

  const r3 = await commentsRoute.POST(
    post("comments", {
      repo: "Owner/Repo",
      number: 7,
      body: "@Mergifyio queue",
    }),
  );
  assert.equal(r3.status, 200);
  assert.equal((await r3.json()).comment.id, "IC_700");

  const r4 = await lifecycleRoute.POST(
    post("lifecycle", {
      repo: "Owner/Repo",
      number: 7,
      action: "convert_to_draft",
    }),
  );
  assert.equal(r4.status, 200);
  assert.deepEqual(await r4.json(), {
    kind: "updated",
    action: "convert_to_draft",
    state: "draft",
    isDraft: true,
  });

  const r5 = await viewedRoute.POST(
    post("files/viewed", {
      repo: "Owner/Repo",
      number: 7,
      path: "lib/a.ts",
      viewed: true,
    }),
  );
  assert.equal(r5.status, 200);
  assert.deepEqual(await r5.json(), {
    kind: "updated",
    path: "lib/a.ts",
    viewed: true,
    state: "VIEWED",
  });
});

test("PR action routes enforce human-session auth, PAT refusal, CSRF origin checks, input bounds, and 404/409 refusal mapping", async () => {
  // Unauthenticated -> 401
  owner = null;
  assert.equal(
    (
      await lifecycleRoute.POST(
        post("lifecycle", { repo: "Owner/Repo", number: 7, action: "close" }),
      )
    ).status,
    401,
  );
  owner = "owner";

  // PAT bearer refused -> 403
  assert.equal(
    (
      await commentsRoute.POST(
        post(
          "comments",
          { repo: "Owner/Repo", number: 7, body: "hi" },
          { authorization: "Bearer mkp_synthetic_pat" },
        ),
      )
    ).status,
    403,
  );

  // Origin disallowed -> 403
  originOk = false;
  assert.equal(
    (
      await viewedRoute.POST(
        post("files/viewed", {
          repo: "Owner/Repo",
          number: 7,
          path: "lib/a.ts",
          viewed: true,
        }),
      )
    ).status,
    403,
  );
  originOk = true;

  // Invalid JSON / invalid schema -> 400
  assert.equal((await replyRoute.POST(post("threads/reply", "{bad"))).status, 400);
  assert.equal(
    (
      await viewedRoute.POST(
        post("files/viewed", {
          repo: "Owner/Repo",
          number: 7,
          path: "../escape.ts",
          viewed: true,
        }),
      )
    ).status,
    400,
  );

  // Unknown thread -> 404
  const missingThread = await resolveRoute.POST(
    post("threads/resolve", {
      repo: "Owner/Repo",
      number: 7,
      threadId: "PRRT_unknown",
      resolved: true,
    }),
  );
  assert.equal(missingThread.status, 404);
  assert.deepEqual(await missingThread.json(), {
    kind: "refused",
    code: "githubThreadNotFound",
  });

  // Head moved -> 409
  const moved = await lifecycleRoute.POST(
    post("lifecycle", {
      repo: "Owner/Repo",
      number: 7,
      action: "update_branch",
      expectedHeadSha: "b".repeat(40),
    }),
  );
  assert.equal(moved.status, 409);
  assert.deepEqual(await moved.json(), {
    kind: "refused",
    code: "githubPullHeadMoved",
  });
});
