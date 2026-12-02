import "server-only";
import { z } from "zod";
import {
  githubRepositoryReadCredential,
  GitHubAccessError,
} from "./user-access";
import { githubGraphql } from "./pull-directory";
import type { RequestBudget } from "../request-budget";
import type {
  PullAutoMergeRequest,
  PullCheck,
  PullCommit,
  PullCommitAuthor,
  PullDetail,
  PullIssueComment,
  PullLabel,
  PullMergeMethod,
  PullMergeQueue,
  PullMergeQueueEntry,
  PullRepositoryMergeSettings,
  PullReview,
  PullReviewComment,
  PullReviewRequest,
  PullReviewThread,
  PullThreadComment,
  PullViewedFile,
} from "../pull-directory";

const query = `query PullDetail($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    databaseId
    nameWithOwner
    mergeCommitAllowed
    squashMergeAllowed
    rebaseMergeAllowed
    autoMergeAllowed
    deleteBranchOnMerge
    pullRequest(number: $number) {
      id
      number
      title
      body
      bodyText
      state
      isDraft
      createdAt
      updatedAt
      additions
      deletions
      changedFiles
      headRefName
      baseRefName
      headRefOid
      mergeStateStatus
      mergeable
      reviewDecision
      viewerCanUpdateBranch
      isInMergeQueue
      isMergeQueueEnabled
      mergeQueue { id url }
      mergeQueueEntry { id position state estimatedTimeToMerge }
      autoMergeRequest { enabledAt mergeMethod enabledBy { login } }
      author { login avatarUrl }
      labels(first: 100) { totalCount nodes { name color description } }
      reviewRequests(first: 50) {
        totalCount
        pageInfo { hasNextPage }
        nodes {
          requestedReviewer {
            __typename
            ... on User { login avatarUrl name }
            ... on Team { name slug avatarUrl }
            ... on Bot { login avatarUrl }
            ... on Mannequin { login avatarUrl }
          }
        }
      }
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              state
              contexts(first: 100) {
                pageInfo { hasNextPage }
                nodes {
                  __typename
                  ... on CheckRun {
                    id
                    databaseId
                    name
                    status
                    conclusion
                    detailsUrl
                    title
                    summary
                    startedAt
                    completedAt
                    checkSuite { app { name slug } }
                  }
                  ... on StatusContext {
                    context
                    state
                    targetUrl
                    description
                    createdAt
                  }
                }
              }
            }
          }
        }
      }
      commitList: commits(last: 25) {
        totalCount
        pageInfo { hasPreviousPage hasNextPage }
        nodes {
          commit {
            oid
            abbreviatedOid
            messageHeadline
            committedDate
            url
            additions
            deletions
            changedFilesIfAvailable
            author { name avatarUrl user { login avatarUrl } }
            authors(first: 4) { nodes { name avatarUrl user { login avatarUrl } } }
          }
        }
      }
      issueComments: comments(last: 100) {
        totalCount
        pageInfo { hasPreviousPage hasNextPage }
        nodes {
          id
          fullDatabaseId
          body
          bodyText
          createdAt
          updatedAt
          url
          isMinimized
          authorAssociation
          author { __typename login avatarUrl }
        }
      }
      reviews(last: 50) {
        totalCount
        pageInfo { hasPreviousPage hasNextPage }
        nodes {
          id
          fullDatabaseId
          author { __typename login avatarUrl }
          state
          body
          bodyText
          submittedAt
          url
        }
      }
      reviewThreads(first: 50) {
        totalCount
        pageInfo { hasNextPage }
        nodes {
          id
          isResolved
          isOutdated
          isCollapsed
          resolvedBy { login }
          path
          line
          originalLine
          startLine
          originalStartLine
          diffSide
          startDiffSide
          comments(first: 50) {
            totalCount
            pageInfo { hasNextPage }
            nodes {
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
        }
      }
      files(first: 100) {
        totalCount
        pageInfo { hasNextPage }
        nodes { path viewerViewedState }
      }
    }
  }
}`;

