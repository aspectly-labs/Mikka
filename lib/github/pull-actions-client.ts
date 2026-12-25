import "server-only";
import { z } from "zod";
import { GitHubAccessError } from "./user-access-error";
import { readBoundedJsonResponse } from "./http-json";
import {
  boundedText,
  githubIsoDateSchema,
  githubNumericIdSchema,
  githubUrlLinkSchema,
  safeAvatarUrl,
  safeGitHubUrl,
} from "./pull-detail-schema";
import { requestBudgetSignal, type RequestBudget } from "../request-budget";
import type { PullIssueComment, PullThreadComment } from "../pull-directory";

const VERIFY_THREAD_QUERY = `query VerifyPullReviewThread($id: ID!) {
  node(id: $id) {
    __typename
    ... on PullRequestReviewThread {
      id
      pullRequest { number repository { nameWithOwner } }
    }
  }
}`;

const RESOLVE_PR_NODE_ID_QUERY = `query PullRequestNodeId($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } }
}`;

const REPLY_THREAD_MUTATION = `mutation ReplyPullReviewThread($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
    comment {
      id fullDatabaseId body bodyText diffHunk createdAt updatedAt url outdated
      author { __typename login avatarUrl }
    }
  }
}`;

const RESOLVE_THREAD_MUTATION = `mutation ResolvePullReviewThread($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved resolvedBy { login } } }
}`;

const UNRESOLVE_THREAD_MUTATION = `mutation UnresolvePullReviewThread($threadId: ID!) {
  unresolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved resolvedBy { login } } }
}`;

const MARK_READY_MUTATION = `mutation MarkPullReady($pullRequestId: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId }) { pullRequest { id isDraft state } }
}`;

const CONVERT_DRAFT_MUTATION = `mutation ConvertPullToDraft($pullRequestId: ID!) {
  convertPullRequestToDraft(input: { pullRequestId: $pullRequestId }) { pullRequest { id isDraft state } }
}`;

const MARK_FILE_VIEWED_MUTATION = `mutation MarkPullFileViewed($pullRequestId: ID!, $path: String!) {
  markFileAsViewed(input: { pullRequestId: $pullRequestId, path: $path }) { pullRequest { id } }
}`;

const UNMARK_FILE_VIEWED_MUTATION = `mutation UnmarkPullFileViewed($pullRequestId: ID!, $path: String!) {
  unmarkFileAsViewed(input: { pullRequestId: $pullRequestId, path: $path }) { pullRequest { id } }
}`;

type GraphqlRefusalKind = "forbidden" | "not_found" | "unprocessable";

export class PullActionRefused extends Error {
  constructor(
    readonly kind: GraphqlRefusalKind,
    readonly code?: string,
  ) {
    super(code ?? kind);
  }
}

const verifyThreadResponseSchema = z.object({
  data: z.object({
    node: z
      .object({
        __typename: z.string(),
        id: z.string().optional(),
        pullRequest: z
          .object({
            number: z.number().int().positive(),
            repository: z.object({ nameWithOwner: z.string() }),
          })
          .optional(),
      })
      .nullable(),
  }),
});

const pullNodeIdResponseSchema = z.object({
  data: z.object({
    repository: z
      .object({ pullRequest: z.object({ id: z.string().min(1) }).nullable() })
      .nullable(),
  }),
});

const replyResponseSchema = z.object({
  data: z.object({
    addPullRequestReviewThreadReply: z.object({
      comment: z.object({
        id: z.string().max(256),
        fullDatabaseId: githubNumericIdSchema.nullable().optional().catch(null),
        body: z.string().optional(),
        bodyText: z.string().optional(),
        diffHunk: z.string().nullable().optional(),
        createdAt: githubIsoDateSchema.nullable().optional().catch(null),
        updatedAt: githubIsoDateSchema.nullable().optional().catch(null),
        url: githubUrlLinkSchema.optional().catch(null),
        outdated: z.boolean().optional(),
        author: z
          .object({
            __typename: z.string().max(64).optional(),
            login: z.string(),
            avatarUrl: z.string().url().optional().nullable(),
          })
          .nullable()
          .optional(),
      }),
    }),
  }),
});

const resolveThreadResponseSchema = z.object({
  data: z.object({
    thread: z.object({
      id: z.string().max(256),
      isResolved: z.boolean(),
      resolvedBy: z.object({ login: z.string() }).nullable().optional(),
    }),
  }),
});

