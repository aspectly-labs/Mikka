import "server-only";
import { GitHubAccessError } from "./user-access";
import { githubFetch } from "./http-json";
import { pullWriteAccess, resolvePullUserToken, type PullWriteAccess } from "./pull-detail";
import type { RequestBudget } from "../request-budget";
import {
  pullReviewInput,
  type PullReviewEvent,
  type PullReviewInlineComment,
  type PullReviewInput,
  type PullReviewResult,
} from "../pull-directory";

export type PullReviewDependencies = PullWriteAccess & {
  review: (
    token: string,
    repo: string,
    number: number,
    headSha: string | null,
    body: string,
    event: PullReviewEvent,
    comments?: PullReviewInlineComment[],
  ) => Promise<number | null>;
};

export function pullReviewDependencies(budget: RequestBudget): PullReviewDependencies {
  return {
    ...pullWriteAccess(budget),
    review: async (token, repo, number, headSha, body, event, comments) => {
      const inlineComments = comments?.length
        ? comments.map((item) => ({
            path: item.path,
            line: item.line,
            side: item.side,
            body: item.body,
            ...(item.startLine !== undefined && item.startLine < item.line
              ? {
                  start_line: item.startLine,
                  start_side: item.startSide ?? item.side,
                }
              : {}),
          }))
        : undefined;
      // commit_id binds the review to the head the reader saw — a later push
      // must not catch feedback written against an older diff.
      const response = await githubFetch(token, `/repos/${repo}/pulls/${number}/reviews`, {
        method: "POST",
        budget,
        body: {
          event,
          ...(body ? { body } : {}),
          ...(headSha ? { commit_id: headSha } : {}),
          ...(inlineComments ? { comments: inlineComments } : {}),
        },
      });
      if (response.status === 422) {
        let payload: { message?: string; errors?: Array<string | { message?: string }> } | null;
        try {
          payload = await response.json();
        } catch {
          // error-cause: provider 422 parse errors may quote private response text.
          throw new ReviewRefused("githubReviewRefused");
        }
        const text = `${payload?.message ?? ""} ${(payload?.errors ?? [])
          .map((item) => (typeof item === "string" ? item : (item?.message ?? "")))
          .join(" ")}`;
        if (/own pull request/i.test(text))
          throw new ReviewRefused("githubReviewSelf");
        if (/line must be part of the diff|could not be resolved/i.test(text))
          throw new ReviewRefused("githubReviewLineInvalid");
        throw new ReviewRefused("githubReviewRefused");
      }
      if (response.status === 401) {
        await response.body?.cancel();
        throw new GitHubAccessError("githubReconnectRequired", 401);
      }
      if (response.status === 403) {
        await response.body?.cancel();
        throw new ReviewRefused("githubReviewForbidden");
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new GitHubAccessError("githubUnavailable", 502);
      }
      const review = (await response.json().catch(() => {
        // boundary-fallback: GitHub already accepted the review (2xx); unreadable body omits optional review id instead of reporting false failure
        return null;
      })) as {
        id?: number;
      } | null;
      return typeof review?.id === "number" ? review.id : null;
    },
  };
}

class ReviewRefused extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/**
 * Submits a pull request review (APPROVE, REQUEST_CHANGES, or COMMENT) as the signed-in person,
 * optionally bundling atomic inline diff comments (including fenced `suggestion` blocks).
 */
export async function requestPullChanges(
  userId: string,
  raw: PullReviewInput,
  deps: PullReviewDependencies,
): Promise<PullReviewResult> {
  const input = pullReviewInput.parse(raw);
  const detail = await deps.detail(userId, input.repo, input.number);
  if (detail.state !== "open" && detail.state !== "draft")
    return { kind: "refused", code: "githubReviewClosed" };
  if (
    input.expectedHeadSha &&
    detail.headSha?.toLowerCase() !== input.expectedHeadSha
  )
    return { kind: "refused", code: "githubReviewHeadMoved" };
  const token = await resolvePullUserToken(userId, deps);
  if (token === null)
    return { kind: "refused", code: "githubReviewAuthorizationRequired" };
  const commitSha = input.expectedHeadSha ?? detail.headSha;
  try {
    const id = await deps.review(
      token, detail.repo, input.number, commitSha, input.body, input.event,
      input.comments?.length ? input.comments : undefined,
    );
    return { kind: "submitted", id };
  } catch (error) {
    if (error instanceof ReviewRefused)
      return { kind: "refused", code: error.code };
    throw error;
  }
}