const date = z.string().datetime({ offset: true });
const link = z.string().url().max(2000).nullable();
const numericId = z.union([
  z.number().int().positive().max(Number.MAX_SAFE_INTEGER).transform(String),
  z.string().regex(/^[1-9]\d{0,39}$/),
]);
const pageInfo = z.object({
  hasNextPage: z.boolean().optional(),
  hasPreviousPage: z.boolean().optional(),
});
const actor = z
  .object({
    __typename: z.string().max(64).optional(),
    login: z.string(),
    avatarUrl: z.string().url().optional().nullable(),
  })
  .nullable();
const commitActor = z.object({
  name: z.string().nullable().optional(),
  avatarUrl: z.string().url().nullable().optional().catch(null),
  user: z
    .object({
      login: z.string(),
      avatarUrl: z.string().url().nullable().optional().catch(null),
    })
    .nullable()
    .optional(),
});

const context = z.union([
  z.object({
    __typename: z.literal("CheckRun"),
    id: z.string().max(256).optional(),
    databaseId: numericId.nullable().optional().catch(null),
    name: z.string().max(500),
    status: z.string(),
    conclusion: z.string().nullable(),
    detailsUrl: link,
    title: z.string().nullable().optional(),
    summary: z.string().nullable().optional(),
    startedAt: date.nullable().optional().catch(null),
    completedAt: date.nullable().optional().catch(null),
    checkSuite: z
      .object({
        app: z
          .object({
            name: z.string().max(200).nullable().optional(),
            slug: z.string().max(200).nullable().optional(),
          })
          .nullable()
          .optional(),
      })
      .nullable()
      .optional()
      .catch(null),
  }),
  z.object({
    __typename: z.literal("StatusContext"),
    context: z.string().max(500),
    state: z.string(),
    targetUrl: link,
    description: z.string().nullable().optional(),
    createdAt: date.nullable().optional().catch(null),
  }),
]);
const rollup = z.enum(["SUCCESS", "PENDING", "FAILURE", "ERROR", "EXPECTED"]);
const reviewState = z.enum([
  "APPROVED",
  "CHANGES_REQUESTED",
  "COMMENTED",
  "DISMISSED",
  "PENDING",
]);
const diffSide = z.enum(["LEFT", "RIGHT"]);
const graphqlMergeMethod = z.enum(["MERGE", "SQUASH", "REBASE"]);

const requestedReviewer = z.object({
  __typename: z.string().max(64).optional(),
  login: z.string().max(200).nullable().optional(),
  name: z.string().max(200).nullable().optional(),
  slug: z.string().max(200).nullable().optional(),
  avatarUrl: z.string().url().nullable().optional().catch(null),
});

