import { z } from "zod";
import { withBasePath } from "./base-path";
import type { IssuePullRequest } from "./issue-metadata";
import { githubPullRequestKey } from "./issue-metadata";
import type { ConversationDirectoryPage } from "./conversation-directory-input";

export const pullViews = ["open", "ready", "merged", "all"] as const;
export const pullGroups = ["state", "repo", "author", "none"] as const;
/** One vocabulary for the row's verdict, the group a row lands in and the state
 *  filter: `attention` is the coarse one — failing checks, a review that asked
 *  for changes, or a base it cannot merge into. */
export const pullStates = [
  "ready",
  "attention",
  "pending",
  "open",
  "draft",
  "merged",
  "closed",
] as const;
export type PullView = (typeof pullViews)[number];
export type PullGroup = (typeof pullGroups)[number];
export type PullState = (typeof pullStates)[number];
export type PullDirectoryRow = IssuePullRequest & {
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
  threads: ConversationDirectoryPage["items"];
};
export type PullDirectoryPage = {
  items: PullDirectoryRow[];
  cursor: string | null;
  total: number;
};
export const pullPageInput = z.strictObject({
  repo: z
    .string()
    .regex(/^[\w.-]+\/[\w.-]+$/)
    .refine(
      (value) =>
        value.split("/").every((part) => part !== "." && part !== ".."),
      "invalid repository",
    )
    .max(200),
  cursor: z.string().min(1).max(1024).nullable().default(null),
  view: z.enum(pullViews).default("open"),
  /** Only pull requests opened at or after this instant. */
  since: z.iso.datetime({ offset: true }).nullable().default(null),
});

/** The query for one pull request's changed files (app/api/integrations/github/repositories/pulls/files). */
export const pullFilesQuery = z.strictObject({
  repo: pullPageInput.shape.repo,
  number: z
    .string()
    .regex(/^[1-9]\d{0,9}$/)
    .refine((value) => Number.isSafeInteger(Number(value)), "invalid number"),
});

const PULL_FILE_SHA = /^[0-9a-f]{40}$/;
const PULL_FILE_PATH_PATTERN = /^[^/\\][^\\]{0,1023}$/;
const pullRepoFilePath = z
  .string()
  .regex(PULL_FILE_PATH_PATTERN)
  .refine(
    (value) =>
      !value.includes("\u0000") &&
      value.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
    "invalid path",
  );

/** The query for one pull request file's base and head contents (app/api/integrations/github/repositories/pulls/file). */
export const pullFileQuery = z.strictObject({
  repo: pullPageInput.shape.repo,
  baseSha: z.string().regex(PULL_FILE_SHA),
  headSha: z.string().regex(PULL_FILE_SHA),
  path: pullRepoFilePath,
  oldPath: pullRepoFilePath.optional(),
});

/**
 * A row's pull request as the review page opens it: `repo` holds `owner/name` on
 * the row, and the page needs the two halves apart. Null when the row does not
 * name a repository, so nothing offers a review it cannot read.
 */
export function pullReviewRef(
  pull: Pick<PullDirectoryRow, "repo" | "number">,
): { owner: string; repo: string; number: number } | null {
  const [owner, name, ...rest] = pull.repo.split("/");
  if (!owner || !name || rest.length) return null;
  return { owner, repo: name, number: pull.number };
}

/**
 * The PR's own page in the app, for "Open in new tab": the PR directory with
 * `pull=owner/name/number`, which opens that pull request's review page and
 * summary whether or not a task of ours links to it. Null when the row does
 * not name a repository.
 */
export function pullPageHref(
  pull: Pick<PullDirectoryRow, "repo" | "number">,
  workspaceId: string | null,
): string | null {
  const ref = pullReviewRef(pull);
  if (!ref) return null;
  const query = new URLSearchParams({ section: "pulls" });
  if (workspaceId) query.set("workspace", workspaceId);
  query.set("pull", `${ref.owner}/${ref.repo}/${ref.number}`);
  return withBasePath(`/?${query.toString()}`);
}
/** The `pull=` address back to its reference; null for anything else. */
export function pullFromAddress(value: string | null) {
  const match = value && /^([\w.-]+)\/([\w.-]+)\/([1-9]\d{0,9})$/.exec(value);
  if (!match) return null;
  const pull = { repo: `${match[1]}/${match[2]}`, number: Number(match[3]) };
  return pullReviewRef(pull) &&
    pullPageInput.shape.repo.safeParse(pull.repo).success
    ? pull
    : null;
}

