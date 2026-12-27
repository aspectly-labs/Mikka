import assert from "node:assert/strict";
import { test } from "node:test";
import {
  pullFilesQuery,
  pullFileViewedInput,
  pullIssueCommentInput,
  pullLifecycleInput,
  pullReviewInput,
  pullThreadReplyInput,
  pullThreadResolveInput,
  pullPageInput,
} from "./pull-directory";

test("input bounds reject URLs, arbitrary states, huge cursors and path traversal", () => {
  for (const input of [
    { repo: "https://github.com/Owner/Repo" },
    { repo: "Owner/../Repo" },
    { repo: "Owner/Repo", view: "green" },
    { repo: "Owner/Repo", cursor: "x".repeat(1025) },
  ])
    assert.equal(pullPageInput.safeParse(input).success, false);
  assert.deepEqual(pullPageInput.parse({ repo: "Owner/Repo" }), {
    repo: "Owner/Repo",
    cursor: null,
    view: "open",
    since: null,
  });
});

test("pull files require a repository and a canonical positive PR number", () => {
  for (const query of [
    { repo: "Owner/Repo", number: "0" },
    { repo: "Owner/Repo", number: "-7" },
    { repo: "Owner/Repo", number: "7.5" },
    { repo: "Owner/Repo", number: "https://github.com/Owner/Repo/pull/7" },
    { repo: "Owner/Repo", number: 7 },
    { repo: "Owner/Repo", number: "7", cursor: "next" },
  ])
    assert.equal(
      pullFilesQuery.safeParse(query).success,
      false,
      String(query.number),
    );
  assert.deepEqual(pullFilesQuery.parse({ repo: "Owner/Repo", number: "7" }), {
    repo: "Owner/Repo",
    number: "7",
  });
});

test("pullReviewInput supports APPROVE, REQUEST_CHANGES, and COMMENT with backward-compatible defaults", () => {
  const headSha = "a".repeat(40);
  assert.deepEqual(
    pullReviewInput.parse({ repo: "Owner/Repo", number: 7, body: "Please add a test" }),
    { repo: "Owner/Repo", number: 7, event: "REQUEST_CHANGES", body: "Please add a test" },
  );
  assert.deepEqual(
    pullReviewInput.parse({ repo: "Owner/Repo", number: 7, event: "APPROVE", expectedHeadSha: headSha }),
    { repo: "Owner/Repo", number: 7, event: "APPROVE", body: "", expectedHeadSha: headSha },
  );
  assert.deepEqual(
    pullReviewInput.parse({ repo: "Owner/Repo", number: 7, event: "APPROVE", body: "   ", expectedHeadSha: headSha }),
    { repo: "Owner/Repo", number: 7, event: "APPROVE", body: "", expectedHeadSha: headSha },
  );
  assert.deepEqual(
    pullReviewInput.parse({ repo: "Owner/Repo", number: 7, event: "APPROVE", body: "LGTM", expectedHeadSha: headSha }),
    { repo: "Owner/Repo", number: 7, event: "APPROVE", body: "LGTM", expectedHeadSha: headSha },
  );
  assert.deepEqual(
    pullReviewInput.parse({ repo: "Owner/Repo", number: 7, event: "COMMENT", body: "Question on line 10" }),
    { repo: "Owner/Repo", number: 7, event: "COMMENT", body: "Question on line 10" },
  );
  for (const bad of [
    { repo: "Owner/Repo", number: 7, body: "" },
    { repo: "Owner/Repo", number: 7, body: "   " },
    { repo: "Owner/Repo", number: 7, event: "REQUEST_CHANGES", body: "" },
    { repo: "Owner/Repo", number: 7, event: "COMMENT", body: "   " },
    { repo: "Owner/Repo", number: 7, event: "COMMENT" },
    { repo: "Owner/Repo", number: 7, event: "APPROVE" },
    { repo: "Owner/Repo", number: 7, event: "APPROVE", expectedHeadSha: "not-a-sha" },
    { repo: "Owner/Repo", number: 7, event: "DISMISS", body: "no" },
    { repo: "Owner/Repo", number: 7, event: "APPROVE", expectedHeadSha: headSha, extra: true },
  ]) {
    assert.equal(pullReviewInput.safeParse(bad).success, false, JSON.stringify(bad));
  }
});