const pull = z.object({
  id: z.string().max(256).optional(),
  number: z.number().int().positive(),
  title: z.string().max(1000),
  body: z.string().max(200000).optional(),
  bodyText: z.string().max(200000),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  isDraft: z.boolean(),
  createdAt: date,
  updatedAt: date,
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  changedFiles: z.number().int().nonnegative(),
  headRefName: z.string(),
  baseRefName: z.string(),
  headRefOid: z.string().regex(/^[0-9a-f]{40}$/),
  mergeStateStatus: z.string(),
  mergeable: z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]),
  reviewDecision: z.string().nullable(),
  viewerCanUpdateBranch: z.boolean().optional(),
  isInMergeQueue: z.boolean().optional(),
  isMergeQueueEnabled: z.boolean().optional(),
  mergeQueue: z
    .object({
      id: z.string().max(256),
      url: link.optional().catch(null),
    })
    .nullable()
    .optional()
    .catch(undefined),
  mergeQueueEntry: z
    .object({
      id: z.string().max(256).nullable().optional(),
      position: z.number().int().nonnegative().nullable().optional(),
      state: z.string().max(64).nullable().optional(),
      estimatedTimeToMerge: z.union([z.number(), z.string()]).nullable().optional(),
    })
    .nullable()
    .optional()
    .catch(undefined),
  autoMergeRequest: z
    .object({
      enabledAt: date.nullable().optional().catch(null),
      mergeMethod: graphqlMergeMethod.nullable().optional().catch(null),
      enabledBy: z.object({ login: z.string() }).nullable().optional(),
    })
    .nullable()
    .optional()
    .catch(undefined),
  author: z
    .object({ login: z.string(), avatarUrl: z.string().url() })
    .nullable(),
  labels: z.object({
    totalCount: z.number().int().nonnegative().optional(),
    nodes: z
      .array(
        z.object({
          name: z.string(),
          color: z.string().max(16).nullable().optional(),
          description: z.string().max(500).nullable().optional(),
        }),
      )
      .max(100),
  }),
  reviewRequests: z
    .object({
      totalCount: z.number().int().nonnegative().optional(),
      pageInfo: pageInfo.optional(),
      nodes: z
        .array(
          z.object({
            requestedReviewer: requestedReviewer.nullable().optional(),
          }),
        )
        .max(50),
    })
    .optional()
    .catch(undefined),
  commits: z.object({
    nodes: z
      .array(
        z.object({
          commit: z.object({
            oid: z.string(),
            statusCheckRollup: z
              .object({
                state: rollup,
                contexts: z.object({
                  pageInfo: z.object({ hasNextPage: z.boolean() }),
                  // Unknown context kinds stay out rather than failing the page.
                  nodes: z.array(z.unknown()).max(100),
                }),
              })
              .nullable(),
          }),
        }),
      )
      .max(1),
  }),
  commitList: z
    .object({
      totalCount: z.number().int().nonnegative(),
      pageInfo: pageInfo.optional(),
      nodes: z
        .array(
          z.object({
            commit: z.object({
              oid: z.string(),
              abbreviatedOid: z.string().max(40).optional(),
              messageHeadline: z.string(),
              committedDate: date.nullable().optional(),
              url: link.optional().catch(undefined),
              additions: z.number().int().nonnegative().optional(),
              deletions: z.number().int().nonnegative().optional(),
              changedFilesIfAvailable: z
                .number()
                .int()
                .nonnegative()
                .nullable()
                .optional(),
              author: commitActor.nullable().optional(),
              authors: z
                .object({
                  nodes: z.array(commitActor.nullable()).max(4),
                })
                .nullable()
                .optional()
                .catch(undefined),
            }),
          }),
        )
        .max(25),
    })
    .optional()
    .catch(undefined),
  issueComments: z
    .object({
      totalCount: z.number().int().nonnegative().optional(),
      pageInfo: pageInfo.optional(),
      nodes: z
        .array(
          z.object({
            id: z.string().max(256),
            fullDatabaseId: numericId.nullable().optional().catch(null),
            body: z.string().optional(),
            bodyText: z.string().optional(),
            createdAt: date.nullable().optional().catch(null),
            updatedAt: date.nullable().optional().catch(null),
            url: link.optional().catch(null),
            isMinimized: z.boolean().optional(),
            authorAssociation: z.string().max(64).nullable().optional(),
            author: actor.optional(),
          }),
        )
        .max(100),
    })
    .optional()
    .catch(undefined),
  reviews: z.object({
    totalCount: z.number().int().nonnegative().optional(),
    pageInfo: pageInfo.optional(),
    nodes: z
      .array(
        z.object({
          id: z.string().max(256).optional(),
          fullDatabaseId: numericId.nullable().optional().catch(null),
          author: actor,
          state: reviewState,
          body: z.string().optional().catch(undefined),
          bodyText: z.string().optional().catch(undefined),
          submittedAt: date.nullable(),
          url: link.optional().catch(null),
        }),
      )
      .max(50),
  }),
  reviewThreads: z
    .object({
      totalCount: z.number().int().nonnegative().optional(),
      pageInfo: pageInfo.optional(),
      nodes: z
        .array(
          z.object({
            id: z.string().max(256).optional(),
            isResolved: z.boolean(),
            isOutdated: z.boolean().optional(),
            isCollapsed: z.boolean().optional(),
            resolvedBy: z.object({ login: z.string() }).nullable().optional(),
            path: z.string().max(4096).nullable().optional(),
            line: z.number().int().nullable().optional(),
            originalLine: z.number().int().nullable().optional(),
            startLine: z.number().int().nullable().optional(),
            originalStartLine: z.number().int().nullable().optional(),
            diffSide: diffSide.nullable().optional(),
            startDiffSide: diffSide.nullable().optional(),
            comments: z.object({
              totalCount: z.number().int().nonnegative().optional(),
              pageInfo: pageInfo.optional(),
              nodes: z
                .array(
                  z.object({
                    id: z.string().max(256),
                    fullDatabaseId: numericId.nullable().optional().catch(null),
                    body: z.string().optional(),
                    bodyText: z.string().optional(),
                    diffHunk: z.string().nullable().optional(),
                    createdAt: date.nullable().optional().catch(null),
                    updatedAt: date.nullable().optional().catch(null),
                    url: link.optional().catch(null),
                    outdated: z.boolean().optional(),
                    author: actor.optional(),
                  }),
                )
                .max(50),
            }),
          }),
        )
        .max(50),
    })
    .optional()
    .catch(undefined),
  files: z
    .object({
      totalCount: z.number().int().nonnegative().optional(),
      pageInfo: pageInfo.optional(),
      nodes: z
        .array(
          z.object({
            path: z.string().max(4096),
            viewerViewedState: z.enum(["VIEWED", "UNVIEWED", "DISMISSED"]),
          }),
        )
        .max(100),
    })
    .optional()
    .catch(undefined),
});

