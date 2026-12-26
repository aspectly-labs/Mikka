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
  type PullIssueCommentInput,
  type PullIssueCommentResult,
  type PullLifecycleInput,
  type PullLifecycleResult,
  type PullThreadReplyInput,
  type PullThreadReplyResult,
  type PullThreadResolveInput,
  type PullThreadResolveResult,
} from "../pull-directory";

export type PullActionsDependencies = ReturnType<typeof createPullActionsClient> & {
  /** Admitted-repository read gate: verifies repo admission and PR identity before any write. */
  detail: (userId: string, repo: string, number: number) => Promise<PullDetail>;
  /** The person's own GitHub user token: every write runs as the human user, never as an app. */
  userToken: (userId: string) => Promise<string>;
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
): Promise<string> {
  const id = detail.nodeId || await deps.pullRequestNodeId(token, detail.repo, detail.number);
  if (!id) throw new GitHubAccessError("githubPullRequestInvalid", 404);
  return id;
}

const reviewCodes = { forbidden: "githubReviewForbidden", default: "githubReviewRefused" };
const threadCodes = { ...reviewCodes, notFound: "githubThreadNotFound" };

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
    return refusalResult(error, threadCodes);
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
    return refusalResult(error, threadCodes);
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
    return refusalResult(error, reviewCodes);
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
  const { action, expectedHeadSha } = input;
  const { state } = detail;
  const isDraft = state === "draft" || Boolean(detail.isDraft);
  const changeState = action === "close" || action === "reopen";
  const targetDraft = action === "convert_to_draft";
  if (changeState) {
    const alreadyClosed = state === "closed";
    if (action === "close" ? alreadyClosed : !alreadyClosed)
      return { kind: "updated", action, state, isDraft };
  } else if (state === "closed") {
    return { kind: "refused", code: "githubPullClosed" };
  } else if (action === "update_branch") {
    if (expectedHeadSha && detail.headSha?.toLowerCase() !== expectedHeadSha)
      return { kind: "refused", code: "githubPullHeadMoved" };
  } else if (isDraft === targetDraft) {
    return { kind: "updated", action, state: isDraft ? "draft" : "open", isDraft };
  }

  const token = await resolveUserToken(userId, deps);
  if (!token)
    return { kind: "refused", code: "githubPullAuthorizationRequired" };

  try {
    if (action === "update_branch") {
      const { message } = await deps.updateBranch(
        token,
        detail.repo,
        input.number,
        expectedHeadSha ?? detail.headSha,
      );
      return { kind: "updated", action, state, isDraft, message };
    }
    const updated = changeState
      ? await deps.setState(token, detail.repo, input.number, action === "close" ? "closed" : "open")
      : await deps.setDraft(token, await resolvePullNodeId(detail, token, deps), targetDraft);
    return { kind: "updated", action, state: updated.state, isDraft: updated.isDraft };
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
    await deps.setFileViewed(token, pullRequestId, input.path, input.viewed);
    return {
      kind: "updated",
      path: input.path,
      viewed: input.viewed,
      state: input.viewed ? "VIEWED" : "UNVIEWED",
    };
  } catch (error) {
    return refusalResult(error, reviewCodes);
  }
}
