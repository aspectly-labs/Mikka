import "../../tests/support/server-only.mjs";
import assert from "node:assert/strict";
import { after, before, beforeEach, mock, test } from "node:test";
import { startGitHubAccessHttp } from "../../tests/fakes/github-access-http.mjs";
import type { PullDetail } from "../pull-directory";

mock.module(new URL("../auth.ts", import.meta.url).href, {
  namedExports: {
    auth: {
      api: {},
      $context: Promise.resolve({
        internalAdapter: { findAccounts: async () => [] },
      }),
    },
  },
});
mock.module(new URL("./app-config.ts", import.meta.url).href, {
  namedExports: {
    readGitHubAppConfig: async () => ({ id: "4840908", source: "database" }),
  },
});
let connectedToken: string | null = "test-private-user-token";
mock.module(new URL("./connection.ts", import.meta.url).href, {
  namedExports: {
    githubConnectionToken: async (userId: string) => {
      assert.equal(userId, "owner");
      if (!connectedToken) return null;
      return { token: connectedToken, githubAccountId: "42", expiresAt: null };
    },
  },
});

const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);

type RecordedCall = {
  method: string;
  pathname: string;
  body: Record<string, unknown>;
};

let prState: "OPEN" | "CLOSED" | "MERGED" = "OPEN";
let prDraft = false;
let prThreads: Array<{ id: string; isResolved: boolean }> = [
  { id: "PRRT_owned", isResolved: false },
];
let customHandler:
  | ((
      url: URL,
      method: string,
      parsed: Record<string, unknown>,
    ) => Response | undefined)
  | null = null;
const recorded: RecordedCall[] = [];
const realFetch = globalThis.fetch;

let githubHttp: Awaited<ReturnType<typeof startGitHubAccessHttp>>;
let actions: typeof import("./pull-actions");