/** The row a PR's own address stands for until its detail read answers; the threads come from the linked list. */
export function pullAddressRow(
  pull: { repo: string; number: number },
  threadsByKey: Map<string, PullDirectoryRow["threads"]>,
): PullDirectoryRow {
  const url = `https://github.com/${pull.repo}/pull/${pull.number}`;
  return {
    url,
    title: "",
    state: "open",
    repo: pull.repo,
    number: pull.number,
    author: null,
    authorAvatar: null,
    updatedAt: "", // unknown until pulls/detail answers; the preview shows no age
    createdAt: null,
    body: null,
    head: null,
    base: null,
    headSha: null,
    checks: null,
    mergeState: null,
    reviewDecision: null,
    labels: [],
    threads: threadsByKey.get(githubPullRequestKey(url)) ?? [],
  };
}

/**
 * What a row is waiting on, in the words the page groups by. A pull request
 * needs a person when something is red — failing checks, a review that asked
 * for changes, a base GitHub will not merge into — before it is merely open;
 * `ready` is GitHub's own verdict (a clean merge state, nobody asking for
 * changes), never a green check alone.
 */
export function pullDirectoryState(pull: Pick<PullDirectoryRow, "state" | "checks" | "reviewDecision" | "mergeState">): PullState {
  if (
    pull.state === "merged" ||
    pull.state === "closed" ||
    pull.state === "draft"
  )
    return pull.state;
  if (pull.checks === "FAILURE" || pull.checks === "ERROR") return "attention";
  if (pull.reviewDecision === "CHANGES_REQUESTED") return "attention";
  if (pull.mergeState === "DIRTY" || pull.mergeState === "BLOCKED")
    return "attention";
  if (pull.checks === "PENDING" || pull.checks === "EXPECTED") return "pending";
  if (pull.mergeState === "CLEAN" && pull.reviewDecision !== "REVIEW_REQUIRED")
    return "ready";
  return "open";
}

export function linkedPullDirectory(
  rows: ConversationDirectoryPage["items"],
): PullDirectoryRow[] {
  const pulls = new Map<string, PullDirectoryRow>();
  for (const row of rows)
    for (const pull of row.pulls) {
      const key = githubPullRequestKey(pull.url);
      const found = pulls.get(key);
      if (found) {
        if (
          !found.threads.some(
            (thread) => thread.kind === row.kind && thread.id === row.id,
          )
        )
          found.threads.push(row);
        continue;
      }
      const match =
        /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/i.exec(
          pull.url,
        );
      if (!match) continue;
      pulls.set(key, {
        ...pull,
        repo: match[1],
        number: Number(match[2]),
        // The task's record knows who opened it, when and from which branch once
        // it has been published or refreshed since S3; older records leave them unknown.
        author: pull.author ?? null,
        authorAvatar: null,
        updatedAt: row.at,
        createdAt: pull.createdAt ?? null,
        body: null,
        head: pull.head ?? null,
        base: null,
        headSha: pull.headSha?.toLowerCase() ?? null,
        checks: null,
        mergeState: null,
        reviewDecision: null,
        labels: [],
        threads: [row],
      });
    }
  return [...pulls.values()];
}

/** "Created" in the filter row: PRs opened within the last day, week or month. */
export const pullSinceRanges = ["day", "week", "month"] as const;
export type PullSince = (typeof pullSinceRanges)[number];
const SINCE_DAYS: Record<PullSince, number> = { day: 1, week: 7, month: 30 };
/** The instant a "Created" range starts, as the PR endpoints take it. */
export function pullSinceInstant(range: PullSince | "", now = Date.now()) {
  return range
    ? new Date(now - SINCE_DAYS[range] * 86_400_000).toISOString()
    : null;
}
export type PullFilters = {
  view: PullView;
  search: string;
  state: PullState | "";
  author: string;
  linked: boolean;
  label: string;
  since: PullSince | "";
  /** A workspace project: only PRs of its tasks' threads. */
  project: string;
};
export const initialPullFilters: PullFilters = {
  view: "open",
  search: "",
  state: "",
  author: "",
  linked: false,
  label: "",
  since: "",
  project: "",
};
/** A saved combination of view, filters and grouping (saved_views scope `pulls`, lib/saved-views.ts). */
export type SavedPullView = {
  id: string;
  name: string;
  filters: PullFilters;
  repo: string;
  grouping: PullGroup;
};
/** What a `pulls` saved view stores; read back leniently, so a field added later falls back to its default. */
export const savedPullViewFilters = z.object({
  filters: z.object({
    view: z.enum(pullViews).catch("open"),
    search: z.string().max(200).catch(""),
    state: z.enum([...pullStates, ""]).catch(""),
    author: z.string().max(100).catch(""),
    linked: z.boolean().catch(false),
    label: z.string().max(200).catch(""),
    since: z.enum([...pullSinceRanges, ""]).catch(""),
    project: z.union([z.uuid(), z.literal("")]).catch(""),
  }),
  repo: z.union([pullPageInput.shape.repo, z.literal("")]).catch(""),
  grouping: z.enum(pullGroups).catch("state"),
});
/** A stored `pulls` view as the page applies it; null when its filters are not a pulls view at all. */
export function readSavedPullView(view: {
  id: string;
  name: string;
  filters: unknown;
}): SavedPullView | null {
  const parsed = savedPullViewFilters.safeParse(view.filters);
  return parsed.success
    ? { id: view.id, name: view.name, ...parsed.data }
    : null;
}
/** The states a reading view admits, so the tab and the state chip beside it are
 *  one condition rather than two that can disagree. All is no condition at all. */
