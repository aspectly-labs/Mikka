import "server-only";
import { z } from "zod";
import { GitHubAccessError } from "./user-access-error";
import { githubFetch, readBoundedJsonResponse } from "./http-json";
import {
  githubNumericIdSchema,
  optionalAvatarUrlSchema,
  optionalGitHubUrlSchema,
  optionalIsoDateSchema,
  threadCommentSchema,
} from "./pull-detail-schema";
import { mapIssueComment, mapThreadComment } from "./pull-detail-map";
import type { RequestBudget } from "../request-budget";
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
      comment: threadCommentSchema,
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
  created_at: optionalIsoDateSchema,
  updated_at: optionalIsoDateSchema,
  html_url: optionalGitHubUrlSchema,
  author_association: z.string().max(64).nullable().optional(),
  user: z
    .object({
      login: z.string(),
      avatar_url: optionalAvatarUrlSchema,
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

function parseOrUnavailable<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new GitHubAccessError("githubUnavailable", 502);
  return parsed.data;
}

function readGitHubJson(response: Response): Promise<unknown> {
  return readBoundedJsonResponse(response, {
    maxBytes: 4 * 1024 * 1024,
    onError: () => new GitHubAccessError("githubUnavailable", 502),
  });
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
  const response = await githubFetch(token, "/graphql", {
    method: "POST",
    budget,
    restVersion: false,
    body: { query: graphql, variables },
  });
  if (!response.ok) await throwForWriteStatus(response);
  const raw = await readGitHubJson(response);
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
  const response = await githubFetch(token, path, { method, budget, body: payload });
  if (response.status === 422 || response.status === 409) {
    let errorBody: { message?: unknown } | null;
    try {
      errorBody = await response.json();
    } catch {
      // error-cause: provider 422/409 parse errors may quote private response text.
      throw new PullActionRefused("unprocessable");
    }
    const message = typeof errorBody?.message === "string" ? errorBody.message : "";
    if (/expected head sha|head branch was modified/i.test(message))
      throw new PullActionRefused("unprocessable", "githubPullHeadMoved");
    if (/merge conflict/i.test(message))
      throw new PullActionRefused("unprocessable", "githubPullUpdateConflict");
    throw new PullActionRefused("unprocessable");
  }
  if (!response.ok) await throwForWriteStatus(response);
  return { status: response.status, data: await readGitHubJson(response) };
}

async function verifyThreadRemote(budget: RequestBudget, token: string, repo: string, number: number, threadId: string): Promise<boolean> {
  const raw = await githubGraphqlWrite(token, budget, VERIFY_THREAD_QUERY, { id: threadId });
  const node = parseOrUnavailable(verifyThreadResponseSchema, raw).data.node;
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
  return parseOrUnavailable(pullNodeIdResponseSchema, raw).data.repository?.pullRequest?.id ?? null;
}

async function replyThreadRemote(budget: RequestBudget, token: string, threadId: string, body: string): Promise<PullThreadComment> {
  const raw = await githubGraphqlWrite(token, budget, REPLY_THREAD_MUTATION, { threadId, body });
  return mapThreadComment(parseOrUnavailable(replyResponseSchema, raw).data.addPullRequestReviewThreadReply.comment, body);
}

async function resolveThreadRemote(budget: RequestBudget, token: string, threadId: string, resolved: boolean) {
  const raw = await githubGraphqlWrite(
    token,
    budget,
    resolved ? RESOLVE_THREAD_MUTATION : UNRESOLVE_THREAD_MUTATION,
    { threadId },
  );
  const field = resolved ? "resolveReviewThread" : "unresolveReviewThread";
  const thread = parseOrUnavailable(resolveThreadResponseSchema, { data: graphqlDataField(raw, field) }).data.thread;
  return {
    threadId: thread.id,
    isResolved: thread.isResolved,
    resolvedBy: thread.resolvedBy?.login ?? null,
  };
}

async function createIssueCommentRemote(budget: RequestBudget, token: string, repo: string, number: number, body: string): Promise<PullIssueComment> {
  const { data } = await githubRestWrite(token, budget, "POST", `/repos/${repo}/issues/${number}/comments`, { body });
  const { user, ...comment } = parseOrUnavailable(restIssueCommentSchema, data);
  return mapIssueComment({
    id: comment.node_id,
    fullDatabaseId: comment.id,
    author: user && { login: user.login, avatarUrl: user.avatar_url, __typename: user.type ?? undefined },
    authorAssociation: comment.author_association,
    body: comment.body,
    createdAt: comment.created_at,
    updatedAt: comment.updated_at,
    url: comment.html_url,
  });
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
  const pull = parseOrUnavailable(draftMutationPullSchema, payload?.pullRequest);
  if (pull.id !== pullRequestId)
    throw new GitHubAccessError("githubUnavailable", 502);
  const state =
    pull.state === "CLOSED" ? "closed" : pull.isDraft ? "draft" : "open";
  return { state, isDraft: pull.isDraft };
}

async function setStateRemote(budget: RequestBudget, token: string, repo: string, number: number, state: "open" | "closed"): Promise<{ state: "open" | "draft" | "closed"; isDraft: boolean }> {
  const { data } = await githubRestWrite(token, budget, "PATCH", `/repos/${repo}/pulls/${number}`, { state });
  const pull = parseOrUnavailable(restPullPatchSchema, data);
  const nextState =
    pull.state === "closed" ? "closed" : pull.draft ? "draft" : "open";
  return { state: nextState, isDraft: pull.draft };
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
    verifyThread: verifyThreadRemote.bind(null, budget),
    pullRequestNodeId: pullRequestNodeIdRemote.bind(null, budget),
    replyThread: replyThreadRemote.bind(null, budget),
    resolveThread: resolveThreadRemote.bind(null, budget),
    createIssueComment: createIssueCommentRemote.bind(null, budget),
    setDraft: setDraftRemote.bind(null, budget),
    setState: setStateRemote.bind(null, budget),
    updateBranch: updateBranchRemote.bind(null, budget),
    setFileViewed: setFileViewedRemote.bind(null, budget),
  };
}
