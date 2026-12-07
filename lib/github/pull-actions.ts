import "server-only";
import { z } from "zod";
import { githubTokenForUser, GitHubAccessError } from "./user-access";
import { readPullDetail } from "./pull-detail";
import { requestBudgetSignal, type RequestBudget } from "../request-budget";
import {
  pullFileViewedInput,
  pullIssueCommentInput,
  pullLifecycleInput,
  pullThreadReplyInput,
  pullThreadResolveInput,
  type PullDetail,
  type PullFileViewedInput,
  type PullFileViewedResult,
  type PullIssueComment,
  type PullIssueCommentInput,
  type PullIssueCommentResult,
  type PullLifecycleInput,
  type PullLifecycleResult,
  type PullThreadComment,
  type PullThreadReplyInput,
  type PullThreadReplyResult,
  type PullThreadResolveInput,
  type PullThreadResolveResult,
} from "../pull-directory";

const date = z.string().datetime({ offset: true });
const link = z.string().url().max(2000).nullable();
const numericId = z.union([
  z.number().int().positive().max(Number.MAX_SAFE_INTEGER).transform(String),
  z.string().regex(/^[1-9]\d{0,39}$/),
]);

const VERIFY_THREAD_QUERY = `query VerifyPullReviewThread($id: ID!) {
  node(id: $id) {
    __typename
    ... on PullRequestReviewThread {
      id
      pullRequest {
        number
        repository { nameWithOwner }
      }
    }
  }
}`;

const RESOLVE_PR_NODE_ID_QUERY = `query PullRequestNodeId($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { id }
  }
}`;

const REPLY_THREAD_MUTATION = `mutation ReplyPullReviewThread($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
    comment {
      id
      fullDatabaseId
      body
      bodyText
      diffHunk
      createdAt
      updatedAt
      url
      outdated
      author { __typename login avatarUrl }
    }
  }
}`;

const RESOLVE_THREAD_MUTATION = `mutation ResolvePullReviewThread($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved resolvedBy { login } }
  }
}`;

const UNRESOLVE_THREAD_MUTATION = `mutation UnresolvePullReviewThread($threadId: ID!) {
  unresolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved resolvedBy { login } }
  }
}`;

const MARK_READY_MUTATION = `mutation MarkPullReady($pullRequestId: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId }) {
    pullRequest { id isDraft state }
  }
}`;

const CONVERT_DRAFT_MUTATION = `mutation ConvertPullToDraft($pullRequestId: ID!) {
  convertPullRequestToDraft(input: { pullRequestId: $pullRequestId }) {
    pullRequest { id isDraft state }
  }
}`;

const MARK_FILE_VIEWED_MUTATION = `mutation MarkPullFileViewed($pullRequestId: ID!, $path: String!) {
  markFileAsViewed(input: { pullRequestId: $pullRequestId, path: $path }) {
    pullRequest { id }
  }
}`;

const UNMARK_FILE_VIEWED_MUTATION = `mutation UnmarkPullFileViewed($pullRequestId: ID!, $path: String!) {
  unmarkFileAsViewed(input: { pullRequestId: $pullRequestId, path: $path }) {
    pullRequest { id }
  }
}`;

type GraphqlRefusalKind = "forbidden" | "not_found" | "unprocessable";

class PullActionRefused extends Error {
  constructor(readonly kind: GraphqlRefusalKind, readonly code?: string) {
    super(code ?? kind);
  }
}

function safeAvatarUrl(url: string | null | undefined): string | null {
  return typeof url === "string" &&
    url.startsWith("https://avatars.githubusercontent.com/")
    ? url
    : null;
}

function safeGitHubUrl(url: string | null | undefined): string | null {
  return typeof url === "string" && url.startsWith("https://github.com/")
    ? url
    : null;
}

