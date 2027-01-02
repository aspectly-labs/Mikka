import type { IssuePullRequest } from "./issue-metadata";

/** One pull request as its own page reads it (app/api/integrations/github/repositories/pulls/detail). */
export type PullCheck = {
  name: string;
  /** Collapsed to the page's words: passed, failed, pending, skipped. */
  state: "success" | "failure" | "pending" | "skipped";
  url: string | null;
  kind?: "check_run" | "status_context";
  /** CheckRun database ID (64-bit decimal string) when provided by GitHub. */
  id?: string | null;
  status?: string | null;
  conclusion?: string | null;
  title?: string | null;
  summary?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  appName?: string | null;
  appSlug?: string | null;
  description?: string | null;
};

export type PullReview = {
  id?: string;
  databaseId?: string | null;
  author: string | null;
  authorAvatar?: string | null;
  authorType?: string | null;
  state:
    "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "PENDING";
  submittedAt: string | null;
  body?: string | null;
  bodyMarkdown?: string | null;
  url?: string | null;
};

export type PullCommitAuthor = {
  login: string | null;
  name: string | null;
  avatarUrl: string | null;
};

export type PullCommit = {
  oid: string;
  shortOid: string;
  message: string;
  author: string | null;
  authors?: readonly PullCommitAuthor[];
  committedAt: string | null;
  url: string | null;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
};

export type PullLabel = {
  name: string;
  color: string | null;
  description: string | null;
};

export type PullReviewRequest = {
  kind: "user" | "team" | "bot" | "mannequin" | "other";
  login: string | null;
  name: string | null;
  slug: string | null;
  avatarUrl: string | null;
};

export type PullIssueComment = {
  id: string;
  databaseId: string | null;
  author: string | null;
  authorAvatar: string | null;
  authorType: string | null;
  authorAssociation: string | null;
  body: string;
  bodyText: string;
  createdAt: string | null;
  updatedAt: string | null;
  url: string | null;
  isMinimized: boolean;
};

export type PullThreadComment = {
  id: string;
  databaseId: string | null;
  author: string | null;
  authorAvatar: string | null;
  authorType: string | null;
  body: string;
  bodyText: string;
  diffHunk?: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  url: string | null;
  outdated: boolean;
};

export type PullReviewThread = {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  isCollapsed: boolean;
  resolvedBy: string | null;
  path: string | null;
  line: number | null;
  originalLine: number | null;
  startLine: number | null;
  originalStartLine: number | null;
  side: "LEFT" | "RIGHT" | null;
  startSide: "LEFT" | "RIGHT" | null;
  diffHunk?: string | null;
  comments: PullThreadComment[];
  totalComments: number;
  hasMoreComments: boolean;
};

export type PullReviewComment = {
  id: string;
  threadId?: string;
  databaseId?: string | null;
  author: string | null;
  body: string;
  path: string | null;
  line: number | null;
  side?: "LEFT" | "RIGHT" | null;
  startLine?: number | null;
  resolved: boolean;
  isOutdated?: boolean;
  createdAt: string | null;
  state: string | null;
  url?: string | null;
  replyCount?: number;
  totalComments?: number;
  hasMoreComments?: boolean;
};

export type PullMergeMethod = "merge" | "squash" | "rebase";

export type PullRepositoryMergeSettings = {
  mergeCommitAllowed: boolean;
  squashMergeAllowed: boolean;
  rebaseMergeAllowed: boolean;
  autoMergeAllowed: boolean;
  deleteBranchOnMerge: boolean;
  allowedMethods: PullMergeMethod[];
  mergeQueueEnabled: boolean;
  mergeQueueUrl: string | null;
};

export type PullAutoMergeRequest = {
  enabledAt: string | null;
  enabledBy: string | null;
  mergeMethod: PullMergeMethod | null;
};

export type PullMergeQueue = {
  id: string;
  url: string | null;
};

export type PullMergeQueueEntry = {
  id: string | null;
  position: number | null;
  state: string | null;
  estimatedTimeToMerge: number | string | null;
};

export type PullViewedFile = {
  path: string;
  state: "VIEWED" | "UNVIEWED" | "DISMISSED";
};

export type PullSummary = IssuePullRequest & {
  repo: string;
  number: number;
  author: string | null;
  authorAvatar: string | null;
  updatedAt: string;
  createdAt: string | null;
  body: string | null;
  head: string | null;
  base: string | null;
  headSha: string | null;
  checks: "SUCCESS" | "PENDING" | "FAILURE" | "ERROR" | "EXPECTED" | null;
  mergeState: string | null;
  reviewDecision: string | null;
  labels: string[];
};

export type PullDetail = PullSummary & {
  /** PR GraphQL global node ID (for GraphQL mutations). */
  nodeId?: string;
  baseSha?: string | null;
  isDraft?: boolean;
  bodyMarkdown?: string;
  changedFiles: number;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  viewerCanUpdateBranch?: boolean;
  isInMergeQueue?: boolean;
  isMergeQueueEnabled?: boolean;
  mergeQueue?: PullMergeQueue | null;
  mergeQueueEntry?: PullMergeQueueEntry | null;
  autoMergeRequest?: PullAutoMergeRequest | null;
  mergeSettings?: PullRepositoryMergeSettings;
  labelDetails?: PullLabel[];
  reviewRequests?: PullReviewRequest[];
  reviewRequestsCount?: number;
  moreReviewRequests?: boolean;
  checkRuns: PullCheck[];
  /** GitHub stopped listing at the read's cap. */
  moreChecks: boolean;
  reviews: PullReview[];
  reviewsCount?: number;
  moreReviews?: boolean;
  commits?: PullCommit[];
  commitCount?: number;
  moreCommits?: boolean;
  /** Top-level PR conversation comments (IssueComments: human discussion, bot reports, queue commands). */
  issueComments?: PullIssueComment[];
  issueCommentsCount?: number;
  moreIssueComments?: boolean;
  /** Full inline review threads with reply chains and per-thread truncation metadata. */
  reviewThreads?: PullReviewThread[];
  reviewThreadsCount?: number;
  moreReviewThreads?: boolean;
  /** Backwards-compatible root comment projection per review thread. */
  comments?: PullReviewComment[];
  /** Viewer's per-file Viewed status on GitHub (first 100 changed files). */
  viewedFiles?: PullViewedFile[];
  moreViewedFiles?: boolean;
};