const result = z.object({
  data: z.object({
    repository: z.object({
      databaseId: z.number().int().positive(),
      nameWithOwner: z.string(),
      mergeCommitAllowed: z.boolean().optional(),
      squashMergeAllowed: z.boolean().optional(),
      rebaseMergeAllowed: z.boolean().optional(),
      autoMergeAllowed: z.boolean().optional(),
      deleteBranchOnMerge: z.boolean().optional(),
      pullRequest: pull.nullable(),
    }),
  }),
});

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

function mapMergeMethod(
  method: "MERGE" | "SQUASH" | "REBASE" | null | undefined,
): PullMergeMethod | null {
  if (method === "MERGE") return "merge";
  if (method === "SQUASH") return "squash";
  if (method === "REBASE") return "rebase";
  return null;
}

function boundedText(value: string | null | undefined, max: number): string {
  if (!value) return "";
  return value.length > max ? value.slice(0, max) : value;
}

function normalizeCommitAuthors(
  authorsNodes: readonly (z.infer<typeof commitActor> | null)[] | null | undefined,
  primaryAuthor: z.infer<typeof commitActor> | null | undefined,
): PullCommitAuthor[] {
  const collect = (
    nodes: readonly (z.infer<typeof commitActor> | null)[],
  ): PullCommitAuthor[] => {
    const seen = new Map<string, PullCommitAuthor>();
    for (const node of nodes) {
      if (!node) continue;
      const login = node.user?.login?.trim()
        ? boundedText(node.user.login.trim(), 200)
        : null;
      const name = node.name?.trim() ? boundedText(node.name.trim(), 200) : null;
      if (!login && !name) continue;
      const avatarUrl =
        safeAvatarUrl(node.user?.avatarUrl) ?? safeAvatarUrl(node.avatarUrl);
      const key = (login ?? name)!.toLowerCase();
      const existing = seen.get(key);
      if (existing) {
        if (!existing.name && name) existing.name = name;
        if (!existing.avatarUrl && avatarUrl) existing.avatarUrl = avatarUrl;
        continue;
      }
      seen.set(key, { login, name, avatarUrl });
    }
    return [...seen.values()];
  };
  const fromList = authorsNodes?.length ? collect(authorsNodes) : [];
  if (fromList.length > 0) return fromList;
  return primaryAuthor ? collect([primaryAuthor]) : [];
}

