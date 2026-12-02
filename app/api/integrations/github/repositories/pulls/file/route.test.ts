import assert from "node:assert/strict";
import { before, beforeEach, mock, test } from "node:test";

const BASE_SHA = "a".repeat(40);
const HEAD_SHA = "b".repeat(40);
let owner: string | null = "owner";
let result: unknown = {
  oldFile: { name: "src/app.ts", contents: "const a = 1\n" },
  newFile: { name: "src/app.ts", contents: "const a = 2\n" },
};
let failure: Error | null = null;
const calls: unknown[][] = [];
const stub = (path: string, namedExports: Record<string, unknown>) =>
  mock.module(new URL(path, import.meta.url).href, { namedExports });

stub("../../../../../../../lib/auth.ts", {
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        calls.push(["session", headers]);
        return owner ? { user: { id: owner }, session: { id: 'owner-session' } } : null;
      },
    },
  },
});
stub("../../../../../../../lib/desktop-rpc/handler.ts", {
  humanSessionHeaders: (request: Request) => request.headers,
});
stub("../../../../../../../lib/request-log.ts", {
  noteLogUser: () => {}, noteLogRpcAction: () => {}, withRequestLog: (_path: string, handler: unknown) => handler,
});
class MockGitHubAccessError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(code);
  }
}

stub("../../../../../../../lib/github/user-access.ts", {
  GitHubAccessError: MockGitHubAccessError,
  readPullRequestFileContents: async (
    userId: string,
    repo: string,
    input: { baseSha: string; headSha: string; path: string; oldPath?: string },
  ) => {
    calls.push(["read", userId, repo, input]);
    if (failure) throw failure;
    return result;
  },
});

let route: typeof import("./route");
before(async () => {
  route = await import("./route");
});
beforeEach(() => {
  owner = "owner";
  result = {
    oldFile: { name: "src/app.ts", contents: "const a = 1\n" },
    newFile: { name: "src/app.ts", contents: "const a = 2\n" },
  };
  failure = null;
  calls.length = 0;
});

const request = (
  query = `?repo=Owner%2FRepo&baseSha=${BASE_SHA}&headSha=${HEAD_SHA}&path=src%2Fapp.ts`,
) =>
  new Request(
    "https://mikka.example/api/integrations/github/repositories/pulls/file" +
      query,
    { headers: { cookie: "session=synthetic" } },
  );

test("reads base and head contents for one changed file for the authenticated owner", async () => {
  const response = await route.GET(request());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), result);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(calls[1], [
    "read",
    "owner",
    "Owner/Repo",
    { baseSha: BASE_SHA, headSha: HEAD_SHA, path: "src/app.ts" },
  ]);

  const renamed = await route.GET(
    request(
      `?repo=Owner%2FRepo&baseSha=${BASE_SHA}&headSha=${HEAD_SHA}&path=src%2Fnew.ts&oldPath=src%2Fold.ts`,
    ),
  );
  assert.equal(renamed.status, 200);
  assert.deepEqual(calls[3], [
    "read",
    "owner",
    "Owner/Repo",
    { baseSha: BASE_SHA, headSha: HEAD_SHA, path: "src/new.ts", oldPath: "src/old.ts" },
  ]);
});

test("requires a human session and rejects traversal, non-sha, or extra parameters", async () => {
  owner = null;
  assert.equal((await route.GET(request())).status, 401);
  owner = "owner";
  for (const query of [
    `?repo=../repo&baseSha=${BASE_SHA}&headSha=${HEAD_SHA}&path=src%2Fapp.ts`,
    `?repo=Owner%2FRepo&baseSha=main&headSha=${HEAD_SHA}&path=src%2Fapp.ts`,
    `?repo=Owner%2FRepo&baseSha=${BASE_SHA}&headSha=HEAD&path=src%2Fapp.ts`,
    `?repo=Owner%2FRepo&baseSha=${BASE_SHA}&headSha=${HEAD_SHA}&path=..%2Fsecret`,
    `?repo=Owner%2FRepo&baseSha=${BASE_SHA}&headSha=${HEAD_SHA}&path=%2Fetc%2Fpasswd`,
    `?repo=Owner%2FRepo&baseSha=${BASE_SHA}&headSha=${HEAD_SHA}&path=src%2Fapp.ts&oldPath=..%2Fsecret`,
    `?repo=Owner%2FRepo&baseSha=${BASE_SHA}&headSha=${HEAD_SHA}&path=src%2Fapp.ts&extra=1`,
    `?repo=Owner%2FRepo&baseSha=${BASE_SHA}&headSha=${HEAD_SHA}&path=src%2Fapp.ts&path=b.ts`,
  ]) {
    assert.equal(
      (await route.GET(request(query))).status,
      400,
      query.slice(0, 120),
    );
  }
  assert.equal(calls.filter((call) => call[0] === "read").length, 0);
});

test("returns bounded provider errors without source bodies", async () => {
  failure = new MockGitHubAccessError("githubRepositoryForbidden", 403);
  const forbidden = await route.GET(request());
  assert.equal(forbidden.status, 403);
  assert.deepEqual(await forbidden.json(), { error: "githubRepositoryForbidden" });

  failure = new Error("secret upstream response body");
  const unknown = await route.GET(request());
  assert.equal(unknown.status, 502);
  assert.deepEqual(await unknown.json(), { error: "githubUnavailable" });
});
