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
import {
  boundedText,
  safeAvatarUrl,
  safeGitHubUrl,
  type GitHubCommitActor,
  type PullDetailRepository,
  type PullDetailRow,
} from "./pull-detail-schema";

function hasMoreNodes(
  pageInfo: { hasPreviousPage?: boolean; hasNextPage?: boolean } | undefined,
  totalCount: number | undefined,
  loadedCount: number,
): boolean {
  return Boolean(
    pageInfo?.hasPreviousPage ||
      pageInfo?.hasNextPage ||
      (totalCount !== undefined && totalCount > loadedCount),
  );
}

function mapMergeMethod(
  method: "MERGE" | "SQUASH" | "REBASE" | null | undefined,
): PullMergeMethod | null {
  if (method === "MERGE") return "merge";
  if (method === "SQUASH") return "squash";
  if (method === "REBASE") return "rebase";
  return null;
}

function normalizeCommitAuthors(
  authorsNodes: readonly (GitHubCommitActor | null)[] | null | undefined,
  primaryAuthor: GitHubCommitActor | null | undefined,
): PullCommitAuthor[] {
  const collect = (
    nodes: readonly (GitHubCommitActor | null)[],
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

function mapReviews(row: PullDetailRow) {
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
      ? hasMoreNodes(row.reviews.pageInfo, reviewsCount, reviews.length)
      : undefined;
  return { reviews, reviewsCount, moreReviews };
}

function mapCommits(commitList: PullDetailRow["commitList"]) {
  if (!commitList) return undefined;
  const commits: PullCommit[] = commitList.nodes.map(({ commit: item }) => {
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
  });
  return {
    commits,
    commitCount: commitList.totalCount ?? commits.length,
    moreCommits: hasMoreNodes(
      commitList.pageInfo,
      commitList.totalCount,
      commitList.nodes.length,
    ),
  };
}

function mapIssueComments(issueComments: PullDetailRow["issueComments"]) {
  if (!issueComments) return undefined;
  const mapped: PullIssueComment[] = issueComments.nodes.map((comment) => {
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
  });
  return {
    issueComments: mapped,
    issueCommentsCount: issueComments.totalCount ?? mapped.length,
    moreIssueComments: hasMoreNodes(
      issueComments.pageInfo,
      issueComments.totalCount,
      issueComments.nodes.length,
    ),
  };
}

function mapReviewThreads(reviewThreads: PullDetailRow["reviewThreads"]) {
  if (!reviewThreads) return undefined;
  const mapped: PullReviewThread[] = reviewThreads.nodes.map((thread, index) => {
    const threadComments: PullThreadComment[] = thread.comments.nodes.map(
      (comment) => {
        const bodyText = boundedText(comment.bodyText ?? comment.body ?? "", 65536);
        const body = boundedText(comment.body ?? comment.bodyText ?? "", 65536);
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
    const totalComments = thread.comments.totalCount ?? threadComments.length;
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
  });
  // Backwards-compatible root comment list per thread, enriched with thread ID and true reply counts.
  const comments: PullReviewComment[] = mapped.flatMap(
    (thread): PullReviewComment[] => {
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
    },
  );
  return {
    reviewThreads: mapped,
    reviewThreadsCount: reviewThreads.totalCount ?? mapped.length,
    moreReviewThreads: hasMoreNodes(
      reviewThreads.pageInfo,
      reviewThreads.totalCount,
      reviewThreads.nodes.length,
    ),
    comments,
  };
}

function mapReviewRequests(reviewRequests: PullDetailRow["reviewRequests"]) {
  if (!reviewRequests) return undefined;
  const mapped: PullReviewRequest[] = reviewRequests.nodes.flatMap(
    (node): PullReviewRequest[] => {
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
    },
  );
  return {
    reviewRequests: mapped,
    reviewRequestsCount: reviewRequests.totalCount ?? mapped.length,
    moreReviewRequests: hasMoreNodes(
      reviewRequests.pageInfo,
      reviewRequests.totalCount,
      reviewRequests.nodes.length,
    ),
  };
}

function mapMergePolicy(repository: PullDetailRepository, row: PullDetailRow) {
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
  const hasMergePolicy =
    repository.mergeCommitAllowed !== undefined ||
    repository.squashMergeAllowed !== undefined ||
    repository.rebaseMergeAllowed !== undefined ||
    repository.autoMergeAllowed !== undefined ||
    repository.deleteBranchOnMerge !== undefined;
  const mergeSettings: PullRepositoryMergeSettings | undefined = hasMergePolicy
    ? {
        mergeCommitAllowed: Boolean(repository.mergeCommitAllowed),
        squashMergeAllowed: Boolean(repository.squashMergeAllowed),
        rebaseMergeAllowed: Boolean(repository.rebaseMergeAllowed),
        autoMergeAllowed: Boolean(repository.autoMergeAllowed),
        deleteBranchOnMerge: Boolean(repository.deleteBranchOnMerge),
        allowedMethods: [
          ...(repository.mergeCommitAllowed ? (["merge"] as const) : []),
          ...(repository.squashMergeAllowed ? (["squash"] as const) : []),
          ...(repository.rebaseMergeAllowed ? (["rebase"] as const) : []),
        ],
        mergeQueueEnabled: Boolean(row.isMergeQueueEnabled || row.mergeQueue),
        mergeQueueUrl: mergeQueue?.url ?? null,
      }
    : undefined;
  return { mergeQueue, mergeQueueEntry, autoMergeRequest, mergeSettings };
}

export function mapPullDetail(
  repository: PullDetailRepository,
  row: PullDetailRow,
  checkRuns: PullCheck[],
  currentRollup: { state: PullDetail["checks"]; hasNextPage: boolean } | undefined,
): PullDetail {
  const { reviews, reviewsCount, moreReviews } = mapReviews(row);
  const commitData = mapCommits(row.commitList);
  const issueCommentData = mapIssueComments(row.issueComments);
  const threadData = mapReviewThreads(row.reviewThreads);
  const reviewRequestData = mapReviewRequests(row.reviewRequests);
  const { mergeQueue, mergeQueueEntry, autoMergeRequest, mergeSettings } =
    mapMergePolicy(repository, row);
  const labelDetails: PullLabel[] = row.labels.nodes.map((label) => ({
    name: label.name,
    color: label.color ?? null,
    description: label.description ?? null,
  }));
  const viewedFiles: PullViewedFile[] | undefined = row.files
    ? row.files.nodes.map((file) => ({
        path: file.path,
        state: file.viewerViewedState,
      }))
    : undefined;
  const moreViewedFiles = row.files
    ? hasMoreNodes(row.files.pageInfo, row.files.totalCount, row.files.nodes.length)
    : undefined;

  return {
    ...(row.id ? { nodeId: row.id } : {}),
    url: `https://github.com/${repository.nameWithOwner}/pull/${row.number}`,
    repo: repository.nameWithOwner,
    number: row.number,
    title: row.title,
    state: row.state === "MERGED" ? "merged" : row.state === "CLOSED" ? "closed" : row.isDraft ? "draft" : "open",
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
    checks: currentRollup?.state ?? null,
    mergeState: row.mergeStateStatus,
    reviewDecision: row.reviewDecision,
    additions: row.additions,
    deletions: row.deletions,
    labels: row.labels.nodes.map((label) => label.name),
    labelDetails,
    changedFiles: row.changedFiles,
    mergeable: row.mergeable,
    ...(row.viewerCanUpdateBranch !== undefined ? { viewerCanUpdateBranch: row.viewerCanUpdateBranch } : {}),
    ...(row.isInMergeQueue !== undefined ? { isInMergeQueue: row.isInMergeQueue } : {}),
    ...(row.isMergeQueueEnabled !== undefined ? { isMergeQueueEnabled: row.isMergeQueueEnabled } : {}),
    ...(mergeQueue !== undefined ? { mergeQueue } : {}),
    ...(mergeQueueEntry !== undefined ? { mergeQueueEntry } : {}),
    ...(autoMergeRequest !== undefined ? { autoMergeRequest } : {}),
    ...(mergeSettings ? { mergeSettings } : {}),
    ...reviewRequestData,
    checkRuns,
    moreChecks: currentRollup?.hasNextPage ?? false,
    reviews,
    ...(reviewsCount !== undefined ? { reviewsCount } : {}),
    ...(moreReviews !== undefined ? { moreReviews } : {}),
    ...commitData,
    ...issueCommentData,
    ...threadData,
    ...(viewedFiles ? { viewedFiles, moreViewedFiles } : {}),
  };
}
