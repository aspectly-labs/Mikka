import "../../tests/support/server-only.mjs";
import assert from "node:assert/strict";
import { after, before, beforeEach, mock, test } from "node:test";
import { startGitHubAccessHttp } from "../../tests/fakes/github-access-http.mjs";

mock.module(new URL("../auth.ts", import.meta.url).href, {
  namedExports: { auth: { api: {}, $context: Promise.resolve({ internalAdapter: { findAccounts: async () => [] } }) } },
});
mock.module(new URL("./app-config.ts", import.meta.url).href, {
  namedExports: { readGitHubAppConfig: async () => ({ id: "4840908", source: "database" }) },
});
mock.module(new URL("./connection.ts", import.meta.url).href, {
  namedExports: {
    githubConnectionToken: async (userId: string) => {
      assert.equal(userId, "owner");
      return { token: "test-private-token", githubAccountId: "42", expiresAt: null };
    },
  },
});
const sha = "a".repeat(40);
let body: () => unknown;
let variables: Record<string, unknown> = {};
let lastQuery = "";
let githubHttp: Awaited<ReturnType<typeof startGitHubAccessHttp>>;
let readPullDetail: typeof import("./pull-detail")["readPullDetail"];
const realFetch = globalThis.fetch;
before(async () => {
  githubHttp = await startGitHubAccessHttp({
    getUser: () => ({ id: 42, login: "owner" }),
    getRepositories: () => [{ id: 91, full_name: "Owner/Repo", private: true }],
    onRequest: (url, request, bodyText) => {
      if (url.pathname !== "/graphql" || request.method !== "POST") return undefined;
      const sent = JSON.parse(bodyText);
      assert.ok(sent.query.startsWith("query PullDetail("));
      assert.ok(!sent.query.includes("mutation"));
      lastQuery = sent.query;
      variables = sent.variables;
      return Response.json(body());
    },
  });
  globalThis.fetch = githubHttp.routeFetch(realFetch) as typeof fetch;
  ({ readPullDetail } = await import("./pull-detail"));
});
after(async () => {
  globalThis.fetch = realFetch;
  await githubHttp.close();
});
const pull = () => ({
  number: 7, title: "A PR", bodyText: "Body", state: "OPEN", isDraft: false,
  createdAt: "2026-11-17T00:00:00Z", updatedAt: "2026-11-18T00:00:00Z",
  additions: 3, deletions: 1, changedFiles: 2, headRefName: "fix", baseRefName: "main", headRefOid: sha,
  mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", reviewDecision: "APPROVED",
  author: { login: "dana", avatarUrl: "https://avatars.githubusercontent.com/u/1" },
  labels: { nodes: [{ name: "ui" }] },
  commits: { nodes: [{ commit: { oid: sha, statusCheckRollup: { state: "FAILURE", contexts: { pageInfo: { hasNextPage: true }, nodes: [
    { __typename: "CheckRun", name: "unit", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/x" },
    { __typename: "CheckRun", name: "lint", status: "IN_PROGRESS", conclusion: null, detailsUrl: null },
    { __typename: "StatusContext", context: "deploy", state: "SUCCESS", targetUrl: null },
    { __typename: "SomethingNew" },
  ] } } } }] },
  reviews: { nodes: [{ author: { login: "alex" }, state: "APPROVED", submittedAt: "2026-11-18T00:00:00Z" }] },
});
const response = (pr: unknown, databaseId = 91) => ({ data: { repository: { databaseId, nameWithOwner: "Owner/Repo", pullRequest: pr } } });
const read = () => readPullDetail("owner", "owner/repo", 7, { deadline: Date.now() + 25_000 });
beforeEach(() => { body = () => response(pull()); });

test("one PR reads its summary, its current head's checks and its reviews, with or without a task", async () => {
  const detail = await read();
  assert.deepEqual(variables, { owner: "Owner", name: "Repo", number: 7 });
  assert.equal(detail.url, "https://github.com/Owner/Repo/pull/7");
  assert.equal(detail.headSha, sha);
  assert.equal(detail.baseSha, undefined);
  assert.equal(detail.head, "fix");
  assert.deepEqual(detail.checkRuns.map((check) => [check.name, check.state]), [["unit", "failure"], ["lint", "pending"], ["deploy", "success"]]);
  assert.equal(detail.moreChecks, true);
  assert.deepEqual(detail.reviews, [{ author: "alex", state: "APPROVED", submittedAt: "2026-11-18T00:00:00Z" }]);
  assert.ok(!JSON.stringify(detail).includes("test-private-token"));
});

test("exposes optional baseSha from baseRefOid and rejects malformed baseRefOid values", async () => {
  const baseSha = "b".repeat(40);
  body = () => response({ ...pull(), baseRefOid: baseSha });
  const detail = await read();
  assert.ok(lastQuery.includes("baseRefOid"));
  assert.equal(detail.baseSha, baseSha);

  body = () => response({ ...pull(), baseRefOid: null });
  const nullBase = await read();
  assert.equal(nullBase.baseSha, null);

  body = () => response({ ...pull(), baseRefOid: "not-a-sha" });
  await assert.rejects(read(), { message: "githubUnavailable" });
});

test("checks of an older head are not reported as this head's", async () => {
  body = () => {
    const pr = pull();
    pr.commits.nodes[0].commit.oid = "b".repeat(40);
    return response(pr);
  };
  const detail = await read();
  assert.deepEqual(detail.checkRuns, []);
  assert.equal(detail.checks, null);
});

test("another repository's identity or a missing PR is refused, never read", async () => {
  body = () => response(pull(), 92);
  await assert.rejects(read(), { message: "githubRepositoryForbidden" });
  body = () => response(null);
  await assert.rejects(read(), { message: "githubPullRequestInvalid" });
  body = () => ({ ...response(pull()), errors: [{ message: "private" }] });
  await assert.rejects(read(), { message: "githubUnavailable" });
});

test("commits and review threads are included when GitHub reports them", async () => {
  body = () =>
    response({
      ...pull(),
      commitList: {
        totalCount: 3,
        nodes: [
          {
            commit: {
              oid: sha,
              abbreviatedOid: "aaaaaaa",
              messageHeadline: "feat: align PR sidebar",
              committedDate: "2026-11-18T00:00:00Z",
              url: "https://github.com/Owner/Repo/commit/" + sha,
              author: { name: "Alex", user: { login: "alexj11324" } },
            },
          },
        ],
      },
      reviewThreads: {
        nodes: [
          {
            isResolved: false,
            path: "web/components/workspace/pull-preview.tsx",
            line: 42,
            comments: {
              nodes: [
                {
                  id: "c1",
                  bodyText: "Please keep the commit selector visible.",
                  createdAt: "2026-11-18T01:00:00Z",
                  author: { login: "reviewer" },
                },
              ],
            },
          },
        ],
      },
    });
  const detail = await read();
  assert.ok(lastQuery.includes("commitList: commits(last: 25)"));
  assert.ok(lastQuery.includes("reviewThreads(first: 50)"));
  assert.ok(lastQuery.includes("comments(first: 50)"));
  assert.ok(!lastQuery.includes("comments(first: 1)"));
  assert.ok(lastQuery.includes("issueComments: comments(last: 100)"));
  assert.equal(detail.commitCount, 3);
  assert.equal(detail.moreCommits, true);
  assert.equal(detail.commits?.[0]?.shortOid, "aaaaaaa");
  assert.equal(detail.commits?.[0]?.author, "alexj11324");
  assert.equal(detail.comments?.length, 1);
  assert.equal(detail.comments?.[0]?.path, "web/components/workspace/pull-preview.tsx");
  assert.equal(detail.comments?.[0]?.resolved, false);
});

test("reads top-level issueComments, full reviewThread reply chains, merge settings, reviewRequests, autoMergeRequest, and viewedFiles", async () => {
  body = () => ({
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
          ...pull(),
          id: "PR_kwDO123",
          body: "## Summary\n\nMarkdown body",
          viewerCanUpdateBranch: true,
          isInMergeQueue: true,
          isMergeQueueEnabled: true,
          mergeQueue: { id: "MQ_1", url: "https://github.com/Owner/Repo/queue/main" },
          mergeQueueEntry: { id: "MQE_1", position: 2, state: "AWAITING_CHECKS", estimatedTimeToMerge: 180 },
          autoMergeRequest: {
            enabledAt: "2026-11-18T02:00:00Z",
            mergeMethod: "SQUASH",
            enabledBy: { login: "alex" },
          },
          labels: {
            totalCount: 2,
            nodes: [
              { name: "ui", color: "0e8a16", description: "UI work" },
              { name: "p0", color: "d93f0b", description: null },
            ],
          },
          reviewRequests: {
            totalCount: 3,
            pageInfo: { hasNextPage: true },
            nodes: [
              { requestedReviewer: { __typename: "User", login: "bob", name: "Bob", avatarUrl: "https://avatars.githubusercontent.com/u/2" } },
              { requestedReviewer: { __typename: "Team", name: "Core", slug: "core", avatarUrl: "https://evil.example/avatar.png" } },
              { requestedReviewer: { __typename: "Bot", login: "copilot-swe-agent", avatarUrl: "https://avatars.githubusercontent.com/in/1" } },
            ],
          },
          commits: {
            nodes: [
              {
                commit: {
                  oid: sha,
                  statusCheckRollup: {
                    state: "FAILURE",
                    contexts: {
                      pageInfo: { hasNextPage: false },
                      nodes: [
                        {
                          __typename: "CheckRun",
                          id: "CR_1",
                          databaseId: 9001,
                          name: "unit-tests",
                          status: "COMPLETED",
                          conclusion: "FAILURE",
                          detailsUrl: "https://github.com/Owner/Repo/actions/runs/100/job/9001",
                          title: "2 tests failed",
                          summary: "lib/foo.test.ts failed",
                          startedAt: "2026-11-18T00:00:00Z",
                          completedAt: "2026-11-18T00:02:00Z",
                          checkSuite: { app: { name: "GitHub Actions", slug: "github-actions" } },
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
          issueComments: {
            totalCount: 105,
            pageInfo: { hasPreviousPage: true, hasNextPage: false },
            nodes: [
              {
                id: "IC_1",
                fullDatabaseId: "9007199254740995",
                body: "@Mergifyio queue",
                bodyText: "@Mergifyio queue",
                createdAt: "2026-11-18T03:00:00Z",
                updatedAt: "2026-11-18T03:00:00Z",
                url: "https://github.com/Owner/Repo/pull/7#issuecomment-1",
                isMinimized: false,
                authorAssociation: "OWNER",
                author: { __typename: "User", login: "alex", avatarUrl: "https://avatars.githubusercontent.com/u/10" },
              },
              {
                id: "IC_2",
                fullDatabaseId: "9007199254740996",
                body: "**Mergify**: queued",
                bodyText: "Mergify: queued",
                createdAt: "2026-11-18T03:01:00Z",
                updatedAt: "2026-11-18T03:01:00Z",
                url: "https://evil.example/comment",
                isMinimized: false,
                authorAssociation: "NONE",
                author: { __typename: "Bot", login: "mergify[bot]", avatarUrl: "https://avatars.githubusercontent.com/in/10562" },
              },
            ],
          },
          reviews: {
            totalCount: 52,
            pageInfo: { hasPreviousPage: true, hasNextPage: false },
            nodes: [
              {
                id: "PRR_1",
                fullDatabaseId: "7001",
                author: { __typename: "User", login: "alex", avatarUrl: "https://avatars.githubusercontent.com/u/10" },
                state: "APPROVED",
                body: "**LGTM**",
                bodyText: "LGTM",
                submittedAt: "2026-11-18T02:00:00Z",
                url: "https://github.com/Owner/Repo/pull/7#pullrequestreview-7001",
              },
            ],
          },
          reviewThreads: {
            totalCount: 60,
            pageInfo: { hasNextPage: true },
            nodes: [
              {
                id: "PRRT_1",
                isResolved: false,
                isOutdated: false,
                isCollapsed: false,
                resolvedBy: null,
                path: "lib/github/pull-detail.ts",
                line: 42,
                originalLine: 40,
                startLine: 40,
                originalStartLine: 38,
                diffSide: "RIGHT",
                startDiffSide: "RIGHT",
                comments: {
                  totalCount: 53,
                  pageInfo: { hasNextPage: true },
                  nodes: [
                    {
                      id: "PRRC_1",
                      fullDatabaseId: "8001",
                      body: "First comment\n```suggestion\nconst x = 1;\n```",
                      bodyText: "First comment",
                      createdAt: "2026-11-18T01:00:00Z",
                      updatedAt: "2026-11-18T01:00:00Z",
                      url: "https://github.com/Owner/Repo/pull/7#discussion_r8001",
                      outdated: false,
                      author: { __typename: "User", login: "reviewer", avatarUrl: "https://avatars.githubusercontent.com/u/3" },
                    },
                    {
                      id: "PRRC_2",
                      fullDatabaseId: "8002",
                      body: "Done in latest commit!",
                      bodyText: "Done in latest commit!",
                      createdAt: "2026-11-18T01:05:00Z",
                      updatedAt: "2026-11-18T01:05:00Z",
                      url: "https://github.com/Owner/Repo/pull/7#discussion_r8002",
                      outdated: false,
                      author: { __typename: "User", login: "dana", avatarUrl: "https://avatars.githubusercontent.com/u/1" },
                    },
                  ],
                },
              },
            ],
          },
          files: {
            totalCount: 2,
            pageInfo: { hasNextPage: false },
            nodes: [
              { path: "lib/github/pull-detail.ts", viewerViewedState: "VIEWED" },
              { path: "lib/github/pull-review.ts", viewerViewedState: "UNVIEWED" },
            ],
          },
        },
      },
    },
  });

  const detail = await read();
  assert.equal(detail.nodeId, "PR_kwDO123");
  assert.equal(detail.isDraft, false);
  assert.equal(detail.bodyMarkdown, "## Summary\n\nMarkdown body");
  assert.equal(detail.viewerCanUpdateBranch, true);
  assert.equal(detail.isInMergeQueue, true);
  assert.equal(detail.isMergeQueueEnabled, true);
  assert.deepEqual(detail.mergeQueue, { id: "MQ_1", url: "https://github.com/Owner/Repo/queue/main" });
  assert.deepEqual(detail.mergeQueueEntry, { id: "MQE_1", position: 2, state: "AWAITING_CHECKS", estimatedTimeToMerge: 180 });
  assert.deepEqual(detail.autoMergeRequest, {
    enabledAt: "2026-11-18T02:00:00Z",
    enabledBy: "alex",
    mergeMethod: "squash",
  });
  assert.deepEqual(detail.mergeSettings, {
    mergeCommitAllowed: true,
    squashMergeAllowed: true,
    rebaseMergeAllowed: false,
    autoMergeAllowed: true,
    deleteBranchOnMerge: true,
    allowedMethods: ["merge", "squash"],
    mergeQueueEnabled: true,
    mergeQueueUrl: "https://github.com/Owner/Repo/queue/main",
  });
  assert.deepEqual(detail.labels, ["ui", "p0"]);
  assert.deepEqual(detail.labelDetails, [
    { name: "ui", color: "0e8a16", description: "UI work" },
    { name: "p0", color: "d93f0b", description: null },
  ]);
  assert.equal(detail.reviewRequestsCount, 3);
  assert.equal(detail.moreReviewRequests, true);
  assert.equal(detail.reviewRequests?.[0]?.kind, "user");
  assert.equal(detail.reviewRequests?.[1]?.kind, "team");
  assert.equal(detail.reviewRequests?.[1]?.avatarUrl, null);
  assert.equal(detail.reviewRequests?.[2]?.kind, "bot");

  assert.equal(detail.checkRuns[0]?.id, "9001");
  assert.equal(detail.checkRuns[0]?.title, "2 tests failed");
  assert.equal(detail.checkRuns[0]?.summary, "lib/foo.test.ts failed");
  assert.equal(detail.checkRuns[0]?.appSlug, "github-actions");

  assert.equal(detail.issueCommentsCount, 105);
  assert.equal(detail.moreIssueComments, true);
  assert.equal(detail.issueComments?.length, 2);
  assert.equal(detail.issueComments?.[0]?.databaseId, "9007199254740995");
  assert.equal(detail.issueComments?.[1]?.authorType, "Bot");
  assert.equal(detail.issueComments?.[1]?.url, null);

  assert.equal(detail.reviewsCount, 52);
  assert.equal(detail.moreReviews, true);
  assert.equal(detail.reviews[0]?.bodyMarkdown, "**LGTM**");

  assert.equal(detail.reviewThreadsCount, 60);
  assert.equal(detail.moreReviewThreads, true);
  assert.equal(detail.reviewThreads?.length, 1);
  assert.equal(detail.reviewThreads?.[0]?.id, "PRRT_1");
  assert.equal(detail.reviewThreads?.[0]?.comments.length, 2);
  assert.equal(detail.reviewThreads?.[0]?.totalComments, 53);
  assert.equal(detail.reviewThreads?.[0]?.hasMoreComments, true);
  assert.equal(detail.reviewThreads?.[0]?.startLine, 40);
  assert.equal(detail.reviewThreads?.[0]?.side, "RIGHT");
  assert.equal(detail.comments?.[0]?.threadId, "PRRT_1");
  assert.equal(detail.comments?.[0]?.replyCount, 52);
  assert.equal(detail.comments?.[0]?.totalComments, 53);
  assert.equal(detail.comments?.[0]?.hasMoreComments, true);

  assert.deepEqual(detail.viewedFiles, [
    { path: "lib/github/pull-detail.ts", state: "VIEWED" },
    { path: "lib/github/pull-review.ts", state: "UNVIEWED" },
  ]);
  assert.equal(detail.moreViewedFiles, false);
});

test("long review paths and malformed supplemental commit data never break PR reads", async () => {
  const longPath = "nested/".repeat(144) + "file.ts";
  assert.ok(longPath.length > 1000 && longPath.length <= 1024);
  body = () =>
    response({
      ...pull(),
      commitList: { totalCount: "bad" },
      reviewThreads: {
        nodes: [
          {
            isResolved: false,
            path: longPath,
            line: 10,
            comments: {
              nodes: [
                {
                  id: "c-long",
                  bodyText: "Looks good",
                  createdAt: "2026-11-18T01:00:00Z",
                  author: { login: "reviewer" },
                },
              ],
            },
          },
        ],
      },
    });
  const detail = await read();
  assert.equal(detail.headSha, sha);
  assert.equal(detail.commits, undefined);
  assert.equal(detail.comments?.[0]?.path, longPath);
});

test("commit co-authors, commit diff-stats, and outdated review thread diffHunk parse and deduplicate cleanly", async () => {
  const hunk = "@@ -10,4 +10,5 @@ export function read() {\n-  return old;\n+  return next;\n }";
  body = () =>
    response({
      ...pull(),
      commitList: {
        totalCount: 4,
        pageInfo: { hasPreviousPage: false, hasNextPage: false },
        nodes: [
          {
            commit: {
              oid: sha,
              abbreviatedOid: "aaaaaaa",
              messageHeadline: "feat: dual agent + human co-authored commit",
              committedDate: "2026-11-18T00:00:00Z",
              url: "https://github.com/Owner/Repo/commit/" + sha,
              additions: 48,
              deletions: 12,
              changedFilesIfAvailable: 3,
              author: { name: "Mikka Agent", avatarUrl: "https://avatars.githubusercontent.com/in/999", user: null },
              authors: {
                nodes: [
                  { name: "Mikka Agent", avatarUrl: "https://avatars.githubusercontent.com/in/999", user: null },
                  { name: "Alex", avatarUrl: "https://evil.example/avatar.png", user: { login: "alexj11324", avatarUrl: "https://avatars.githubusercontent.com/u/10" } },
                  null,
                ],
              },
            },
          },
          {
            commit: {
              oid: "b".repeat(40),
              abbreviatedOid: "bbbbbbb",
              messageHeadline: "fix: deduplicate repeated co-author entries",
              committedDate: "2026-11-18T01:00:00Z",
              url: "https://github.com/Owner/Repo/commit/" + "b".repeat(40),
              additions: 5,
              deletions: 0,
              changedFilesIfAvailable: null,
              authors: {
                nodes: [
                  { name: "Alex", avatarUrl: null, user: { login: "alexj11324", avatarUrl: null } },
                  { name: "Alex Jiang", avatarUrl: null, user: { login: "ALEXJ11324", avatarUrl: "https://avatars.githubusercontent.com/u/10" } },
                  { name: "Mikka Agent", avatarUrl: null, user: null },
                  { name: "mikka agent", avatarUrl: "https://avatars.githubusercontent.com/in/999", user: null },
                ],
              },
            },
          },
          {
            commit: {
              oid: "c".repeat(40),
              abbreviatedOid: "ccccccc",
              messageHeadline: "chore: legacy single author without user login",
              committedDate: "2026-11-18T02:00:00Z",
              url: "https://github.com/Owner/Repo/commit/" + "c".repeat(40),
              author: { name: "Release Bot", avatarUrl: "https://evil.example/bot.png", user: null },
            },
          },
        ],
      },
      reviewThreads: {
        totalCount: 1,
        pageInfo: { hasNextPage: false },
        nodes: [
          {
            id: "PRRT_outdated",
            isResolved: false,
            isOutdated: true,
            isCollapsed: false,
            resolvedBy: null,
            path: "lib/github/pull-detail.ts",
            line: null,
            originalLine: 12,
            startLine: null,
            originalStartLine: 10,
            diffSide: "RIGHT",
            startDiffSide: "RIGHT",
            comments: {
              totalCount: 2,
              pageInfo: { hasNextPage: false },
              nodes: [
                {
                  id: "PRRC_old_1",
                  fullDatabaseId: "9001",
                  body: "This line moved in a later commit.",
                  bodyText: "This line moved in a later commit.",
                  diffHunk: hunk,
                  createdAt: "2026-11-18T01:00:00Z",
                  updatedAt: "2026-11-18T01:00:00Z",
                  url: "https://github.com/Owner/Repo/pull/7#discussion_r9001",
                  outdated: true,
                  author: { __typename: "User", login: "reviewer", avatarUrl: "https://avatars.githubusercontent.com/u/3" },
                },
                {
                  id: "PRRC_old_2",
                  fullDatabaseId: "9002",
                  body: "Rebased and updated.",
                  bodyText: "Rebased and updated.",
                  diffHunk: hunk,
                  createdAt: "2026-11-18T01:10:00Z",
                  updatedAt: "2026-11-18T01:10:00Z",
                  url: "https://github.com/Owner/Repo/pull/7#discussion_r9002",
                  outdated: true,
                  author: { __typename: "User", login: "dana", avatarUrl: "https://avatars.githubusercontent.com/u/1" },
                },
              ],
            },
          },
        ],
      },
    });

  const detail = await read();
  assert.ok(lastQuery.includes("changedFilesIfAvailable"));
  assert.ok(lastQuery.includes("authors(first: 4)"));
  assert.ok(lastQuery.includes("diffHunk"));

  // Commit 0: dual Agent + Human co-authors + diff stats
  const dual = detail.commits?.[0];
  assert.equal(dual?.author, "Mikka Agent");
  assert.equal(dual?.additions, 48);
  assert.equal(dual?.deletions, 12);
  assert.equal(dual?.changedFiles, 3);
  assert.deepEqual(dual?.authors, [
    { login: null, name: "Mikka Agent", avatarUrl: "https://avatars.githubusercontent.com/in/999" },
    { login: "alexj11324", name: "Alex", avatarUrl: "https://avatars.githubusercontent.com/u/10" },
  ]);

  // Commit 1: case-insensitive deduplication preserving order and backfilling missing avatarUrl; null changedFilesIfAvailable omitted
  const deduped = detail.commits?.[1];
  assert.equal(deduped?.author, "alexj11324");
  assert.equal(deduped?.additions, 5);
  assert.equal(deduped?.deletions, 0);
  assert.equal("changedFiles" in (deduped ?? {}), false);
  assert.deepEqual(deduped?.authors, [
    { login: "alexj11324", name: "Alex", avatarUrl: "https://avatars.githubusercontent.com/u/10" },
    { login: null, name: "Mikka Agent", avatarUrl: "https://avatars.githubusercontent.com/in/999" },
  ]);

  // Commit 2: fallback from primary author without user.login and untrusted avatar stripped
  const legacy = detail.commits?.[2];
  assert.equal(legacy?.author, "Release Bot");
  assert.deepEqual(legacy?.authors, [
    { login: null, name: "Release Bot", avatarUrl: null },
  ]);

  // Outdated review thread preserves isOutdated, originalLine, and diffHunk on thread & comments
  const thread = detail.reviewThreads?.[0];
  assert.equal(thread?.id, "PRRT_outdated");
  assert.equal(thread?.isOutdated, true);
  assert.equal(thread?.line, null);
  assert.equal(thread?.originalLine, 12);
  assert.equal(thread?.diffHunk, hunk);
  assert.equal(thread?.comments[0]?.outdated, true);
  assert.equal(thread?.comments[0]?.diffHunk, hunk);
  assert.equal(thread?.comments[1]?.author, "dana");
});
