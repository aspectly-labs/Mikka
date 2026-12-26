import "server-only";
import { z } from "zod";
import {
  githubRepositoryReadCredential,
  GitHubAccessError,
} from "./user-access";
import { pullSummarySchema, rollupSchema } from "./pull-detail-schema";
import { mapPullSummary } from "./pull-detail-map";
import { readBoundedJsonResponse } from "./http-json";
import { requestBudgetSignal, type RequestBudget } from "../request-budget";
import { pullPageInput, type PullDirectoryPage } from "../pull-directory";

const query = `query PullDirectory($owner: String!, $name: String!, $after: String, $states: [PullRequestState!]) {
  repository(owner: $owner, name: $name) { databaseId nameWithOwner pullRequests(first: 20, after: $after, states: $states, orderBy: {field: UPDATED_AT, direction: DESC}) {
    totalCount pageInfo { hasNextPage endCursor }
    nodes { number title bodyText state isDraft createdAt updatedAt additions deletions headRefName baseRefName headRefOid mergeStateStatus reviewDecision
      author { login avatarUrl } labels(first: 100) { nodes { name } }
      commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }
    }
  } }
}`;
const pull = pullSummarySchema.extend({
  number: pullSummarySchema.shape.number.refine(Number.isSafeInteger),
  commits: z.object({
    nodes: z
      .array(
        z.object({
          commit: z.object({
            oid: z.string(),
            statusCheckRollup: z.object({ state: rollupSchema }).nullable(),
          }),
        }),
      )
      .max(1),
  }),
});
const result = z.object({
  data: z.object({
    repository: z.object({
      databaseId: z.number().int().positive(),
      nameWithOwner: z.string(),
      pullRequests: z.object({
        totalCount: z.number().int().nonnegative(),
        pageInfo: z.object({
          hasNextPage: z.boolean(),
          endCursor: z.string().nullable(),
        }),
        nodes: z.array(pull).max(20),
      }),
    }),
  }),
});

/** Bind both list and detail responses to the admitted repository's id and full name. */
export async function readPullRepository<T extends { databaseId: number; nameWithOwner: string }>(
  userId: string, repo: string, budget: RequestBudget, document: string, variables: Record<string, unknown>,
  schema: z.ZodType<{ data: { repository: T } }>,
): Promise<T> {
  const access = await githubRepositoryReadCredential(
    userId,
    "v2/github.com/" + repo.toLowerCase(),
    budget,
  );
  const [owner, name] = access.repository.fullName.split("/");
  const raw = await githubGraphql(access.token, budget, document, { ...variables, owner, name });
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new GitHubAccessError("githubUnavailable", 502);
  const repository = parsed.data.data.repository;
  if (
    String(repository.databaseId) !== access.repository.id ||
    repository.nameWithOwner.toLowerCase() !==
      access.repository.fullName.toLowerCase()
  )
    throw new GitHubAccessError("githubRepositoryForbidden", 403);
  return repository;
}

/** Same admitted user/App repository intersection as branch browsing. Never read arbitrary GitHub URLs or use a workspace peer's token. */
export async function repositoryPullDirectory(
  userId: string,
  input: z.input<typeof pullPageInput>,
  budget: RequestBudget,
): Promise<PullDirectoryPage> {
  const { repo, view, cursor, since } = pullPageInput.parse(input);
  const repository = await readPullRepository(userId, repo, budget, query, {
    after: cursor,
    states:
      view === "merged"
        ? ["MERGED"]
        : view === "all"
          ? ["OPEN", "CLOSED", "MERGED"]
          : ["OPEN"],
  }, result);
  const page = repository.pullRequests;
  if (
    page.pageInfo.hasNextPage &&
    (!page.pageInfo.endCursor || page.pageInfo.endCursor === cursor)
  )
    throw new GitHubAccessError("githubUnavailable", 502);
  // Pages run newest update first and a PR is never updated before it opens:
  // once a page reaches an update older than `since`, no later page can match.
  const floor = since ? Date.parse(since) : null;
  const exhausted =
    floor !== null &&
    page.nodes.some((row) => Date.parse(row.updatedAt) < floor);
  return {
    total: page.totalCount,
    cursor:
      page.pageInfo.hasNextPage && !exhausted ? page.pageInfo.endCursor : null,
    items: page.nodes.filter((row) => floor === null || Date.parse(row.createdAt) >= floor).map((row) => {
      const commit = row.commits.nodes[0]?.commit;
      const checks = commit?.oid === row.headRefOid ? commit.statusCheckRollup?.state ?? null : null;
      return { ...mapPullSummary(repository.nameWithOwner, row, checks), threads: [] };
    }),
  };
}

/**
 * One GitHub GraphQL read with the given credential. Every failure is the same
 * coded refusal: provider bodies, parse errors and network errors can carry
 * private source or the credential, so none of them leave as a cause.
 */
export async function githubGraphql(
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
    // error-cause: network errors may contain the credential-bearing request.
    throw new GitHubAccessError("githubUnavailable", 502);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new GitHubAccessError(
      response.status === 401
        ? "githubReconnectRequired"
        : response.status === 403
          ? "githubRepositoryForbidden"
          : "githubUnavailable",
      response.status === 401 ? 401 : response.status === 403 ? 403 : 502,
    );
  }
  const raw = await readBoundedJsonResponse(response, {
    maxBytes: 4 * 1024 * 1024,
    onError: () => new GitHubAccessError("githubUnavailable", 502),
  });
  // A partial GraphQL response is not a complete answer or a successful empty one.
  if (raw && typeof raw === "object" && "errors" in raw)
    throw new GitHubAccessError("githubUnavailable", 502);
  return raw;
}