function detailGraphqlResponse() {
  return {
    data: {
      repository: {
        databaseId: 91,
        nameWithOwner: "Owner/Repo",
        mergeCommitAllowed: true,
        squashMergeAllowed: true,
        rebaseMergeAllowed: false,
        autoMergeAllowed: true,
        deleteBranchOnMerge: true,
        pullRequest: {
          id: "PR_node_7",
          number: 7,
          title: "PR workbench actions",
          body: "Markdown body",
          bodyText: "Markdown body",
          state: prState,
          isDraft: prDraft,
          createdAt: "2026-11-17T00:00:00Z",
          updatedAt: "2026-11-18T00:00:00Z",
          additions: 10,
          deletions: 2,
          changedFiles: 1,
          headRefName: "feat/actions",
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
            totalCount: prThreads.length,
            pageInfo: { hasNextPage: false },
            nodes: prThreads.map((t) => ({
              id: t.id,
              isResolved: t.isResolved,
              isOutdated: false,
              isCollapsed: false,
              resolvedBy: null,
              path: "lib/example.ts",
              line: 10,
              comments: {
                totalCount: 1,
                pageInfo: { hasNextPage: false },
                nodes: [
                  {
                    id: "PRRC_root",
                    fullDatabaseId: "1001",
                    body: "Root comment",
                    bodyText: "Root comment",
                    createdAt: "2026-11-18T00:00:00Z",
                    updatedAt: "2026-11-18T00:00:00Z",
                    url: "https://github.com/Owner/Repo/pull/7#discussion_r1001",
                    outdated: false,
                    author: {
                      __typename: "User",
                      login: "reviewer",
                      avatarUrl: "https://avatars.githubusercontent.com/u/9",
                    },
                  },
                ],
              },
            })),
          },
        },
      },
    },
  };
}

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
      if (customHandler) {
        const custom = customHandler(url, method, parsed);
        if (custom) return custom;
      }
      if (url.pathname === "/graphql" && method === "POST") {
        const queryText = String(parsed.query ?? "");
        const variables = (parsed.variables ?? {}) as Record<string, unknown>;
        if (queryText.startsWith("query PullDetail(")) {
          return Response.json(detailGraphqlResponse());
        }
        recorded.push({ method, pathname: url.pathname, body: parsed });
        if (queryText.startsWith("query VerifyPullReviewThread(")) {
          if (variables.id === "PRRT_extra_on_pr7") {
            return Response.json({
              data: {
                node: {
                  __typename: "PullRequestReviewThread",
                  id: "PRRT_extra_on_pr7",
                  pullRequest: {
                    number: 7,
                    repository: { nameWithOwner: "Owner/Repo" },
                  },
                },
              },
            });
          }
          if (variables.id === "PRRT_other_repo") {
            return Response.json({
              data: {
                node: {
                  __typename: "PullRequestReviewThread",
                  id: "PRRT_other_repo",
                  pullRequest: {
                    number: 7,
                    repository: { nameWithOwner: "Secret/OtherRepo" },
                  },
                },
              },
            });
          }
          return Response.json({ data: { node: null } });
        }
        if (queryText.startsWith("mutation ReplyPullReviewThread(")) {
          return Response.json({
            data: {
              addPullRequestReviewThreadReply: {
                comment: {
                  id: "PRRC_reply_1",
                  fullDatabaseId: "9007199254741100",
                  body: variables.body,
                  bodyText: variables.body,
                  createdAt: "2026-11-18T05:00:00Z",
                  updatedAt: "2026-11-18T05:00:00Z",
                  url: "https://github.com/Owner/Repo/pull/7#discussion_r9007199254741100",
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
        if (queryText.startsWith("mutation UnresolvePullReviewThread(")) {
          return Response.json({
            data: {
              unresolveReviewThread: {
                thread: {
                  id: variables.threadId,
                  isResolved: false,
                  resolvedBy: null,
                },
              },
            },
          });
        }
        if (queryText.startsWith("mutation MarkPullReady(")) {
          return Response.json({
            data: {
              markPullRequestReadyForReview: {
                pullRequest: {
                  id: variables.pullRequestId,
                  isDraft: false,
                  state: "OPEN",
                },
              },
            },
          });
        }
        if (queryText.startsWith("mutation ConvertPullToDraft(")) {
          return Response.json({
            data: {
              convertPullRequestToDraft: {
                pullRequest: {
                  id: variables.pullRequestId,
                  isDraft: true,
                  state: "OPEN",
                },
              },
            },
          });
        }
        if (queryText.startsWith("mutation MarkPullFileViewed(")) {
          return Response.json({
            data: {
              markFileAsViewed: {
                pullRequest: { id: variables.pullRequestId },
              },
            },
          });
        }
        if (queryText.startsWith("mutation UnmarkPullFileViewed(")) {
          return Response.json({
            data: {
              unmarkFileAsViewed: {
                pullRequest: { id: variables.pullRequestId },
              },
            },
          });
        }
      }
      if (url.pathname === "/repos/Owner/Repo/issues/7/comments" && method === "POST") {
        recorded.push({ method, pathname: url.pathname, body: parsed });
        return Response.json(
          {
            id: 55501,
            node_id: "IC_55501",
            body: parsed.body,
            created_at: "2026-11-18T06:00:00Z",
            updated_at: "2026-11-18T06:00:00Z",
            html_url: "https://github.com/Owner/Repo/pull/7#issuecomment-55501",
            author_association: "OWNER",
            user: {
              login: "owner",
              avatar_url: "https://avatars.githubusercontent.com/u/42",
              type: "User",
            },
          },
          { status: 201 },
        );
      }
      if (url.pathname === "/repos/Owner/Repo/pulls/7" && method === "PATCH") {
        recorded.push({ method, pathname: url.pathname, body: parsed });
        return Response.json({
          state: parsed.state,
          draft: prDraft,
        });
      }
      if (
        url.pathname === "/repos/Owner/Repo/pulls/7/update-branch" &&
        method === "PUT"
      ) {
        recorded.push({ method, pathname: url.pathname, body: parsed });
        return Response.json(
          { message: "Updating pull request branch." },
          { status: 202 },
        );
      }
      return undefined;
    },
  });
  globalThis.fetch = githubHttp.routeFetch(realFetch) as typeof fetch;
  actions = await import("./pull-actions");
});

after(async () => {
  globalThis.fetch = realFetch;
  await githubHttp.close();
});

beforeEach(() => {
  connectedToken = "test-private-user-token";
  prState = "OPEN";
  prDraft = false;
  prThreads = [{ id: "PRRT_owned", isResolved: false }];
  customHandler = null;
  recorded.length = 0;
});

const deps = () =>
  actions.pullActionsDependencies({ deadline: Date.now() + 25_000 });

test("replyToPullThread posts replies on owned threads, verifies out-of-window threads, and blocks cross-repo thread IDOR", async () => {
  const fast = await actions.replyToPullThread(
    "owner",
    {
      repo: "Owner/Repo",
      number: 7,
      threadId: "PRRT_owned",
      body: "Addressed!\n```suggestion\nconst y = 2;\n```",
    },
    deps(),
  );
  assert.equal(fast.kind, "replied");
  if (fast.kind === "replied") {
    assert.equal(fast.threadId, "PRRT_owned");
    assert.equal(fast.comment.databaseId, "9007199254741100");
    assert.equal(fast.comment.author, "owner");
    assert.ok(fast.comment.body.includes("```suggestion"));
  }
  assert.equal(recorded.length, 1);

  recorded.length = 0;
  const verifiedFallback = await actions.replyToPullThread(
    "owner",
    {
      repo: "Owner/Repo",
      number: 7,
      threadId: "PRRT_extra_on_pr7",
      body: "Beyond first 50 threads",
    },
    deps(),
  );
  assert.equal(verifiedFallback.kind, "replied");
  assert.equal(recorded.length, 2);

  recorded.length = 0;
  const idorBlocked = await actions.replyToPullThread(
    "owner",
    {
      repo: "Owner/Repo",
      number: 7,
      threadId: "PRRT_other_repo",
      body: "Attempt cross-repo reply",
    },
    deps(),
  );
  assert.deepEqual(idorBlocked, {
    kind: "refused",
    code: "githubThreadNotFound",
  });
  assert.equal(recorded.length, 1, "mutation must never run after IDOR mismatch");
});

test("a sparse reply keeps submitted text and applies the detail page's link and hunk limits", async () => {
  customHandler = (_url, _method, parsed) => {
    if (!String(parsed.query).startsWith("mutation ReplyPullReviewThread(")) return;
    return Response.json({ data: { addPullRequestReviewThreadReply: { comment: {
      id: "reply", diffHunk: "x".repeat(17000), url: "https://example.org/comment",
      author: { login: "owner", avatarUrl: "https://example.org/avatar" },
    } } } });
  };
  const reply = await actions.replyToPullThread("owner", {
    repo: "Owner/Repo", number: 7, threadId: "PRRT_owned", body: "Submitted text",
  }, deps());
  assert.equal(reply.kind, "replied");
  assert.equal(reply.comment.body, "Submitted text");
  assert.equal(reply.comment.bodyText, "Submitted text");
  assert.equal(reply.comment.url, null);
  assert.equal(reply.comment.authorAvatar, null);
  assert.equal(reply.comment.diffHunk?.length, 16384);
});

test("setPullThreadResolved resolves and unresolves threads and blocks cross-PR thread IDs", async () => {
  const resolved = await actions.setPullThreadResolved(
    "owner",
    { repo: "Owner/Repo", number: 7, threadId: "PRRT_owned", resolved: true },
    deps(),
  );
  assert.deepEqual(resolved, {
    kind: "updated",
    threadId: "PRRT_owned",
    isResolved: true,
    resolvedBy: "owner",
  });

  const unresolved = await actions.setPullThreadResolved(
    "owner",
    { repo: "Owner/Repo", number: 7, threadId: "PRRT_owned", resolved: false },
    deps(),
  );
  assert.deepEqual(unresolved, {
    kind: "updated",
    threadId: "PRRT_owned",
    isResolved: false,
    resolvedBy: null,
  });

  const wrongRepo = await actions.setPullThreadResolved(
    "owner",
    { repo: "Owner/Repo", number: 7, threadId: "PRRT_other_repo", resolved: true },
    deps(),
  );
  assert.deepEqual(wrongRepo, { kind: "refused", code: "githubThreadNotFound" });
});

test("postPullIssueComment posts top-level PR comments and maps provider refusals without leaking tokens", async () => {
  const posted = await actions.postPullIssueComment(
    "owner",
    { repo: "Owner/Repo", number: 7, body: "@Mergifyio queue" },
    deps(),
  );
  assert.equal(posted.kind, "commented");
  if (posted.kind === "commented") {
    assert.equal(posted.comment.id, "IC_55501");
    assert.equal(posted.comment.databaseId, "55501");
    assert.equal(posted.comment.body, "@Mergifyio queue");
    assert.equal(posted.comment.author, "owner");
  }
  assert.ok(!JSON.stringify(posted).includes("test-private-user-token"));

  customHandler = (url, method) => {
    if (url.pathname.endsWith("/issues/7/comments") && method === "POST") {
      return Response.json({ message: "Forbidden" }, { status: 403 });
    }
    return undefined;
  };
  assert.deepEqual(
    await actions.postPullIssueComment(
      "owner",
      { repo: "Owner/Repo", number: 7, body: "hi" },
      deps(),
    ),
    { kind: "refused", code: "githubReviewForbidden" },
  );
});

test("mutatePullLifecycle executes draft/ready, close/reopen, and update_branch with idempotency and safety guards", async () => {
  // Open -> Convert to draft
  const toDraft = await actions.mutatePullLifecycle(
    "owner",
    { repo: "Owner/Repo", number: 7, action: "convert_to_draft" },
    deps(),
  );
  assert.deepEqual(toDraft, {
    kind: "updated",
    action: "convert_to_draft",
    state: "draft",
    isDraft: true,
  });

  // Already open -> mark_ready is an idempotent no-op without calling GraphQL write
  recorded.length = 0;
  const alreadyReady = await actions.mutatePullLifecycle(
    "owner",
    { repo: "Owner/Repo", number: 7, action: "mark_ready" },
    deps(),
  );
  assert.deepEqual(alreadyReady, {
    kind: "updated",
    action: "mark_ready",
    state: "open",
    isDraft: false,
  });
  assert.equal(recorded.length, 0);

  // Draft -> Mark ready
  prDraft = true;
  const markedReady = await actions.mutatePullLifecycle(
    "owner",
    { repo: "Owner/Repo", number: 7, action: "mark_ready" },
    deps(),
  );
  assert.deepEqual(markedReady, {
    kind: "updated",
    action: "mark_ready",
    state: "open",
    isDraft: false,
  });

  // Close & Reopen
  prDraft = false;
  const closed = await actions.mutatePullLifecycle(
    "owner",
    { repo: "Owner/Repo", number: 7, action: "close" },
    deps(),
  );
  assert.deepEqual(closed, {
    kind: "updated",
    action: "close",
    state: "closed",
    isDraft: false,
  });

  prState = "CLOSED";
  prDraft = true;
  const reopened = await actions.mutatePullLifecycle(
    "owner",
    { repo: "Owner/Repo", number: 7, action: "reopen" },
    deps(),
  );
  assert.deepEqual(reopened, {
    kind: "updated",
    action: "reopen",
    state: "draft",
    isDraft: true,
  });

  // Update branch pinned to head SHA
  prState = "OPEN";
  prDraft = false;
  const updatedBranch = await actions.mutatePullLifecycle(
    "owner",
    {
      repo: "Owner/Repo",
      number: 7,
      action: "update_branch",
      expectedHeadSha: SHA,
    },
    deps(),
  );
  assert.deepEqual(updatedBranch, {
    kind: "updated",
    action: "update_branch",
    state: "open",
    isDraft: false,
    message: "Updating pull request branch.",
  });

  // Head moved refusal before provider write
  recorded.length = 0;
  const moved = await actions.mutatePullLifecycle(
    "owner",
    {
      repo: "Owner/Repo",
      number: 7,
      action: "update_branch",
      expectedHeadSha: OTHER_SHA,
    },
    deps(),
  );
  assert.deepEqual(moved, { kind: "refused", code: "githubPullHeadMoved" });
  assert.equal(recorded.length, 0);

  // Merge conflict 422 from GitHub on update-branch
  customHandler = (url, method) => {
    if (url.pathname.endsWith("/update-branch") && method === "PUT") {
      return Response.json(
        { message: "merge conflict between base and head" },
        { status: 422 },
      );
    }
    return undefined;
  };
  assert.deepEqual(
    await actions.mutatePullLifecycle(
      "owner",
      { repo: "Owner/Repo", number: 7, action: "update_branch", expectedHeadSha: SHA },
      deps(),
    ),
    { kind: "refused", code: "githubPullUpdateConflict" },
  );

  // Merged PR refuses every lifecycle mutation
  customHandler = null;
  prState = "MERGED";
  for (const action of ["mark_ready", "convert_to_draft", "close", "reopen", "update_branch"] as const) {
    assert.deepEqual(
      await actions.mutatePullLifecycle(
        "owner",
        { repo: "Owner/Repo", number: 7, action },
        deps(),
      ),
      { kind: "refused", code: "githubPullAlreadyMerged" },
    );
  }
});

test("setPullFileViewed syncs markFileAsViewed and unmarkFileAsViewed and maps GraphQL FORBIDDEN", async () => {
  const marked = await actions.setPullFileViewed(
    "owner",
    { repo: "Owner/Repo", number: 7, path: "lib/github/pull-detail.ts", viewed: true },
    deps(),
  );
  assert.deepEqual(marked, {
    kind: "updated",
    path: "lib/github/pull-detail.ts",
    viewed: true,
    state: "VIEWED",
  });

  const unmarked = await actions.setPullFileViewed(
    "owner",
    { repo: "Owner/Repo", number: 7, path: "lib/github/pull-detail.ts", viewed: false },
    deps(),
  );
  assert.deepEqual(unmarked, {
    kind: "updated",
    path: "lib/github/pull-detail.ts",
    viewed: false,
    state: "UNVIEWED",
  });

  customHandler = (url, method, parsed) => {
    if (
      url.pathname === "/graphql" &&
      method === "POST" &&
      String(parsed.query ?? "").startsWith("mutation MarkPullFileViewed(")
    ) {
      return Response.json({
        errors: [{ type: "FORBIDDEN", message: "Resource not accessible" }],
      });
    }
    return undefined;
  };
  assert.deepEqual(
    await actions.setPullFileViewed(
      "owner",
      { repo: "Owner/Repo", number: 7, path: "lib/github/pull-detail.ts", viewed: true },
      deps(),
    ),
    { kind: "refused", code: "githubReviewForbidden" },
  );
});

test("writes refuse cleanly when the person's own GitHub token is unavailable", async () => {
  const noTokenDeps = {
    ...deps(),
    detail: async (): Promise<PullDetail> => ({
      nodeId: "PR_node_7",
      url: "https://github.com/Owner/Repo/pull/7",
      title: "PR",
      state: "open",
      isDraft: false,
      repo: "Owner/Repo",
      number: 7,
      author: "owner",
      authorAvatar: null,
      updatedAt: "2026-11-18T00:00:00Z",
      createdAt: "2026-11-17T00:00:00Z",
      body: "",
      head: "feat",
      base: "main",
      headSha: SHA,
      checks: null,
      mergeState: "CLEAN",
      reviewDecision: null,
      labels: [],
      changedFiles: 1,
      mergeable: "MERGEABLE",
      checkRuns: [],
      moreChecks: false,
      reviews: [],
      reviewThreads: [],
    }),
  };
  connectedToken = null;
  assert.deepEqual(
    await actions.replyToPullThread(
      "owner",
      { repo: "Owner/Repo", number: 7, threadId: "PRRT_owned", body: "hi" },
      noTokenDeps,
    ),
    { kind: "refused", code: "githubReviewAuthorizationRequired" },
  );
  assert.deepEqual(
    await actions.mutatePullLifecycle(
      "owner",
      { repo: "Owner/Repo", number: 7, action: "close" },
      noTokenDeps,
    ),
    { kind: "refused", code: "githubPullAuthorizationRequired" },
  );
});