export function pullViewStates(view: PullView): PullState[] {
  if (view === "all") return [];
  if (view !== "open") return [view];
  return ["attention", "pending", "ready", "open", "draft"];
}

export function filterDirectoryPulls(
  rows: PullDirectoryRow[],
  filter: PullFilters,
  now = Date.now(),
) {
  const search = filter.search.trim().toLocaleLowerCase();
  // One state condition at a time: a chosen state replaces the view's own, which
  // is what the chip row shows — the view's chip steps aside while it is on.
  const admitted = filter.state ? [] : pullViewStates(filter.view);
  return rows.filter((pull) => {
    const state = pullDirectoryState(pull);
    return (
      (!admitted.length || admitted.includes(state)) &&
      (!filter.state || state === filter.state) &&
      (!filter.author || pull.author === filter.author) &&
      (!filter.linked || pull.threads.length > 0) &&
      (!filter.label || pull.labels.includes(filter.label)) &&
      (!filter.since ||
        (pull.createdAt !== null &&
          Date.parse(pull.createdAt) >=
            Date.parse(pullSinceInstant(filter.since, now)!))) &&
      (!search ||
        [
          pull.title,
          pull.repo,
          `#${pull.number}`,
          pull.author,
          ...pull.threads.map((row) => row.title),
        ].some((value) => value?.toLocaleLowerCase().includes(search)))
    );
  });
}

/** Groups read in the order Capy shows them: what can ship now, then what is
 *  stuck, then what is simply in flight, then history. */
export const pullGroupOrder: readonly PullState[] = [
  "ready",
  "attention",
  "pending",
  "open",
  "draft",
  "merged",
  "closed",
];

export function groupDirectoryPulls(
  rows: PullDirectoryRow[],
  grouping: PullGroup,
  pinned: string[],
) {
  const pins = new Set(pinned);
  const groups = new Map<string, PullDirectoryRow[]>();
  const sorted = [...rows].sort(
    (a, b) =>
      Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || b.number - a.number,
  );
  for (const row of sorted) {
    const key = pins.has(githubPullRequestKey(row.url))
      ? "pinned"
      : grouping === "state"
        ? pullDirectoryState(row)
        : grouping === "repo"
          ? row.repo
          : grouping === "author"
            ? (row.author ?? "unknownAuthor")
            : "results";
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const order: string[] =
    grouping === "state"
      ? ["pinned", ...pullGroupOrder]
      : ["pinned", ...[...groups.keys()].filter((key) => key !== "pinned")];
  return order.flatMap((key) =>
    groups.has(key) ? [{ key, rows: groups.get(key)! }] : [],
  );
}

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
export type PullViewedFileState = "VIEWED" | "UNVIEWED" | "DISMISSED";
export type PullViewedFile = {
  path: string;
  state: PullViewedFileState;
};
export type PullDetail = Omit<PullDirectoryRow, "threads"> & {
  /** PR GraphQL global node ID (for GraphQL mutations). */
  nodeId?: string;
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

/** The query for one pull request's page and its merge: the same admitted repository as the directory. */
export const pullDetailQuery = pullFilesQuery;

/** Safe repository-relative file path (no leading slash, no backslash, no NUL, no traversal segments). */
export const pullFilePathSchema = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[^/\\][^\\]{0,1023}$/)
  .refine(
    (value) =>
      !value.includes("\u0000") &&
      value
        .split("/")
        .every((part) => part !== "" && part !== "." && part !== ".."),
    "invalid file path",
  );

/** GitHub GraphQL global node ID (e.g. PRRT_..., PR_..., IC_...). */
export const githubNodeIdSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_=-]{1,200}$/);

