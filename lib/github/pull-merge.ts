import "server-only";
import {
  FactoryMergeRefused,
  githubMergeApi,
  refusalFor,
  type GitHubMergePort,
} from "../factory/merge";
import { pullWriteAccess, resolvePullUserToken, type PullWriteAccess } from "./pull-detail";
import { GitHubAccessError } from "./user-access-error";
import type { RequestBudget } from "../request-budget";
import {
  pullMergeInput,
  type PullMergeInput,
  type PullMergeResult,
} from "../pull-directory";

export type PullMergeDependencies = PullWriteAccess & {
  github: GitHubMergePort;
};

export function pullMergeDependencies(
  budget: RequestBudget,
): PullMergeDependencies {
  return {
    ...pullWriteAccess(budget),
    github: githubMergeApi(fetch, budget),
  };
}

/**
 * Merges one pull request by itself, for PRs with or without a task (S3). The rules are the
 * task review's (lib/coding-workspace/task-review/merge.ts): only a signed-in person, as
 * themselves, with their own GitHub token, so branch protection, required checks and their
 * repository permission decide; bound to the head they looked at; failing checks need the
 * person's explicit go-ahead. A merged task PR reaches its task through the webhook, as an
 * outside merge always has.
 */
export async function mergePullRequest<T = never>(
  userId: string,
  raw: PullMergeInput,
  deps: PullMergeDependencies,
  whenReady?: (submit: () => Promise<PullMergeResult>) => Promise<PullMergeResult | T>,
): Promise<PullMergeResult | T> {
  const refused = (error: unknown) => mergeRefusal(error, !!whenReady);
  const prepared = await prepareMerge(userId, raw, deps, !!whenReady).catch(refused);
  const submit = typeof prepared === "function" ? () => prepared().catch(refused) : async () => prepared;
  return whenReady ? whenReady(submit) : submit();
}

function mergeRefusal(error: unknown, deferred: boolean): PullMergeResult {
  if (error instanceof FactoryMergeRefused)
    return { kind: "refused", code: error.code };
  if (deferred && error instanceof GitHubAccessError && ["githubNotConnected", "githubReconnectRequired", "githubRepositoryForbidden"].includes(error.code))
    return { kind: "refused", code: "githubMergeAuthorizationRequired" };
  throw error;
}

// Read GitHub before claiming a deferred intent. Only the final, SHA-bound
// write needs to serialize with cancellation and re-arming.
async function prepareMerge(
  userId: string, raw: PullMergeInput, deps: PullMergeDependencies, deferred: boolean,
): Promise<PullMergeResult | (() => Promise<PullMergeResult>)> {
  const input = pullMergeInput.parse(raw);
  const detail = await deps.detail(userId, input.repo, input.number);
  if (detail.headSha !== input.expectedHeadSha)
    return { kind: "refused", code: "githubMergeHeadMoved" };
  if (detail.state === "merged") return { kind: "merged", mergeCommitSha: null };
  if (detail.state === "closed")
    return { kind: "refused", code: "githubMergeClosed" };
  if (deferred && (
    detail.state !== "open" || detail.mergeable !== "MERGEABLE" ||
    detail.mergeState !== "CLEAN" || detail.isInMergeQueue ||
    (detail.checks !== null && detail.checks !== "SUCCESS") ||
    detail.reviewDecision === "CHANGES_REQUESTED" || detail.reviewDecision === "REVIEW_REQUIRED" ||
    detail.checkRuns.some(check => check.state === "failure" || check.state === "pending")
  )) return { kind: "refused", code: "githubMergeBlocked" };
  const failing = detail.checkRuns.filter(
    (check) => check.state === "failure",
  ).length;
  if (failing && !input.confirmFailedChecks)
    return { kind: "needs_confirm", failing };
  const token = deferred ? await deps.userToken(userId) : await resolvePullUserToken(userId, deps);
  if (token === null)
    return { kind: "refused", code: "githubMergeAuthorizationRequired" };
  const repo = detail.repo;
  const pull = await deps.github.pullRequest(token, repo, input.number);
  if (pull.headSha.toLowerCase() !== input.expectedHeadSha)
    return { kind: "refused", code: "githubMergeHeadMoved" };
  if (pull.merged) return { kind: "merged", mergeCommitSha: pull.mergeCommitSha };
  if (pull.state !== "open")
    return { kind: "refused", code: "githubMergeClosed" };
  if (deferred && pull.mergeableState !== "clean")
    return { kind: "refused", code: "githubMergeBlocked" };
  const methods = await deps.github.mergeMethods(token, repo);
  const method =
    input.method && methods.includes(input.method)
      ? input.method
      : methods[0];
  if (!method) return { kind: "refused", code: "githubMergeBlocked" };
  return async () => {
    let merged: Awaited<ReturnType<GitHubMergePort["merge"]>>;
    try {
      merged = await deps.github.merge(token, repo, input.number, {
        sha: input.expectedHeadSha,
        method,
      });
    } catch (error) {
      // The answer can be lost after GitHub merged (a timeout, a reset): read the PR once more
      // before calling it a failure. Only this head merged counts as this merge.
      try {
        const after = await deps.github.pullRequest(token, repo, input.number);
        if (after.merged && after.headSha.toLowerCase() === input.expectedHeadSha)
          return { kind: "merged", mergeCommitSha: after.mergeCommitSha };
      } catch {
        throw error;
      }
      throw error;
    }
    return merged.merged
      ? { kind: "merged", mergeCommitSha: merged.mergeCommitSha }
      : { kind: "refused", code: refusalFor(merged.status, pull.mergeableState) };
  };
}
