import "server-only";
import type { z } from "zod";
import {
  githubRepositoryReadCredential,
  githubTokenForUser,
  GitHubAccessError,
} from "./user-access";
import { githubGraphql } from "./pull-directory";
import type { RequestBudget } from "../request-budget";
import type { PullCheck, PullDetail } from "../pull-directory";
import { PULL_DETAIL_QUERY } from "./pull-detail-query";
import {
  boundedText,
  pullCheckContextSchema,
  pullDetailResultSchema,
} from "./pull-detail-schema";
import { mapPullDetail } from "./pull-detail-map";

/** GitHub's check vocabulary in the page's four words. */
export function pullCheckState(
  run: z.infer<typeof pullCheckContextSchema>,
): PullCheck["state"] {
  if (run.__typename === "StatusContext")
    return run.state === "SUCCESS"
      ? "success"
      : run.state === "PENDING" || run.state === "EXPECTED"
        ? "pending"
        : "failure";
  if (run.status !== "COMPLETED") return "pending";
  if (run.conclusion === "SUCCESS" || run.conclusion === "NEUTRAL")
    return "success";
  if (run.conclusion === "SKIPPED" || run.conclusion === "STALE")
    return "skipped";
  return "failure";
}

function mapPullCheckRuns(nodes: readonly unknown[]): PullCheck[] {
  return nodes.flatMap((raw): PullCheck[] => {
    const item = pullCheckContextSchema.safeParse(raw);
    if (!item.success) return [];
    const run = item.data;
    if (run.__typename === "CheckRun") {
      const title = run.title?.trim() ? boundedText(run.title.trim(), 500) : null;
      const summary = run.summary?.trim()
        ? boundedText(run.summary.trim(), 4000)
        : null;
      return [
        {
          name: run.name,
          state: pullCheckState(run),
          url: run.detailsUrl,
          kind: "check_run",
          ...(run.databaseId !== undefined || run.id !== undefined
            ? { id: run.databaseId ?? run.id ?? null }
            : {}),
          status: run.status,
          conclusion: run.conclusion,
          ...(title !== null ? { title } : {}),
          ...(summary !== null ? { summary } : {}),
          ...(run.startedAt !== undefined ? { startedAt: run.startedAt } : {}),
          ...(run.completedAt !== undefined
            ? { completedAt: run.completedAt }
            : {}),
          ...(run.checkSuite?.app
            ? {
                appName: run.checkSuite.app.name ?? null,
                appSlug: run.checkSuite.app.slug ?? null,
              }
            : {}),
        },
      ];
    }
    const description = run.description?.trim()
      ? boundedText(run.description.trim(), 1000)
      : null;
    return [
      {
        name: run.context,
        state: pullCheckState(run),
        url: run.targetUrl,
        kind: "status_context",
        status: run.state,
        ...(description !== null ? { description } : {}),
        ...(run.createdAt !== undefined ? { startedAt: run.createdAt } : {}),
      },
    ];
  });
}

/**
 * One pull request's page: its summary, checks on the current head, top-level discussion
 * comments, reviews, full review threads, merge policy, and file viewed state. Same
 * admitted repository and credential as the directory (githubRepositoryReadCredential),
 * so a number can never reach another repository's pull request.
 */
export async function readPullDetail(
  userId: string,
  repo: string,
  number: number,
  budget: RequestBudget,
): Promise<PullDetail> {
  const access = await githubRepositoryReadCredential(
    userId,
    "v2/github.com/" + repo.toLowerCase(),
    budget,
  );
  const [owner, name] = access.repository.fullName.split("/");
  const parsed = pullDetailResultSchema.safeParse(
    await githubGraphql(access.token, budget, PULL_DETAIL_QUERY, {
      owner,
      name,
      number,
    }),
  );
  if (!parsed.success) throw new GitHubAccessError("githubUnavailable", 502);
  const repository = parsed.data.data.repository;
  if (
    String(repository.databaseId) !== access.repository.id ||
    repository.nameWithOwner.toLowerCase() !==
      access.repository.fullName.toLowerCase()
  )
    throw new GitHubAccessError("githubRepositoryForbidden", 403);
  const row = repository.pullRequest;
  if (!row || row.number !== number)
    throw new GitHubAccessError("githubPullRequestInvalid", 404);
  const commit = row.commits.nodes[0]?.commit;
  const current = commit?.oid === row.headRefOid ? commit : undefined;
  const rollup = current?.statusCheckRollup;
  const checkRuns = mapPullCheckRuns(rollup?.contexts.nodes ?? []);
  return mapPullDetail(
    repository,
    row,
    checkRuns,
    rollup
      ? { state: rollup.state, hasNextPage: rollup.contexts.pageInfo.hasNextPage }
      : undefined,
  );
}

/** Read through repository admission first. Writes always use the person's own token. */
export function pullWriteAccess(budget: RequestBudget) {
  return {
    detail: (userId: string, repo: string, number: number) => readPullDetail(userId, repo, number, budget),
    userToken: async (userId: string) => (await githubTokenForUser(userId, { budget })).token,
  };
}

export type PullWriteAccess = ReturnType<typeof pullWriteAccess>;

export async function resolvePullUserToken(
  userId: string,
  deps: Pick<PullWriteAccess, "userToken">,
): Promise<string | null> {
  try {
    return await deps.userToken(userId);
  } catch (error) {
    if (error instanceof GitHubAccessError) return null;
    throw error;
  }
}