/** Merging one PR by itself, bound to the head the person looked at (app/api/integrations/github/repositories/pulls/merge). */
export const pullMergeInput = z.strictObject({
  repo: pullPageInput.shape.repo,
  number: z.number().int().positive().max(9_999_999_999),
  expectedHeadSha: z.string().regex(/^[a-f0-9]{40}$/),
  method: z.enum(["merge", "squash", "rebase"]).optional(),
  /** The person saw failing checks and merges anyway (the review page's 仍然合并). */
  confirmFailedChecks: z.boolean().default(false),
});
export type PullMergeInput = z.input<typeof pullMergeInput>;
const intentTarget = pullMergeInput.pick({ repo: true, number: true }).extend({
  confirmFailedChecks: z.boolean().optional(),
});
export const threadPullMergeInput = z.discriminatedUnion("enabled", [
  intentTarget.extend({ enabled: z.literal(true), headSha: pullMergeInput.shape.expectedHeadSha }),
  intentTarget.extend({ enabled: z.literal(false), headSha: z.string().min(40).max(64).nullish() }),
]);
export type ThreadPullMergeInput = z.input<typeof threadPullMergeInput>;
export type PullMergeResult =
  | { kind: "merged"; mergeCommitSha: string | null }
  | { kind: "needs_confirm"; failing: number }
  | { kind: "refused"; code: string };

export const pullReviewEvents = ["APPROVE", "REQUEST_CHANGES", "COMMENT"] as const;
export type PullReviewEvent = (typeof pullReviewEvents)[number];

/** One inline diff comment inside a submitted multi-comment review (supports GitHub `suggestion` fenced blocks). */
export const pullReviewInlineCommentInput = z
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
export type PullReviewInlineComment = z.output<typeof pullReviewInlineCommentInput>;
export type PullReviewInlineCommentInput = z.input<typeof pullReviewInlineCommentInput>;

/** Submitting a review on a PR, as the person (app/api/integrations/github/repositories/pulls/review). */
export const pullReviewInput = z.strictObject({
  repo: pullPageInput.shape.repo,
  number: z.number().int().positive().max(9_999_999_999),
  event: z.enum(pullReviewEvents).default("REQUEST_CHANGES"),
  body: z.string().trim().max(65_536).default(""),
  /** Required on APPROVE (and verified whenever supplied) so a review never lands on an unseen push. */
  expectedHeadSha: z.string().regex(/^[a-f0-9]{40}$/).optional(),
  /** Optional batch of inline diff comments submitted atomically with this review. */
  comments: z.array(pullReviewInlineCommentInput).max(50).optional(),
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
  repo: pullPageInput.shape.repo,
  number: z.number().int().positive().max(9_999_999_999),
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
  repo: pullPageInput.shape.repo,
  number: z.number().int().positive().max(9_999_999_999),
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
  repo: pullPageInput.shape.repo,
  number: z.number().int().positive().max(9_999_999_999),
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
export const pullLifecycleActions = [
  "mark_ready",
  "convert_to_draft",
  "close",
  "reopen",
  "update_branch",
] as const;
export type PullLifecycleAction = (typeof pullLifecycleActions)[number];
export const pullLifecycleInput = z.strictObject({
  repo: pullPageInput.shape.repo,
  number: z.number().int().positive().max(9_999_999_999),
  action: z.enum(pullLifecycleActions),
  /** Optional head SHA pin for update_branch (verified against PR head before updating). */
  expectedHeadSha: z.string().regex(/^[a-f0-9]{40}$/).optional(),
});
export type PullLifecycleInput = z.input<typeof pullLifecycleInput>;
export type PullLifecycleResult =
  | {
      kind: "updated";
      action: PullLifecycleAction;
      state: "open" | "draft" | "closed";
      isDraft: boolean;
      message?: string | null;
    }
  | { kind: "refused"; code: string };

/** Syncing a changed file's GitHub Viewed state (app/api/integrations/github/repositories/pulls/files/viewed). */
export const pullFileViewedInput = z.strictObject({
  repo: pullPageInput.shape.repo,
  number: z.number().int().positive().max(9_999_999_999),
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