const restIssueCommentSchema = z.object({
  id: githubNumericIdSchema,
  node_id: z.string().max(256),
  body: z.string().nullable().optional().transform((value) => value ?? ""),
  created_at: githubIsoDateSchema.nullable().optional().catch(null),
  updated_at: githubIsoDateSchema.nullable().optional().catch(null),
  html_url: githubUrlLinkSchema.optional().catch(null),
  author_association: z.string().max(64).nullable().optional(),
  user: z
    .object({
      login: z.string(),
      avatar_url: z.string().url().nullable().optional().catch(null),
      type: z.string().max(64).nullable().optional(),
    })
    .nullable()
    .optional(),
});

const draftMutationPullSchema = z.object({
  id: z.string().min(1),
  isDraft: z.boolean(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
});

const restPullPatchSchema = z.object({
  state: z.enum(["open", "closed"]),
  draft: z.boolean().optional().default(false),
});

const restUpdateBranchSchema = z.object({
  message: z.string().max(500).optional(),
});

function graphqlDataField(raw: unknown, field: string): unknown {
  return raw && typeof raw === "object" && "data" in raw
    ? (raw as { data?: Record<string, unknown> }).data?.[field]
    : null;
}

function githubWriteHeaders(token: string, restVersion = false): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "content-type": "application/json",
    ...(restVersion ? { "x-github-api-version": "2022-11-28" } : {}),
    "user-agent": "Mikka",
  };
}

async function throwForWriteStatus(response: Response): Promise<never> {
  await response.body?.cancel();
  if (response.status === 401)
    throw new GitHubAccessError("githubReconnectRequired", 401);
  if (response.status === 403) throw new PullActionRefused("forbidden");
  if (response.status === 404) throw new PullActionRefused("not_found");
  if (response.status === 422) throw new PullActionRefused("unprocessable");
  throw new GitHubAccessError("githubUnavailable", 502);
}

async function githubGraphqlWrite(
  token: string,
  budget: RequestBudget,
  graphql: string,
  variables: Record<string, unknown>,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch("https://api.github.com/graphql", {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      signal: requestBudgetSignal(budget),
      headers: githubWriteHeaders(token),
      body: JSON.stringify({ query: graphql, variables }),
    });
  } catch {
    // error-cause: network errors may retain the credential-bearing request.
    throw new GitHubAccessError("githubUnavailable", 502);
  }
  if (!response.ok) await throwForWriteStatus(response);
  const raw = await readBoundedJsonResponse(response, {
    maxBytes: 4 * 1024 * 1024,
    onError: () => new GitHubAccessError("githubUnavailable", 502),
  });
  if (raw && typeof raw === "object" && "errors" in raw) {
    const errors = Array.isArray((raw as { errors?: unknown }).errors)
      ? ((raw as { errors: Array<{ type?: unknown }> }).errors)
      : [];
    const types = new Set(
      errors
        .map((item) => (typeof item?.type === "string" ? item.type : ""))
        .filter(Boolean),
    );
    if (types.has("FORBIDDEN")) throw new PullActionRefused("forbidden");
    if (types.has("NOT_FOUND")) throw new PullActionRefused("not_found");
    if (types.has("UNPROCESSABLE")) throw new PullActionRefused("unprocessable");
    throw new GitHubAccessError("githubUnavailable", 502);
  }
  return raw;
}

async function githubRestWrite(
  token: string,
  budget: RequestBudget,
  method: "POST" | "PATCH" | "PUT",
  path: string,
  payload: Record<string, unknown>,
): Promise<{ status: number; data: unknown }> {
  let response: Response;
  try {
    response = await fetch(`https://api.github.com${path}`, {
      method,
      redirect: "error",
      cache: "no-store",
      signal: requestBudgetSignal(budget),
      headers: githubWriteHeaders(token, true),
      body: JSON.stringify(payload),
    });
  } catch {
    // error-cause: network errors may retain the credential-bearing request.
    throw new GitHubAccessError("githubUnavailable", 502);
  }
  if (response.status === 422 || response.status === 409) {
    const errorBody = (await response.json().catch(() => {
      // boundary-fallback: GitHub 422/409 error response body may be empty or non-JSON before throwing PullActionRefused
      return null;
    })) as { message?: string } | null;
    const message = typeof errorBody?.message === "string" ? errorBody.message : "";
    if (/expected head sha|head branch was modified/i.test(message))
      throw new PullActionRefused("unprocessable", "githubPullHeadMoved");
    if (/merge conflict/i.test(message))
      throw new PullActionRefused("unprocessable", "githubPullUpdateConflict");
    throw new PullActionRefused("unprocessable");
  }
  if (!response.ok) await throwForWriteStatus(response);
  const data = await readBoundedJsonResponse(response, {
    maxBytes: 4 * 1024 * 1024,
    onError: () => new GitHubAccessError("githubUnavailable", 502),
  });
  return { status: response.status, data };
}

