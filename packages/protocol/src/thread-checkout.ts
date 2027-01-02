import { z } from "zod"

const id = z.string().min(1).max(128)

/** Daemon supports thread-scoped worktrees and first-send checkout commands. */
export const THREAD_WORKTREES_HEADER = "x-mikka-thread-worktrees"

/** A repository selected for thread-scoped local checkout. */
export const threadCheckoutRepositorySchema = z.strictObject({
  key: z.string().min(1).max(1000),
  baseBranch: z.string().min(1).max(250).nullable(),
})
export type ThreadCheckoutRepository = z.infer<typeof threadCheckoutRepositorySchema>

/** First-send local worktree preparation command delivered via `GET /commands`. */
export const threadCheckoutCommandSchema = z.strictObject({
  attemptId: z.uuid(),
  threadId: id,
  repositories: z.array(threadCheckoutRepositorySchema).min(1).max(100),
})
export type ThreadCheckoutCommand = z.infer<typeof threadCheckoutCommandSchema>

/** Daemon settlement receipt for a first-send local worktree checkout attempt. */
export const threadCheckoutReceiptSchema = z.strictObject({
  attemptId: z.uuid(),
  state: z.enum(["ready", "failed"]),
})
export type ThreadCheckoutReceipt = z.infer<typeof threadCheckoutReceiptSchema>