/** GitHub's check vocabulary in the page's four words. */
export function pullCheckState(
  run: z.infer<typeof context>,
): PullCheck["state"] {
  if (run.__typename === "StatusContext")
    return run.state === "SUCCESS"
      ? "success"
      : run.state === "PENDING" || run.state === "EXPECTED"
        ? "pending"
        : "failure";
  if (run.status !== "COMPLETED") return "pending";
  if (
    run.conclusion === "SUCCESS" ||
    run.conclusion === "NEUTRAL"
  )
    return "success";
  if (run.conclusion === "SKIPPED" || run.conclusion === "STALE")
    return "skipped";
  return "failure";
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
  const parsed = result.safeParse(
    await githubGraphql(access.token, budget, query, { owner, name, number }),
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
  const checkRuns = (current?.statusCheckRollup?.contexts.nodes ?? []).flatMap(
    (raw): PullCheck[] => {
      const item = context.safeParse(raw);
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
            ...(run.completedAt !== undefined ? { completedAt: run.completedAt } : {}),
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
    },
  );

  const reviews: PullReview[] = row.reviews.nodes.map((review) => {
    const bodyText = review.bodyText?.trim();
    const bodyMarkdown = review.body?.trim();
    const avatar = safeAvatarUrl(review.author?.avatarUrl);
    const url = safeGitHubUrl(review.url);
    return {
      ...(review.id ? { id: review.id } : {}),
      ...(review.fullDatabaseId !== undefined
        ? { databaseId: review.fullDatabaseId }
        : {}),
      author: review.author?.login ?? null,
      ...(avatar ? { authorAvatar: avatar } : {}),
      ...(review.author?.__typename
        ? { authorType: review.author.__typename }
        : {}),
      state: review.state,
      submittedAt: review.submittedAt,
      ...(bodyText ? { body: boundedText(bodyText, 10000) } : {}),
      ...(bodyMarkdown ? { bodyMarkdown: boundedText(bodyMarkdown, 65536) } : {}),
      ...(url ? { url } : {}),
    };
  });
  const reviewsCount = row.reviews.totalCount;
  const moreReviews =
    row.reviews.pageInfo !== undefined || reviewsCount !== undefined
      ? Boolean(
          row.reviews.pageInfo?.hasPreviousPage ||
            row.reviews.pageInfo?.hasNextPage ||
            (reviewsCount !== undefined && reviewsCount > reviews.length),
        )
      : undefined;

  const commits: PullCommit[] | undefined = row.commitList
    ? row.commitList.nodes.map(({ commit: item }) => {
        const authors = normalizeCommitAuthors(item.authors?.nodes, item.author);
        const firstAuthor = authors[0]
          ? (authors[0].login ?? authors[0].name)
          : (item.author?.user?.login ?? item.author?.name ?? null);
        return {
          oid: item.oid,
          shortOid: item.abbreviatedOid || item.oid.slice(0, 7),
          message: item.messageHeadline.slice(0, 500),
          author: firstAuthor,
          ...(authors.length > 0 ? { authors } : {}),
          committedAt: item.committedDate ?? null,
          url: item.url ?? null,
          ...(item.additions !== undefined ? { additions: item.additions } : {}),
          ...(item.deletions !== undefined ? { deletions: item.deletions } : {}),
          ...(typeof item.changedFilesIfAvailable === "number"
            ? { changedFiles: item.changedFilesIfAvailable }
            : {}),
        };
      })
    : undefined;
  const commitCount = row.commitList
    ? (row.commitList.totalCount ?? commits?.length ?? 0)
    : undefined;
  const moreCommits = row.commitList
    ? Boolean(
        row.commitList.pageInfo?.hasPreviousPage ||
          row.commitList.pageInfo?.hasNextPage ||
          row.commitList.totalCount > row.commitList.nodes.length,
      )
    : undefined;

  const issueComments: PullIssueComment[] | undefined = row.issueComments
    ? row.issueComments.nodes.map((comment) => {
        const bodyText = boundedText(comment.bodyText ?? comment.body ?? "", 65536);
        const body = boundedText(comment.body ?? comment.bodyText ?? "", 65536);
        return {
          id: comment.id,
          databaseId: comment.fullDatabaseId ?? null,
          author: comment.author?.login ?? null,
          authorAvatar: safeAvatarUrl(comment.author?.avatarUrl),
          authorType: comment.author?.__typename ?? null,
          authorAssociation: comment.authorAssociation ?? null,
          body,
          bodyText,
          createdAt: comment.createdAt ?? null,
          updatedAt: comment.updatedAt ?? null,
          url: safeGitHubUrl(comment.url),
          isMinimized: Boolean(comment.isMinimized),
        };
      })
    : undefined;
  const issueCommentsCount = row.issueComments
    ? (row.issueComments.totalCount ?? issueComments?.length ?? 0)
    : undefined;
  const moreIssueComments = row.issueComments
    ? Boolean(
        row.issueComments.pageInfo?.hasPreviousPage ||
          row.issueComments.pageInfo?.hasNextPage ||
          (row.issueComments.totalCount !== undefined &&
            row.issueComments.totalCount > row.issueComments.nodes.length),
      )
    : undefined;

  const reviewThreads: PullReviewThread[] | undefined = row.reviewThreads
    ? row.reviewThreads.nodes.map((thread, index) => {
        const threadComments: PullThreadComment[] = thread.comments.nodes.map(
          (comment) => {
            const bodyText = boundedText(
              comment.bodyText ?? comment.body ?? "",
              65536,
            );
            const body = boundedText(
              comment.body ?? comment.bodyText ?? "",
              65536,
            );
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
              body,
              bodyText,
              ...(diffHunk !== undefined ? { diffHunk } : {}),
              createdAt: comment.createdAt ?? null,
              updatedAt: comment.updatedAt ?? null,
              url: safeGitHubUrl(comment.url),
              outdated: Boolean(comment.outdated),
            };
          },
        );
        const totalComments =
          thread.comments.totalCount ?? threadComments.length;
        const hasMoreComments = Boolean(
          thread.comments.pageInfo?.hasNextPage ||
            totalComments > threadComments.length,
        );
        const threadDiffHunk = threadComments[0]?.diffHunk;
        return {
          id: thread.id ?? threadComments[0]?.id ?? `thread-${index}`,
          isResolved: thread.isResolved,
          isOutdated: Boolean(thread.isOutdated),
          isCollapsed: Boolean(thread.isCollapsed),
          resolvedBy: thread.resolvedBy?.login ?? null,
          path: thread.path ?? null,
          line: thread.line ?? null,
          originalLine: thread.originalLine ?? null,
          startLine: thread.startLine ?? null,
          originalStartLine: thread.originalStartLine ?? null,
          side: thread.diffSide ?? null,
          startSide: thread.startDiffSide ?? null,
          ...(threadDiffHunk !== undefined ? { diffHunk: threadDiffHunk } : {}),
          comments: threadComments,
          totalComments,
          hasMoreComments,
        };
      })
    : undefined;
  const reviewThreadsCount = row.reviewThreads
    ? (row.reviewThreads.totalCount ?? reviewThreads?.length ?? 0)
    : undefined;
  const moreReviewThreads = row.reviewThreads
    ? Boolean(
        row.reviewThreads.pageInfo?.hasNextPage ||
          (row.reviewThreads.totalCount !== undefined &&
            row.reviewThreads.totalCount > row.reviewThreads.nodes.length),
      )
    : undefined;

  // Backwards-compatible root comment list per thread, enriched with thread ID and true reply counts.
  const comments: PullReviewComment[] | undefined = reviewThreads
    ? reviewThreads.flatMap((thread): PullReviewComment[] => {
        const first = thread.comments[0];
        const previewBody = first?.bodyText.trim() || first?.body.trim() || "";
        if (!first || !previewBody) return [];
        return [
          {
            id: first.id,
            threadId: thread.id,
            databaseId: first.databaseId,
            author: first.author,
            body: boundedText(previewBody, 10000),
            path: thread.path,
            line: thread.line,
            side: thread.side,
            startLine: thread.startLine,
            resolved: thread.isResolved,
            isOutdated: thread.isOutdated,
            createdAt: first.createdAt,
            state: thread.isResolved ? "RESOLVED" : "OPEN",
            url: first.url,
            replyCount: Math.max(0, thread.totalComments - 1),
            totalComments: thread.totalComments,
            hasMoreComments: thread.hasMoreComments,
          },
        ];
      })
    : undefined;

  const labelDetails: PullLabel[] = row.labels.nodes.map((label) => ({
    name: label.name,
    color: label.color ?? null,
    description: label.description ?? null,
  }));

  const reviewRequests: PullReviewRequest[] | undefined = row.reviewRequests
    ? row.reviewRequests.nodes.flatMap((node): PullReviewRequest[] => {
        const reviewer = node.requestedReviewer;
        if (!reviewer) return [];
        const kind: PullReviewRequest["kind"] =
          reviewer.__typename === "User"
            ? "user"
            : reviewer.__typename === "Team"
              ? "team"
              : reviewer.__typename === "Bot"
                ? "bot"
                : reviewer.__typename === "Mannequin"
                  ? "mannequin"
                  : "other";
        return [
          {
            kind,
            login: reviewer.login ?? null,
            name: reviewer.name ?? null,
            slug: reviewer.slug ?? null,
            avatarUrl: safeAvatarUrl(reviewer.avatarUrl),
          },
        ];
      })
    : undefined;
  const reviewRequestsCount = row.reviewRequests
    ? (row.reviewRequests.totalCount ?? reviewRequests?.length ?? 0)
    : undefined;
  const moreReviewRequests = row.reviewRequests
    ? Boolean(
        row.reviewRequests.pageInfo?.hasNextPage ||
          (row.reviewRequests.totalCount !== undefined &&
            row.reviewRequests.totalCount > row.reviewRequests.nodes.length),
      )
    : undefined;

  const hasMergePolicy =
    repository.mergeCommitAllowed !== undefined ||
    repository.squashMergeAllowed !== undefined ||
    repository.rebaseMergeAllowed !== undefined ||
    repository.autoMergeAllowed !== undefined ||
    repository.deleteBranchOnMerge !== undefined;
  const mergeQueue: PullMergeQueue | null | undefined =
    row.mergeQueue === undefined
      ? undefined
      : row.mergeQueue
        ? { id: row.mergeQueue.id, url: safeGitHubUrl(row.mergeQueue.url) }
        : null;
  const mergeQueueEntry: PullMergeQueueEntry | null | undefined =
    row.mergeQueueEntry === undefined
      ? undefined
      : row.mergeQueueEntry
        ? {
            id: row.mergeQueueEntry.id ?? null,
            position: row.mergeQueueEntry.position ?? null,
            state: row.mergeQueueEntry.state ?? null,
            estimatedTimeToMerge:
              row.mergeQueueEntry.estimatedTimeToMerge ?? null,
          }
        : null;
  const autoMergeRequest: PullAutoMergeRequest | null | undefined =
    row.autoMergeRequest === undefined
      ? undefined
      : row.autoMergeRequest
        ? {
            enabledAt: row.autoMergeRequest.enabledAt ?? null,
            enabledBy: row.autoMergeRequest.enabledBy?.login ?? null,
            mergeMethod: mapMergeMethod(row.autoMergeRequest.mergeMethod),
          }
        : null;
  const mergeSettings: PullRepositoryMergeSettings | undefined = hasMergePolicy
    ? (() => {
        const mergeCommitAllowed = Boolean(repository.mergeCommitAllowed);
        const squashMergeAllowed = Boolean(repository.squashMergeAllowed);
        const rebaseMergeAllowed = Boolean(repository.rebaseMergeAllowed);
        const allowedMethods: PullMergeMethod[] = [
          ...(mergeCommitAllowed ? (["merge"] as const) : []),
          ...(squashMergeAllowed ? (["squash"] as const) : []),
          ...(rebaseMergeAllowed ? (["rebase"] as const) : []),
        ];
        return {
          mergeCommitAllowed,
          squashMergeAllowed,
          rebaseMergeAllowed,
          autoMergeAllowed: Boolean(repository.autoMergeAllowed),
          deleteBranchOnMerge: Boolean(repository.deleteBranchOnMerge),
          allowedMethods,
          mergeQueueEnabled: Boolean(
            row.isMergeQueueEnabled || row.mergeQueue,
          ),
          mergeQueueUrl: mergeQueue?.url ?? null,
        };
      })()
    : undefined;

  const viewedFiles: PullViewedFile[] | undefined = row.files
    ? row.files.nodes.map((file) => ({
        path: file.path,
        state: file.viewerViewedState,
      }))
    : undefined;
  const moreViewedFiles = row.files
    ? Boolean(
        row.files.pageInfo?.hasNextPage ||
          (row.files.totalCount !== undefined &&
            row.files.totalCount > row.files.nodes.length),
      )
    : undefined;

  return {
    ...(row.id ? { nodeId: row.id } : {}),
    url: `https://github.com/${repository.nameWithOwner}/pull/${row.number}`,
    repo: repository.nameWithOwner,
    number: row.number,
    title: row.title,
    state:
      row.state === "MERGED"
        ? "merged"
        : row.state === "CLOSED"
          ? "closed"
          : row.isDraft
            ? "draft"
            : "open",
    isDraft: row.isDraft,
    author: row.author?.login ?? null,
    authorAvatar: safeAvatarUrl(row.author?.avatarUrl),
    updatedAt: row.updatedAt,
    createdAt: row.createdAt,
    body: row.bodyText,
    ...(row.body !== undefined ? { bodyMarkdown: row.body } : {}),
    head: row.headRefName,
    base: row.baseRefName,
    headSha: row.headRefOid,
    checks: current?.statusCheckRollup?.state ?? null,
    mergeState: row.mergeStateStatus,
    reviewDecision: row.reviewDecision,
    additions: row.additions,
    deletions: row.deletions,
    labels: row.labels.nodes.map((label) => label.name),
    labelDetails,
    changedFiles: row.changedFiles,
    mergeable: row.mergeable,
    ...(row.viewerCanUpdateBranch !== undefined
      ? { viewerCanUpdateBranch: row.viewerCanUpdateBranch }
      : {}),
    ...(row.isInMergeQueue !== undefined
      ? { isInMergeQueue: row.isInMergeQueue }
      : {}),
    ...(row.isMergeQueueEnabled !== undefined
      ? { isMergeQueueEnabled: row.isMergeQueueEnabled }
      : {}),
    ...(mergeQueue !== undefined ? { mergeQueue } : {}),
    ...(mergeQueueEntry !== undefined ? { mergeQueueEntry } : {}),
    ...(autoMergeRequest !== undefined ? { autoMergeRequest } : {}),
    ...(mergeSettings ? { mergeSettings } : {}),
    ...(reviewRequests
      ? {
          reviewRequests,
          reviewRequestsCount,
          moreReviewRequests,
        }
      : {}),
    checkRuns,
    moreChecks:
      current?.statusCheckRollup?.contexts.pageInfo.hasNextPage ?? false,
    reviews,
    ...(reviewsCount !== undefined ? { reviewsCount } : {}),
    ...(moreReviews !== undefined ? { moreReviews } : {}),
    ...(commits ? { commits, commitCount, moreCommits } : {}),
    ...(issueComments
      ? { issueComments, issueCommentsCount, moreIssueComments }
      : {}),
    ...(reviewThreads
      ? { reviewThreads, reviewThreadsCount, moreReviewThreads }
      : {}),
    ...(comments ? { comments } : {}),
    ...(viewedFiles ? { viewedFiles, moreViewedFiles } : {}),
  };
}
