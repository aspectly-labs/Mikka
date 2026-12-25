import { z } from "zod";

export const githubIsoDateSchema = z.string().datetime({ offset: true });
export const githubUrlLinkSchema = z.string().url().max(2000).nullable();
export const githubNumericIdSchema = z.union([
  z.number().int().positive().max(Number.MAX_SAFE_INTEGER).transform(String),
  z.string().regex(/^[1-9]\d{0,39}$/),
]);

const pageInfoSchema = z.object({
  hasNextPage: z.boolean().optional(),
  hasPreviousPage: z.boolean().optional(),
});
const actorSchema = z
  .object({
    __typename: z.string().max(64).optional(),
    login: z.string(),
    avatarUrl: z.string().url().optional().nullable(),
  })
  .nullable();
const commitActorSchema = z.object({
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

export type GitHubCommitActor = z.infer<typeof commitActorSchema>;

export const pullCheckContextSchema = z.union([
  z.object({
    __typename: z.literal("CheckRun"),
    id: z.string().max(256).optional(),
    databaseId: githubNumericIdSchema.nullable().optional().catch(null),
    name: z.string().max(500),
    status: z.string(),
    conclusion: z.string().nullable(),
    detailsUrl: githubUrlLinkSchema,
    title: z.string().nullable().optional(),
    summary: z.string().nullable().optional(),
    startedAt: githubIsoDateSchema.nullable().optional().catch(null),
    completedAt: githubIsoDateSchema.nullable().optional().catch(null),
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
    targetUrl: githubUrlLinkSchema,
    description: z.string().nullable().optional(),
    createdAt: githubIsoDateSchema.nullable().optional().catch(null),
  }),
]);

const rollupSchema = z.enum(["SUCCESS", "PENDING", "FAILURE", "ERROR", "EXPECTED"]);
const reviewStateSchema = z.enum([
  "APPROVED",
  "CHANGES_REQUESTED",
  "COMMENTED",
  "DISMISSED",
  "PENDING",
]);
const diffSideSchema = z.enum(["LEFT", "RIGHT"]);
const graphqlMergeMethodSchema = z.enum(["MERGE", "SQUASH", "REBASE"]);

const requestedReviewerSchema = z.object({
  __typename: z.string().max(64).optional(),
  login: z.string().max(200).nullable().optional(),
  name: z.string().max(200).nullable().optional(),
  slug: z.string().max(200).nullable().optional(),
  avatarUrl: z.string().url().nullable().optional().catch(null),
});

const pullNodeSchema = z.object({
  id: z.string().max(256).optional(),
  number: z.number().int().positive(),
  title: z.string().max(1000),
  body: z.string().max(200000).optional(),
  bodyText: z.string().max(200000),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  isDraft: z.boolean(),
  createdAt: githubIsoDateSchema,
  updatedAt: githubIsoDateSchema,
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
      url: githubUrlLinkSchema.optional().catch(null),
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
      enabledAt: githubIsoDateSchema.nullable().optional().catch(null),
      mergeMethod: graphqlMergeMethodSchema.nullable().optional().catch(null),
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
      pageInfo: pageInfoSchema.optional(),
      nodes: z
        .array(
          z.object({
            requestedReviewer: requestedReviewerSchema.nullable().optional(),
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
                state: rollupSchema,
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
      pageInfo: pageInfoSchema.optional(),
      nodes: z
        .array(
          z.object({
            commit: z.object({
              oid: z.string(),
              abbreviatedOid: z.string().max(40).optional(),
              messageHeadline: z.string(),
              committedDate: githubIsoDateSchema.nullable().optional(),
              url: githubUrlLinkSchema.optional().catch(undefined),
              additions: z.number().int().nonnegative().optional(),
              deletions: z.number().int().nonnegative().optional(),
              changedFilesIfAvailable: z
                .number()
                .int()
                .nonnegative()
                .nullable()
                .optional(),
              author: commitActorSchema.nullable().optional(),
              authors: z
                .object({
                  nodes: z.array(commitActorSchema.nullable()).max(4),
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
      pageInfo: pageInfoSchema.optional(),
      nodes: z
        .array(
          z.object({
            id: z.string().max(256),
            fullDatabaseId: githubNumericIdSchema.nullable().optional().catch(null),
            body: z.string().optional(),
            bodyText: z.string().optional(),
            createdAt: githubIsoDateSchema.nullable().optional().catch(null),
            updatedAt: githubIsoDateSchema.nullable().optional().catch(null),
            url: githubUrlLinkSchema.optional().catch(null),
            isMinimized: z.boolean().optional(),
            authorAssociation: z.string().max(64).nullable().optional(),
            author: actorSchema.optional(),
          }),
        )
        .max(100),
    })
    .optional()
    .catch(undefined),
  reviews: z.object({
    totalCount: z.number().int().nonnegative().optional(),
    pageInfo: pageInfoSchema.optional(),
    nodes: z
      .array(
        z.object({
          id: z.string().max(256).optional(),
          fullDatabaseId: githubNumericIdSchema.nullable().optional().catch(null),
          author: actorSchema,
          state: reviewStateSchema,
          body: z.string().optional().catch(undefined),
          bodyText: z.string().optional().catch(undefined),
          submittedAt: githubIsoDateSchema.nullable(),
          url: githubUrlLinkSchema.optional().catch(null),
        }),
      )
      .max(50),
  }),
  reviewThreads: z
    .object({
      totalCount: z.number().int().nonnegative().optional(),
      pageInfo: pageInfoSchema.optional(),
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
            diffSide: diffSideSchema.nullable().optional(),
            startDiffSide: diffSideSchema.nullable().optional(),
            comments: z.object({
              totalCount: z.number().int().nonnegative().optional(),
              pageInfo: pageInfoSchema.optional(),
              nodes: z
                .array(
                  z.object({
                    id: z.string().max(256),
                    fullDatabaseId: githubNumericIdSchema.nullable().optional().catch(null),
                    body: z.string().optional(),
                    bodyText: z.string().optional(),
                    diffHunk: z.string().nullable().optional(),
                    createdAt: githubIsoDateSchema.nullable().optional().catch(null),
                    updatedAt: githubIsoDateSchema.nullable().optional().catch(null),
                    url: githubUrlLinkSchema.optional().catch(null),
                    outdated: z.boolean().optional(),
                    author: actorSchema.optional(),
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
      pageInfo: pageInfoSchema.optional(),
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

export const pullDetailResultSchema = z.object({
  data: z.object({
    repository: z.object({
      databaseId: z.number().int().positive(),
      nameWithOwner: z.string(),
      mergeCommitAllowed: z.boolean().optional(),
      squashMergeAllowed: z.boolean().optional(),
      rebaseMergeAllowed: z.boolean().optional(),
      autoMergeAllowed: z.boolean().optional(),
      deleteBranchOnMerge: z.boolean().optional(),
      pullRequest: pullNodeSchema.nullable(),
    }),
  }),
});

export type PullDetailRepository = z.infer<typeof pullDetailResultSchema>["data"]["repository"];
export type PullDetailRow = z.infer<typeof pullNodeSchema>;

export function safeAvatarUrl(url: string | null | undefined): string | null {
  return typeof url === "string" &&
    url.startsWith("https://avatars.githubusercontent.com/")
    ? url
    : null;
}

export function safeGitHubUrl(url: string | null | undefined): string | null {
  return typeof url === "string" && url.startsWith("https://github.com/")
    ? url
    : null;
}

export function boundedText(value: string | null | undefined, max: number): string {
  if (!value) return "";
  return value.length > max ? value.slice(0, max) : value;
}