async function verifyThreadRemote(budget: RequestBudget, token: string, repo: string, number: number, threadId: string): Promise<boolean> {
  const raw = await githubGraphqlWrite(token, budget, VERIFY_THREAD_QUERY, { id: threadId });
  const parsed = verifyThreadResponseSchema.safeParse(raw);
  if (!parsed.success) throw new GitHubAccessError("githubUnavailable", 502);
  const node = parsed.data.data.node;
  return Boolean(
    node &&
      node.__typename === "PullRequestReviewThread" &&
      node.id === threadId &&
      node.pullRequest?.number === number &&
      node.pullRequest.repository.nameWithOwner.toLowerCase() === repo.toLowerCase(),
  );
}

async function pullRequestNodeIdRemote(budget: RequestBudget, token: string, repo: string, number: number): Promise<string | null> {
  const [owner, name] = repo.split("/");
  const raw = await githubGraphqlWrite(token, budget, RESOLVE_PR_NODE_ID_QUERY, { owner, name, number });
  const parsed = pullNodeIdResponseSchema.safeParse(raw);
  if (!parsed.success) throw new GitHubAccessError("githubUnavailable", 502);
  return parsed.data.data.repository?.pullRequest?.id ?? null;
}

async function replyThreadRemote(budget: RequestBudget, token: string, threadId: string, body: string): Promise<PullThreadComment> {
  const raw = await githubGraphqlWrite(token, budget, REPLY_THREAD_MUTATION, { threadId, body });
  const parsed = replyResponseSchema.safeParse(raw);
  if (!parsed.success) throw new GitHubAccessError("githubUnavailable", 502);
  const comment = parsed.data.data.addPullRequestReviewThreadReply.comment;
  const diffHunk =
    comment.diffHunk !== undefined
      ? comment.diffHunk
        ? boundedText(comment.diffHunk, 16384)
        : null
      : undefined;
  return {
    id: comment.id,
    databaseId: comment.fullDatabaseId ?? null,
    author: comment.author?.login ?? null,
    authorAvatar: safeAvatarUrl(comment.author?.avatarUrl),
    authorType: comment.author?.__typename ?? null,
    body: boundedText(comment.body ?? comment.bodyText ?? body, 65536),
    bodyText: boundedText(comment.bodyText ?? comment.body ?? body, 65536),
    ...(diffHunk !== undefined ? { diffHunk } : {}),
    createdAt: comment.createdAt ?? null,
    updatedAt: comment.updatedAt ?? null,
    url: safeGitHubUrl(comment.url),
    outdated: Boolean(comment.outdated),
  };
}

async function resolveThreadRemote(budget: RequestBudget, token: string, threadId: string, resolved: boolean) {
  const raw = await githubGraphqlWrite(
    token,
    budget,
    resolved ? RESOLVE_THREAD_MUTATION : UNRESOLVE_THREAD_MUTATION,
    { threadId },
  );
  const field = resolved ? "resolveReviewThread" : "unresolveReviewThread";
  const parsed = resolveThreadResponseSchema.safeParse({ data: graphqlDataField(raw, field) });
  if (!parsed.success) throw new GitHubAccessError("githubUnavailable", 502);
  const thread = parsed.data.data.thread;
  return {
    threadId: thread.id,
    isResolved: thread.isResolved,
    resolvedBy: thread.resolvedBy?.login ?? null,
  };
}

async function createIssueCommentRemote(budget: RequestBudget, token: string, repo: string, number: number, body: string): Promise<PullIssueComment> {
  const { data } = await githubRestWrite(token, budget, "POST", `/repos/${repo}/issues/${number}/comments`, { body });
  const parsed = restIssueCommentSchema.safeParse(data);
  if (!parsed.success) throw new GitHubAccessError("githubUnavailable", 502);
  const comment = parsed.data;
  const text = boundedText(comment.body, 65536);
  return {
    id: comment.node_id,
    databaseId: comment.id,
    author: comment.user?.login ?? null,
    authorAvatar: safeAvatarUrl(comment.user?.avatar_url),
    authorType: comment.user?.type ?? null,
    authorAssociation: comment.author_association ?? null,
    body: text,
    bodyText: text,
    createdAt: comment.created_at ?? null,
    updatedAt: comment.updated_at ?? null,
    url: safeGitHubUrl(comment.html_url),
    isMinimized: false,
  };
}

