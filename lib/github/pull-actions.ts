import "server-only";
import { githubTokenForUser, GitHubAccessError } from "./user-access";
import { readPullDetail } from "./pull-detail";
import {
  createPullActionsClient,
  PullActionRefused,
} from "./pull-actions-client";
import type { RequestBudget } from "../request-budget";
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

export function pullActionsDependencies(
  budget: RequestBudget,
): PullActionsDependencies {
  return {
    detail: (userId, repo, number) => readPullDetail(userId, repo, number, budget),
    userToken: async (userId) =>
      (await githubTokenForUser(userId, { budget })).token,
    ...createPullActionsClient(budget),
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

function refusalResult(
  error: unknown,
  codes: { forbidden: string; notFound?: string; default: string },
): { kind: "refused"; code: string } {
  if (!(error instanceof PullActionRefused)) throw error;
  const code =
    error.code ??
    (error.kind === "forbidden"
      ? codes.forbidden
      : error.kind === "not_found" && codes.notFound
        ? codes.notFound
        : codes.default);
  return { kind: "refused", code };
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
    return refusalResult(error, {
      forbidden: "githubReviewForbidden",
      notFound: "githubThreadNotFound",
      default: "githubReviewRefused",
    });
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
    return refusalResult(error, {
      forbidden: "githubReviewForbidden",
      notFound: "githubThreadNotFound",
      default: "githubReviewRefused",
    });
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
    return refusalResult(error, {
      forbidden: "githubReviewForbidden",
      default: "githubReviewRefused",
    });
  }
}

function precheckLifecycle(
  detail: PullDetail & { state: "open" | "draft" | "closed" },
  input: ReturnType<typeof pullLifecycleInput.parse>,
  currentIsDraft: boolean,
): PullLifecycleResult | null {
  if (input.action === "mark_ready") {
    if (detail.state === "closed")
      return { kind: "refused", code: "githubPullClosed" };
    if (!currentIsDraft)
      return { kind: "updated", action: "mark_ready", state: "open", isDraft: false };
  } else if (input.action === "convert_to_draft") {
    if (detail.state === "closed")
      return { kind: "refused", code: "githubPullClosed" };
    if (currentIsDraft)
      return { kind: "updated", action: "convert_to_draft", state: "draft", isDraft: true };
  } else if (input.action === "close") {
    if (detail.state === "closed")
      return { kind: "updated", action: "close", state: "closed", isDraft: currentIsDraft };
  } else if (input.action === "reopen") {
    if (detail.state === "open" || detail.state === "draft")
      return { kind: "updated", action: "reopen", state: detail.state, isDraft: currentIsDraft };
  } else if (input.action === "update_branch") {
    if (detail.state === "closed")
      return { kind: "refused", code: "githubPullClosed" };
    if (
      input.expectedHeadSha &&
      detail.headSha?.toLowerCase() !== input.expectedHeadSha
    )
      return { kind: "refused", code: "githubPullHeadMoved" };
  }
  return null;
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
  const activeDetail = { ...detail, state: detail.state };
  const currentIsDraft = activeDetail.state === "draft" || Boolean(activeDetail.isDraft);
  const early = precheckLifecycle(activeDetail, input, currentIsDraft);
  if (early) return early;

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
    return refusalResult(error, {
      forbidden: "githubPullForbidden",
      default: "githubPullLifecycleRefused",
    });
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
    return refusalResult(error, {
      forbidden: "githubReviewForbidden",
      default: "githubReviewRefused",
    });
  }
}
