import type { PullSummary } from "./pull-directory-detail-types";
import type { ConversationDirectoryPage } from "./conversation-directory-input";

export type {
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
} from "./pull-directory-detail-types";

export {
  pullDetailQuery,
  pullFileQuery,
  pullFilesQuery,
  pullFileViewedInput,
  pullIssueCommentInput,
  pullLifecycleInput,
  pullMergeInput,
  pullPageInput,
  pullReviewInput,
  pullThreadReplyInput,
  pullThreadResolveInput,
  type PullFileViewedInput,
  type PullFileViewedResult,
  type PullIssueCommentInput,
  type PullIssueCommentResult,
  type PullLifecycleInput,
  type PullLifecycleResult,
  type PullMergeInput,
  type PullMergeResult,
  type PullReviewEvent,
  type PullReviewInlineComment,
  type PullReviewInput,
  type PullReviewResult,
  type PullThreadReplyInput,
  type PullThreadReplyResult,
  type PullThreadResolveInput,
  type PullThreadResolveResult,
} from "./pull-directory-mutations";

type PullDirectoryRow = PullSummary & {
  threads: ConversationDirectoryPage["items"];
};
export type PullDirectoryPage = {
  items: PullDirectoryRow[];
  cursor: string | null;
  total: number;
};