function boundedText(value: string | null | undefined, max: number): string {
  if (!value) return "";
  return value.length > max ? value.slice(0, max) : value;
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new GitHubAccessError("githubUnavailable", 502);
  try {
    let size = 0;
    const chunks: Uint8Array[] = [];
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 4 * 1024 * 1024) throw new Error("tooLarge");
      chunks.push(part.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    await reader.cancel().catch(() => {});
    // error-cause: provider response bodies and parse errors may quote private source or credentials.
    throw new GitHubAccessError("githubUnavailable", 502);
  } finally {
    reader.releaseLock();
  }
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
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "user-agent": "Mikka",
      },
      body: JSON.stringify({ query: graphql, variables }),
    });
  } catch {
    // error-cause: network errors may retain the credential-bearing request.
    throw new GitHubAccessError("githubUnavailable", 502);
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 401)
      throw new GitHubAccessError("githubReconnectRequired", 401);
    if (response.status === 403) throw new PullActionRefused("forbidden");
    if (response.status === 404) throw new PullActionRefused("not_found");
    if (response.status === 422) throw new PullActionRefused("unprocessable");
    throw new GitHubAccessError("githubUnavailable", 502);
  }
  const raw = await readBoundedJson(response);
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
    if (types.has("UNPROCESSABLE"))
      throw new PullActionRefused("unprocessable");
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
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "Mikka",
      },
      body: JSON.stringify(payload),
    });
  } catch {
    // error-cause: network errors may retain the credential-bearing request.
    throw new GitHubAccessError("githubUnavailable", 502);
  }
  if (response.status === 401) {
    await response.body?.cancel();
    throw new GitHubAccessError("githubReconnectRequired", 401);
  }
  if (response.status === 403) {
    await response.body?.cancel();
    throw new PullActionRefused("forbidden");
  }
  if (response.status === 404) {
    await response.body?.cancel();
    throw new PullActionRefused("not_found");
  }
  if (response.status === 422 || response.status === 409) {
    const errorBody = (await response.json().catch(() => null)) as {
      message?: string;
    } | null;
    const message = typeof errorBody?.message === "string" ? errorBody.message : "";
    if (/expected head sha|head branch was modified/i.test(message))
      throw new PullActionRefused("unprocessable", "githubPullHeadMoved");
    if (/merge conflict/i.test(message))
      throw new PullActionRefused("unprocessable", "githubPullUpdateConflict");
    throw new PullActionRefused("unprocessable");
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new GitHubAccessError("githubUnavailable", 502);
  }
  const data = await readBoundedJson(response);
  return { status: response.status, data };
}

export type PullActionsDependencies = {
  /** Admitted-repository read gate: verifies repo admission and PR identity before any write. */
  detail: (userId: string, repo: string, number: number) => Promise<PullDetail>;
  /** The person's own GitHub user token: every write runs as the human user, never as an app. */
  userToken: (userId: string) => Promise<string>;
  /** Confirms a GraphQL review thread ID belongs to the target (repo, number) PR. */
  verifyThread: (
    token: string,
    repo: string,
    number: number,
    threadId: string,
  ) => Promise<boolean>;
  /** Fallback resolver when PullDetail does not carry `nodeId`. */
  pullRequestNodeId: (
    token: string,
    repo: string,
    number: number,
  ) => Promise<string | null>;
  replyThread: (
    token: string,
    threadId: string,
    body: string,
  ) => Promise<PullThreadComment>;
  resolveThread: (
    token: string,
    threadId: string,
    resolved: boolean,
  ) => Promise<{ threadId: string; isResolved: boolean; resolvedBy: string | null }>;
  createIssueComment: (
    token: string,
    repo: string,
    number: number,
    body: string,
  ) => Promise<PullIssueComment>;
  setDraft: (
    token: string,
    pullRequestId: string,
    draft: boolean,
  ) => Promise<{ state: "open" | "draft" | "closed"; isDraft: boolean }>;
  setState: (
    token: string,
    repo: string,
    number: number,
    state: "open" | "closed",
  ) => Promise<{ state: "open" | "draft" | "closed"; isDraft: boolean }>;
  updateBranch: (
    token: string,
    repo: string,
    number: number,
    expectedHeadSha: string | null,
  ) => Promise<{ message: string | null }>;
  setFileViewed: (
    token: string,
    pullRequestId: string,
    path: string,
    viewed: boolean,
  ) => Promise<void>;
};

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
      .object({
        pullRequest: z.object({ id: z.string().min(1) }).nullable(),
      })
      .nullable(),
  }),
});

