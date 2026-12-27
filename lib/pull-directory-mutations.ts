import { z } from "zod";
import type { PullIssueComment, PullThreadComment } from "./pull-directory-detail-types";

const pullRepoSchema = z
  .string()
  .regex(/^[\w.-]+\/[\w.-]+$/)
  .refine(
    (value) => value.split("/").every((part) => part !== "." && part !== ".."),
    "invalid repository",
  )
  .max(200);

const pullNumberSchema = z.number().int().positive().max(9_999_999_999);
const pullHeadShaSchema = z.string().regex(/^[a-f0-9]{40}$/);

const pullFilePathSchema = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[^/\\][^\\]{0,1023}$/)
  .refine(
    (value) =>
      !value.includes("\u0000") &&
      value.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
    "invalid file path",
  );

const githubNodeIdSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_=-]{1,200}$/);

const pullViews = ["open", "ready", "merged", "all"] as const;
const pullReviewEvents = ["APPROVE", "REQUEST_CHANGES", "COMMENT"] as const;
const pullLifecycleActions = [
  "mark_ready",
  "convert_to_draft",
  "close",
  "reopen",
  "update_branch",
] as const;

export const pullPageInput = z.strictObject({
  repo: pullRepoSchema,
  cursor: z.string().min(1).max(1024).nullable().default(null),
  view: z.enum(pullViews).default("open"),
  /** Only pull requests opened at or after this instant. */
  since: z.iso.datetime({ offset: true }).nullable().default(null),
});

/** The query for one pull request's changed files (app/api/integrations/github/repositories/pulls/files). */
export const pullFilesQuery = z.strictObject({
  repo: pullRepoSchema,
  number: z
    .string()
    .regex(/^[1-9]\d{0,9}$/)
    .refine((value) => Number.isSafeInteger(Number(value)), "invalid number"),
});

/** The query for one pull request file's base and head contents (app/api/integrations/github/repositories/pulls/file). */
export const pullFileQuery = z.strictObject({
  repo: pullRepoSchema,
  baseSha: pullHeadShaSchema,
  headSha: pullHeadShaSchema,
  path: pullFilePathSchema,
  oldPath: pullFilePathSchema.optional(),
});

/** The query for one pull request's page and its merge: the same admitted repository as the directory. */
export const pullDetailQuery = pullFilesQuery;

/** Merging one PR by itself, bound to the head the person looked at (app/api/integrations/github/repositories/pulls/merge). */
export const pullMergeInput = z.strictObject({
  repo: pullRepoSchema,
  number: pullNumberSchema,
  expectedHeadSha: pullHeadShaSchema,
  method: z.enum(["merge", "squash", "rebase"]).optional(),
  /** The person saw failing checks and merges anyway (the review page's 仍然合并). */
  confirmFailedChecks: z.boolean().default(false),
});
export type PullMergeInput = z.input<typeof pullMergeInput>;
const threadPullTarget = z.strictObject({
  repo: pullRepoSchema,
  number: pullNumberSchema,
  confirmFailedChecks: z.boolean().optional(),
});
export const threadPullMergeInput = z.discriminatedUnion("enabled", [
  threadPullTarget.extend({ enabled: z.literal(true), headSha: pullHeadShaSchema }),
  threadPullTarget.extend({ enabled: z.literal(false), headSha: pullHeadShaSchema.nullish() }),
]);
export type ThreadPullMergeInput = z.input<typeof threadPullMergeInput>;
export type PullMergeResult =
  | { kind: "merged"; mergeCommitSha: string | null }
  | { kind: "needs_confirm"; failing: number }
  | { kind: "refused"; code: string };

export type PullReviewEvent = (typeof pullReviewEvents)[number];

const pullReviewInlineCommentSchema = z
  .strictObject({
    path: pullFilePathSchema,
    line: z.number().int().positive().max(1_000_000),
    side: z.enum(["LEFT", "RIGHT"]).default("RIGHT"),
    startLine: z.number().int().positive().max(1_000_000).optional(),
    startSide: z.enum(["LEFT", "RIGHT"]).optional(),
    /** Preserves exact indentation and fenced `suggestion` blocks while rejecting blank comments. */
    body: z
      .string()
      .max(65_536)
      .refine((value) => value.trim().length > 0, "Comment body is required."),
  })
  .superRefine((value, ctx) => {
    if (value.startLine !== undefined && value.startLine > value.line) {
      ctx.addIssue({
        code: "custom",
        path: ["startLine"],
        message: "startLine must be less than or equal to line.",
      });
    }
  });
export type PullReviewInlineComment = z.output<typeof pullReviewInlineCommentSchema>;

