import { z } from "zod"

/** Largest gzipped checkpoint patch the server keeps. */
export const RUN_CHECKPOINT_MAX_BYTES = 8 * 1024 * 1024
/** Recovery, review evidence and the optional turn diff share one JSON upload. */
export const RUN_CHECKPOINT_MAX_BODY_BYTES = 20 * 1024 * 1024
export const RUN_CHECKPOINT_TURN_MAX_BYTES = 2 * 1024 * 1024
export const RUN_CHECKPOINT_TURN_MAX_INFLATED = 8 * 1024 * 1024
/** This daemon enforces requireWorktreeContinuation before starting an agent. */
export const RECOVERY_WORKTREE_HEADER = 'x-mikka-recovery-worktree'
/** Longest an automatic cross-machine recovery uses an uploaded snapshot. */
export const RUN_CHECKPOINT_RECOVERY_MAX_AGE_MS = 30 * 60_000

/**
 * A run's work in progress, saved by the daemon (never the agent) after
 * tool calls and on a timer. The server keeps the latest one per run.
 * Only a permitted replacement cloud sandbox may restore it on a new machine.
 */
export const runRecoveryCheckpointSchema = z.object({
  /** The commit the run's worktree started from. */
  baseCommit: z.string().regex(/^[0-9a-f]{40,64}$/),
  /**
   * `git diff --binary` from `baseCommit` to the whole worktree (tracked
   * and untracked files, ignored ones left out, the agent's own commits
   * included), gzipped, base64.
   */
  patch: z.string().max(Math.ceil((RUN_CHECKPOINT_MAX_BYTES * 4) / 3) + 4),
  /** Files the patch touches. */
  files: z.number().int().nonnegative(),
  takenAt: z.iso.datetime({ offset: true }),
  /** The latest tree could not be checkpointed; it supersedes older patches. */
  unavailableReason: z.literal('too_large').optional(),
})

export const runCheckpointSchema = runRecoveryCheckpointSchema.extend({
  /** Full-source review proof is optional and independently validated. It is
   * consumed in memory, never retained in recovery records or claim payloads. */
  review: z.unknown().optional(),
  /** Terminal standalone upload only. Gzipped, base64 display diff against
   * the tree at launch. An empty diff means the turn changed no visible files. */
  turn: z.discriminatedUnion('state', [
    z.strictObject({ state: z.literal('ready'), patch: z.base64().min(1) }),
    z.strictObject({ state: z.literal('tooLarge') }),
  ]).transform(turn => {
    if (turn.state !== 'ready') return turn
    const padding = turn.patch.endsWith('==') ? 2 : turn.patch.endsWith('=') ? 1 : 0
    return turn.patch.length / 4 * 3 - padding > RUN_CHECKPOINT_TURN_MAX_BYTES ? { state: 'tooLarge' as const } : turn
  }).optional(),
})
export type RunCheckpoint = z.infer<typeof runCheckpointSchema>

/** The authenticated upload's persisted server time, never the device clock.
 * Older servers return no receipt; that cannot certify a final archive. */
export const runCheckpointReceiptSchema = z.object({
  runId: z.string().min(1).max(64),
  takenAt: z.iso.datetime({ precision: 3 }),
}).strict()
export type RunCheckpointReceipt = z.infer<typeof runCheckpointReceiptSchema>

export function runCheckpointReceiptFor(runId: string) {
  return runCheckpointReceiptSchema.refine(receipt => receipt.runId === runId, {
    message: 'Checkpoint receipt belongs to another run',
  })
}