async function setDraftRemote(budget: RequestBudget, token: string, pullRequestId: string, draft: boolean): Promise<{ state: "open" | "draft" | "closed"; isDraft: boolean }> {
  const raw = await githubGraphqlWrite(
    token,
    budget,
    draft ? CONVERT_DRAFT_MUTATION : MARK_READY_MUTATION,
    { pullRequestId },
  );
  const field = draft ? "convertPullRequestToDraft" : "markPullRequestReadyForReview";
  const payload = graphqlDataField(raw, field) as { pullRequest?: unknown } | null | undefined;
  const parsed = draftMutationPullSchema.safeParse(payload?.pullRequest);
  if (!parsed.success || parsed.data.id !== pullRequestId)
    throw new GitHubAccessError("githubUnavailable", 502);
  const state =
    parsed.data.state === "CLOSED" ? "closed" : parsed.data.isDraft ? "draft" : "open";
  return { state, isDraft: parsed.data.isDraft };
}

async function setStateRemote(budget: RequestBudget, token: string, repo: string, number: number, state: "open" | "closed"): Promise<{ state: "open" | "draft" | "closed"; isDraft: boolean }> {
  const { data } = await githubRestWrite(token, budget, "PATCH", `/repos/${repo}/pulls/${number}`, { state });
  const parsed = restPullPatchSchema.safeParse(data);
  if (!parsed.success) throw new GitHubAccessError("githubUnavailable", 502);
  const nextState =
    parsed.data.state === "closed" ? "closed" : parsed.data.draft ? "draft" : "open";
  return { state: nextState, isDraft: parsed.data.draft };
}

async function updateBranchRemote(budget: RequestBudget, token: string, repo: string, number: number, expectedHeadSha: string | null) {
  const { data } = await githubRestWrite(
    token,
    budget,
    "PUT",
    `/repos/${repo}/pulls/${number}/update-branch`,
    expectedHeadSha ? { expected_head_sha: expectedHeadSha } : {},
  );
  const parsed = restUpdateBranchSchema.safeParse(data);
  return { message: parsed.success ? (parsed.data.message ?? null) : null };
}

async function setFileViewedRemote(budget: RequestBudget, token: string, pullRequestId: string, path: string, viewed: boolean): Promise<void> {
  const raw = await githubGraphqlWrite(
    token,
    budget,
    viewed ? MARK_FILE_VIEWED_MUTATION : UNMARK_FILE_VIEWED_MUTATION,
    { pullRequestId, path },
  );
  const field = viewed ? "markFileAsViewed" : "unmarkFileAsViewed";
  const payload = graphqlDataField(raw, field) as { pullRequest?: { id?: unknown } } | null | undefined;
  if (payload?.pullRequest?.id !== pullRequestId)
    throw new GitHubAccessError("githubUnavailable", 502);
}

export function createPullActionsClient(budget: RequestBudget) {
  return {
    verifyThread: (token: string, repo: string, number: number, threadId: string) =>
      verifyThreadRemote(budget, token, repo, number, threadId),
    pullRequestNodeId: (token: string, repo: string, number: number) =>
      pullRequestNodeIdRemote(budget, token, repo, number),
    replyThread: (token: string, threadId: string, body: string) =>
      replyThreadRemote(budget, token, threadId, body),
    resolveThread: (token: string, threadId: string, resolved: boolean) =>
      resolveThreadRemote(budget, token, threadId, resolved),
    createIssueComment: (token: string, repo: string, number: number, body: string) =>
      createIssueCommentRemote(budget, token, repo, number, body),
    setDraft: (token: string, pullRequestId: string, draft: boolean) =>
      setDraftRemote(budget, token, pullRequestId, draft),
    setState: (token: string, repo: string, number: number, state: "open" | "closed") =>
      setStateRemote(budget, token, repo, number, state),
    updateBranch: (token: string, repo: string, number: number, expectedHeadSha: string | null) =>
      updateBranchRemote(budget, token, repo, number, expectedHeadSha),
    setFileViewed: (token: string, pullRequestId: string, path: string, viewed: boolean) =>
      setFileViewedRemote(budget, token, pullRequestId, path, viewed),
  };
}