/** Submitting a review on a PR, as the person (app/api/integrations/github/repositories/pulls/review). */
export const pullReviewInput = z.strictObject({
  repo: pullRepoSchema,
  number: pullNumberSchema,
  event: z.enum(pullReviewEvents).default("REQUEST_CHANGES"),
  body: z.string().trim().max(65_536).default(""),
  /** Required on APPROVE (and verified whenever supplied) so a review never lands on an unseen push. */
  expectedHeadSha: pullHeadShaSchema.optional(),
  /** Optional batch of inline diff comments submitted atomically with this review. */
  comments: z.array(pullReviewInlineCommentSchema).max(50).optional(),
}).superRefine((value, ctx) => {
  const hasInlineComments = (value.comments?.length ?? 0) > 0;
  if (value.event !== "APPROVE" && value.body.length === 0 && !hasInlineComments) {
    ctx.addIssue({
      code: "custom",
      path: ["body"],
      message: "Review body or inline comments are required unless approving.",
    });
  }
  if (value.event === "APPROVE" && !value.expectedHeadSha) {
    ctx.addIssue({
      code: "custom",
      path: ["expectedHeadSha"],
      message: "Approvals must pin the viewed head commit SHA.",
    });
  }
});
export type PullReviewInput = z.input<typeof pullReviewInput>;
export type PullReviewResult = { kind: "submitted"; id: number | null } | { kind: "refused"; code: string };

/** Replying to an inline review thread on a PR (app/api/integrations/github/repositories/pulls/threads/reply). */
export const pullThreadReplyInput = z.strictObject({
  repo: pullRepoSchema,
  number: pullNumberSchema,
  threadId: githubNodeIdSchema,
  /** Preserves exact indentation and fenced `suggestion` blocks while rejecting blank replies. */
  body: z
    .string()
    .max(65_536)
    .refine((value) => value.trim().length > 0, "Reply body is required."),
});
export type PullThreadReplyInput = z.input<typeof pullThreadReplyInput>;
export type PullThreadReplyResult =
  | { kind: "replied"; threadId: string; comment: PullThreadComment }
  | { kind: "refused"; code: string };

/** Resolving or unresolving a review thread on a PR (app/api/integrations/github/repositories/pulls/threads/resolve). */
export const pullThreadResolveInput = z.strictObject({
  repo: pullRepoSchema,
  number: pullNumberSchema,
  threadId: githubNodeIdSchema,
  resolved: z.boolean(),
});
export type PullThreadResolveInput = z.input<typeof pullThreadResolveInput>;
export type PullThreadResolveResult =
  | {
      kind: "updated";
      threadId: string;
      isResolved: boolean;
      resolvedBy: string | null;
    }
  | { kind: "refused"; code: string };

/** Posting a top-level discussion comment on a PR (app/api/integrations/github/repositories/pulls/comments). */
export const pullIssueCommentInput = z.strictObject({
  repo: pullRepoSchema,
  number: pullNumberSchema,
  body: z
    .string()
    .max(65_536)
    .refine((value) => value.trim().length > 0, "Comment body is required."),
});
export type PullIssueCommentInput = z.input<typeof pullIssueCommentInput>;
export type PullIssueCommentResult =
  | { kind: "commented"; comment: PullIssueComment }
  | { kind: "refused"; code: string };

/** Lifecycle mutations on a PR (app/api/integrations/github/repositories/pulls/lifecycle). */
export const pullLifecycleInput = z.strictObject({
  repo: pullRepoSchema,
  number: pullNumberSchema,
  action: z.enum(pullLifecycleActions),
  /** Optional head SHA pin for update_branch (verified against PR head before updating). */
  expectedHeadSha: pullHeadShaSchema.optional(),
});
export type PullLifecycleInput = z.input<typeof pullLifecycleInput>;
export type PullLifecycleResult =
  | {
      kind: "updated";
      action: (typeof pullLifecycleActions)[number];
      state: "open" | "draft" | "closed";
      isDraft: boolean;
      message?: string | null;
    }
  | { kind: "refused"; code: string };

/** Syncing a changed file's GitHub Viewed state (app/api/integrations/github/repositories/pulls/files/viewed). */
export const pullFileViewedInput = z.strictObject({
  repo: pullRepoSchema,
  number: pullNumberSchema,
  path: pullFilePathSchema,
  viewed: z.boolean(),
});
export type PullFileViewedInput = z.input<typeof pullFileViewedInput>;
export type PullFileViewedResult =
  | {
      kind: "updated";
      path: string;
      viewed: boolean;
      state: "VIEWED" | "UNVIEWED";
    }
  | { kind: "refused"; code: string };