test("pullReviewInput supports multi-comment reviews with suggestion blocks and validates inline anchors", () => {
  const suggestionBody = "Avoid mutation:\n```suggestion\n  const next = [...items];\n```";
  const parsed = pullReviewInput.parse({
    repo: "Owner/Repo",
    number: 7,
    event: "COMMENT",
    comments: [
      { path: "src/index.ts", line: 42, body: suggestionBody },
      { path: "src/index.ts", line: 50, side: "LEFT", startLine: 48, startSide: "LEFT", body: "Extract helper" },
    ],
  });
  assert.equal(parsed.body, "");
  assert.equal(parsed.comments?.length, 2);
  assert.equal(parsed.comments?.[0]?.side, "RIGHT");
  assert.equal(parsed.comments?.[0]?.body, suggestionBody);
  assert.equal(parsed.comments?.[1]?.startLine, 48);

  for (const bad of [
    { repo: "Owner/Repo", number: 7, event: "COMMENT", comments: [] },
    { repo: "Owner/Repo", number: 7, event: "COMMENT", comments: [{ path: "../secret.ts", line: 1, body: "nope" }] },
    { repo: "Owner/Repo", number: 7, event: "COMMENT", comments: [{ path: "/abs.ts", line: 1, body: "nope" }] },
    { repo: "Owner/Repo", number: 7, event: "COMMENT", comments: [{ path: "src/a.ts", line: 5, startLine: 8, body: "inverted" }] },
    { repo: "Owner/Repo", number: 7, event: "COMMENT", comments: [{ path: "src/a.ts", line: 5, body: "   " }] },
  ]) {
    assert.equal(pullReviewInput.safeParse(bad).success, false, JSON.stringify(bad));
  }
});

test("thread reply, thread resolve, issue comment, lifecycle, and file viewed schemas validate strictly", () => {
  const headSha = "a".repeat(40);
  assert.equal(
    pullThreadReplyInput.parse({ repo: "Owner/Repo", number: 7, threadId: "PRRT_kwDO123=", body: "Fixed in next commit" }).threadId,
    "PRRT_kwDO123=",
  );
  assert.equal(
    pullThreadResolveInput.parse({ repo: "Owner/Repo", number: 7, threadId: "PRRT_kwDO123=", resolved: true }).resolved,
    true,
  );
  assert.equal(
    pullIssueCommentInput.parse({ repo: "Owner/Repo", number: 7, body: "@Mergifyio queue" }).body,
    "@Mergifyio queue",
  );
  for (const action of ["mark_ready", "convert_to_draft", "close", "reopen", "update_branch"] as const) {
    assert.equal(
      pullLifecycleInput.parse({ repo: "Owner/Repo", number: 7, action, expectedHeadSha: headSha }).action,
      action,
    );
  }
  assert.equal(
    pullFileViewedInput.parse({ repo: "Owner/Repo", number: 7, path: ".github/workflows/ci.yml", viewed: true }).viewed,
    true,
  );

  for (const bad of [
    () => pullThreadReplyInput.safeParse({ repo: "Owner/Repo", number: 7, threadId: "bad id!", body: "hi" }),
    () => pullThreadReplyInput.safeParse({ repo: "Owner/Repo", number: 7, threadId: "PRRT_1", body: "   " }),
    () => pullThreadResolveInput.safeParse({ repo: "Owner/Repo", number: 7, threadId: "PRRT_1", resolved: "yes" }),
    () => pullIssueCommentInput.safeParse({ repo: "Owner/Repo", number: 7, body: "" }),
    () => pullLifecycleInput.safeParse({ repo: "Owner/Repo", number: 7, action: "merge" }),
    () => pullLifecycleInput.safeParse({ repo: "Owner/Repo", number: 7, action: "update_branch", expectedHeadSha: "short" }),
    () => pullFileViewedInput.safeParse({ repo: "Owner/Repo", number: 7, path: "../escape.ts", viewed: true }),
    () => pullFileViewedInput.safeParse({ repo: "Owner/Repo", number: 7, path: "a\\b.ts", viewed: true }),
  ]) {
    assert.equal(bad().success, false);
  }
});