const replyResponseSchema = z.object({
  data: z.object({
    addPullRequestReviewThreadReply: z.object({
      comment: z.object({
        id: z.string().max(256),
        fullDatabaseId: numericId.nullable().optional().catch(null),
        body: z.string().optional(),
        bodyText: z.string().optional(),
        diffHunk: z.string().nullable().optional(),
        createdAt: date.nullable().optional().catch(null),
        updatedAt: date.nullable().optional().catch(null),
        url: link.optional().catch(null),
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
  id: numericId,
  node_id: z.string().max(256),
  body: z.string().nullable().optional().transform((value) => value ?? ""),
  created_at: date.nullable().optional().catch(null),
  updated_at: date.nullable().optional().catch(null),
  html_url: link.optional().catch(null),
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

export function pullActionsDependencies(
  budget: RequestBudget,
): PullActionsDependencies {
  return {
    detail: (userId, repo, number) => readPullDetail(userId, repo, number, budget),
    userToken: async (userId) =>
      (await githubTokenForUser(userId, { budget })).token,
    verifyThread: async (token, repo, number, threadId) => {
      const raw = await githubGraphqlWrite(token, budget, VERIFY_THREAD_QUERY, {
        id: threadId,
      });
      const parsed = verifyThreadResponseSchema.safeParse(raw);
      if (!parsed.success) throw new GitHubAccessError("githubUnavailable", 502);
      const node = parsed.data.data.node;
      return Boolean(
        node &&
          node.__typename === "PullRequestReviewThread" &&
          node.id === threadId &&
          node.pullRequest?.number === number &&
          node.pullRequest.repository.nameWithOwner.toLowerCase() ===
            repo.toLowerCase(),
      );
    },
    pullRequestNodeId: async (token, repo, number) => {
      const [owner, name] = repo.split("/");
      const raw = await githubGraphqlWrite(
        token,
        budget,
        RESOLVE_PR_NODE_ID_QUERY,
        { owner, name, number },
      );
      const parsed = pullNodeIdResponseSchema.safeParse(raw);
      if (!parsed.success) throw new GitHubAccessError("githubUnavailable", 502);
      return parsed.data.data.repository?.pullRequest?.id ?? null;
    },
    replyThread: async (token, threadId, body) => {
      const raw = await githubGraphqlWrite(token, budget, REPLY_THREAD_MUTATION, {
        threadId,
        body,
      });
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
    },
    resolveThread: async (token, threadId, resolved) => {
      const mutation = resolved
        ? RESOLVE_THREAD_MUTATION
        : UNRESOLVE_THREAD_MUTATION;
      const raw = await githubGraphqlWrite(token, budget, mutation, { threadId });
      const field = resolved ? "resolveReviewThread" : "unresolveReviewThread";
      const payload =
        raw && typeof raw === "object" && "data" in raw
          ? (raw as { data?: Record<string, unknown> }).data?.[field]
          : null;
      const parsed = resolveThreadResponseSchema.safeParse({ data: payload });
      if (!parsed.success) throw new GitHubAccessError("githubUnavailable", 502);
      const thread = parsed.data.data.thread;
      return {
        threadId: thread.id,
        isResolved: thread.isResolved,
        resolvedBy: thread.resolvedBy?.login ?? null,
      };
    },
    createIssueComment: async (token, repo, number, body) => {
      const { data } = await githubRestWrite(
        token,
        budget,
        "POST",
        `/repos/${repo}/issues/${number}/comments`,
        { body },
      );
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
    },
    setDraft: async (token, pullRequestId, draft) => {
      const mutation = draft ? CONVERT_DRAFT_MUTATION : MARK_READY_MUTATION;
      const raw = await githubGraphqlWrite(token, budget, mutation, {
        pullRequestId,
      });
      const field = draft
        ? "convertPullRequestToDraft"
        : "markPullRequestReadyForReview";
      const prRaw =
        raw && typeof raw === "object" && "data" in raw
          ? (
              (raw as { data?: Record<string, { pullRequest?: unknown }> }).data?.[
                field
              ]
            )?.pullRequest
          : null;
      const parsed = draftMutationPullSchema.safeParse(prRaw);
      if (!parsed.success || parsed.data.id !== pullRequestId)
        throw new GitHubAccessError("githubUnavailable", 502);
      const state =
        parsed.data.state === "CLOSED"
          ? "closed"
          : parsed.data.isDraft
            ? "draft"
            : "open";
      return { state, isDraft: parsed.data.isDraft };
    },
    setState: async (token, repo, number, state) => {
      const { data } = await githubRestWrite(
        token,
        budget,
        "PATCH",
        `/repos/${repo}/pulls/${number}`,
        { state },
      );
      const parsed = restPullPatchSchema.safeParse(data);
      if (!parsed.success) throw new GitHubAccessError("githubUnavailable", 502);
      const nextState =
        parsed.data.state === "closed"
          ? "closed"
          : parsed.data.draft
            ? "draft"
            : "open";
      return { state: nextState, isDraft: parsed.data.draft };
    },
    updateBranch: async (token, repo, number, expectedHeadSha) => {
      const { data } = await githubRestWrite(
        token,
        budget,
        "PUT",
        `/repos/${repo}/pulls/${number}/update-branch`,
        expectedHeadSha ? { expected_head_sha: expectedHeadSha } : {},
      );
      const parsed = restUpdateBranchSchema.safeParse(data);
      return {
        message: parsed.success ? (parsed.data.message ?? null) : null,
      };
    },
    setFileViewed: async (token, pullRequestId, path, viewed) => {
      const mutation = viewed
        ? MARK_FILE_VIEWED_MUTATION
        : UNMARK_FILE_VIEWED_MUTATION;
      const raw = await githubGraphqlWrite(token, budget, mutation, {
        pullRequestId,
        path,
      });
      const field = viewed ? "markFileAsViewed" : "unmarkFileAsViewed";
      const prId =
        raw && typeof raw === "object" && "data" in raw
          ? (
              (raw as { data?: Record<string, { pullRequest?: { id?: unknown } }> })
                .data?.[field]
            )?.pullRequest?.id
          : null;
      if (prId !== pullRequestId)
        throw new GitHubAccessError("githubUnavailable", 502);
    },
  };
}

async function resolveUserToken(
  userId: string,
  deps: Pick<PullActionsDependencies, "userToken">,
): Promise<string | null> {
  try {
    return await deps.userToken(userId);
  } catch (error) {
    if (error instanceof GitHubAccessError) return null;
    throw error;
  }
}

async function ensureThreadOwnedByPull(
  detail: PullDetail,
  token: string,
  threadId: string,
  deps: Pick<PullActionsDependencies, "verifyThread">,
): Promise<boolean> {
  if (detail.reviewThreads?.some((thread) => thread.id === threadId)) return true;
  return deps.verifyThread(token, detail.repo, detail.number, threadId);
}

async function resolvePullNodeId(
  detail: PullDetail,
  token: string,
  deps: Pick<PullActionsDependencies, "pullRequestNodeId">,
): Promise<string | null> {
  if (detail.nodeId) return detail.nodeId;
  return deps.pullRequestNodeId(token, detail.repo, detail.number);
}

/** Reply to an inline review thread on an admitted PR, verified to belong to this PR. */
export async function replyToPullThread(
  userId: string,
  raw: PullThreadReplyInput,
  deps: PullActionsDependencies,
): Promise<PullThreadReplyResult> {
  const input = pullThreadReplyInput.parse(raw);
  const detail = await deps.detail(userId, input.repo, input.number);
  const token = await resolveUserToken(userId, deps);
  if (!token)
    return { kind: "refused", code: "githubReviewAuthorizationRequired" };
  try {
    if (!(await ensureThreadOwnedByPull(detail, token, input.threadId, deps)))
      return { kind: "refused", code: "githubThreadNotFound" };
    const comment = await deps.replyThread(token, input.threadId, input.body);
    return { kind: "replied", threadId: input.threadId, comment };
  } catch (error) {
    if (error instanceof PullActionRefused) {
      return {
        kind: "refused",
        code:
          error.code ??
          (error.kind === "forbidden"
            ? "githubReviewForbidden"
            : error.kind === "not_found"
              ? "githubThreadNotFound"
              : "githubReviewRefused"),
      };
    }
    throw error;
  }
}

/** Resolve or unresolve an inline review thread on an admitted PR, verified to belong to this PR. */
export async function setPullThreadResolved(
  userId: string,
  raw: PullThreadResolveInput,
  deps: PullActionsDependencies,
): Promise<PullThreadResolveResult> {
  const input = pullThreadResolveInput.parse(raw);
  const detail = await deps.detail(userId, input.repo, input.number);
  const token = await resolveUserToken(userId, deps);
  if (!token)
    return { kind: "refused", code: "githubReviewAuthorizationRequired" };
  try {
    if (!(await ensureThreadOwnedByPull(detail, token, input.threadId, deps)))
      return { kind: "refused", code: "githubThreadNotFound" };
    const updated = await deps.resolveThread(token, input.threadId, input.resolved);
    return {
      kind: "updated",
      threadId: updated.threadId,
      isResolved: updated.isResolved,
      resolvedBy: updated.resolvedBy,
    };
  } catch (error) {
    if (error instanceof PullActionRefused) {
      return {
        kind: "refused",
        code:
          error.code ??
          (error.kind === "forbidden"
            ? "githubReviewForbidden"
            : error.kind === "not_found"
              ? "githubThreadNotFound"
              : "githubReviewRefused"),
      };
    }
    throw error;
  }
}

/** Post a top-level discussion comment (IssueComment) on an admitted PR as the signed-in person. */
export async function postPullIssueComment(
  userId: string,
  raw: PullIssueCommentInput,
  deps: PullActionsDependencies,
): Promise<PullIssueCommentResult> {
  const input = pullIssueCommentInput.parse(raw);
  const detail = await deps.detail(userId, input.repo, input.number);
  const token = await resolveUserToken(userId, deps);
  if (!token)
    return { kind: "refused", code: "githubReviewAuthorizationRequired" };
  try {
    const comment = await deps.createIssueComment(
      token,
      detail.repo,
      input.number,
      input.body,
    );
    return { kind: "commented", comment };
  } catch (error) {
    if (error instanceof PullActionRefused) {
      return {
        kind: "refused",
        code:
          error.code ??
          (error.kind === "forbidden"
            ? "githubReviewForbidden"
            : "githubReviewRefused"),
      };
    }
    throw error;
  }
}

/**
 * Execute a PR lifecycle mutation as the signed-in person:
 * Draft <-> Ready for review, Close / Reopen, or Update branch.
 */
export async function mutatePullLifecycle(
  userId: string,
  raw: PullLifecycleInput,
  deps: PullActionsDependencies,
): Promise<PullLifecycleResult> {
  const input = pullLifecycleInput.parse(raw);
  const detail = await deps.detail(userId, input.repo, input.number);
  if (detail.state === "merged")
    return { kind: "refused", code: "githubPullAlreadyMerged" };

  const currentIsDraft = detail.state === "draft" || Boolean(detail.isDraft);
  if (input.action === "mark_ready") {
    if (detail.state === "closed")
      return { kind: "refused", code: "githubPullClosed" };
    if (!currentIsDraft)
      return {
        kind: "updated",
        action: "mark_ready",
        state: "open",
        isDraft: false,
      };
  } else if (input.action === "convert_to_draft") {
    if (detail.state === "closed")
      return { kind: "refused", code: "githubPullClosed" };
    if (currentIsDraft)
      return {
        kind: "updated",
        action: "convert_to_draft",
        state: "draft",
        isDraft: true,
      };
  } else if (input.action === "close") {
    if (detail.state === "closed")
      return {
        kind: "updated",
        action: "close",
        state: "closed",
        isDraft: currentIsDraft,
      };
  } else if (input.action === "reopen") {
    if (detail.state === "open" || detail.state === "draft")
      return {
        kind: "updated",
        action: "reopen",
        state: detail.state,
        isDraft: currentIsDraft,
      };
  } else if (input.action === "update_branch") {
    if (detail.state === "closed")
      return { kind: "refused", code: "githubPullClosed" };
    if (
      input.expectedHeadSha &&
      detail.headSha?.toLowerCase() !== input.expectedHeadSha
    )
      return { kind: "refused", code: "githubPullHeadMoved" };
  }

  const token = await resolveUserToken(userId, deps);
  if (!token)
    return { kind: "refused", code: "githubPullAuthorizationRequired" };

  try {
    if (input.action === "mark_ready" || input.action === "convert_to_draft") {
      const pullRequestId = await resolvePullNodeId(detail, token, deps);
      if (!pullRequestId)
        throw new GitHubAccessError("githubPullRequestInvalid", 404);
      const updated = await deps.setDraft(
        token,
        pullRequestId,
        input.action === "convert_to_draft",
      );
      return {
        kind: "updated",
        action: input.action,
        state: updated.state,
        isDraft: updated.isDraft,
      };
    }
    if (input.action === "close" || input.action === "reopen") {
      const updated = await deps.setState(
        token,
        detail.repo,
        input.number,
        input.action === "close" ? "closed" : "open",
      );
      return {
        kind: "updated",
        action: input.action,
        state: updated.state,
        isDraft: updated.isDraft,
      };
    }
    const { message } = await deps.updateBranch(
      token,
      detail.repo,
      input.number,
      input.expectedHeadSha ?? detail.headSha,
    );
    return {
      kind: "updated",
      action: "update_branch",
      state: detail.state,
      isDraft: currentIsDraft,
      message,
    };
  } catch (error) {
    if (error instanceof PullActionRefused) {
      return {
        kind: "refused",
        code:
          error.code ??
          (error.kind === "forbidden"
            ? "githubPullForbidden"
            : "githubPullLifecycleRefused"),
      };
    }
    throw error;
  }
}

/** Sync a file's Viewed / Unviewed state on GitHub for the signed-in user. */
export async function setPullFileViewed(
  userId: string,
  raw: PullFileViewedInput,
  deps: PullActionsDependencies,
): Promise<PullFileViewedResult> {
  const input = pullFileViewedInput.parse(raw);
  const detail = await deps.detail(userId, input.repo, input.number);
  const token = await resolveUserToken(userId, deps);
  if (!token)
    return { kind: "refused", code: "githubReviewAuthorizationRequired" };
  try {
    const pullRequestId = await resolvePullNodeId(detail, token, deps);
    if (!pullRequestId)
      throw new GitHubAccessError("githubPullRequestInvalid", 404);
    await deps.setFileViewed(token, pullRequestId, input.path, input.viewed);
    return {
      kind: "updated",
      path: input.path,
      viewed: input.viewed,
      state: input.viewed ? "VIEWED" : "UNVIEWED",
    };
  } catch (error) {
    if (error instanceof PullActionRefused) {
      return {
        kind: "refused",
        code:
          error.code ??
          (error.kind === "forbidden"
            ? "githubReviewForbidden"
            : "githubReviewRefused"),
      };
    }
    throw error;
  }
}
