// Checkpoints (work in progress saved outside the machine): after tool calls
// and on a timer, the daemon diffs the whole worktree against the commit it
// started from and hands the patch to the server. When this machine goes
// offline, the server gives the run to another one, which starts at the same
// commit and applies the patch. The agent never takes part: models differ in
// whether they commit or push on their own, so nothing here relies on it.
//
// Git runs pinned to the git dir the main repo lists for the worktree, with
// hooks off, the same way publishing does (./publish).
import { isUtf8 } from "node:buffer"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gunzipSync, gzipSync } from "node:zlib"

import { execa, ExecaError } from "execa"

import { RUN_CHECKPOINT_MAX_BYTES, RUN_CHECKPOINT_RECOVERY_MAX_AGE_MS,
  RUN_CHECKPOINT_TURN_MAX_BYTES, RUN_CHECKPOINT_TURN_MAX_INFLATED, type RunCheckpoint } from "@mikka/protocol"
import { visibleWorkspacePath } from "@mikka/protocol/coding-workspace-common"
import { runReport } from "@mikka/protocol/run"

import { pinnedGit, snapshotTree, type Git } from "./publish"
import { captureCheckpointReview } from '../coding-workspace/checkpoint'

export class CheckpointRecoveryError extends Error {
  constructor(message: string) { super(message); this.name = 'CheckpointRecoveryError' }
}

export function assertCheckpointFresh(checkpoint: RunCheckpoint, now = Date.now()) {
  if (checkpoint.unavailableReason)
    throw new CheckpointRecoveryError('Checkpoint exceeds the recovery size limit. Restore the original worktree before retrying.')
  const time = Date.parse(checkpoint.takenAt)
  if (!Number.isFinite(time) || now - time > RUN_CHECKPOINT_RECOVERY_MAX_AGE_MS)
    throw new CheckpointRecoveryError('Checkpoint is older than the thirty-minute recovery window.')
}

/** The worktree's commit right now; a run records it as its base once. */
export async function headCommit(
  repoPath: string,
  worktree: string
): Promise<string> {
  const git = await pinnedGit(repoPath, worktree)
  return String((await git(["rev-parse", "HEAD"])).stdout).trim()
}

export interface TakenCheckpoint {
  /** The worktree's content as a tree; equal trees mean nothing changed. */
  tree: string
  /** Capture HEAD is distinct from the synthetic worktree tree. */
  head: string | null
  /** Clean trees and unavailable trees both supersede the previous snapshot. */
  checkpoint: RunCheckpoint
  /** Visible files from the same two trees as the standalone display diff. */
  turnFiles?: string[]
}

export function encodeTurnPatch(diff: Uint8Array): RunCheckpoint['turn'] {
  if (diff.length > RUN_CHECKPOINT_TURN_MAX_INFLATED) return { state: 'tooLarge' }
  if (!isUtf8(diff)) return undefined
  const compressed = gzipSync(diff)
  return compressed.length > RUN_CHECKPOINT_TURN_MAX_BYTES
    ? { state: 'tooLarge' } : { state: 'ready', patch: compressed.toString('base64') }
}

/** A display diff is optional. Never put a private path, a partial diff or
 * Git's stderr into a report, and never let this block the recovery upload. */
async function captureTurn(git: Git, base: string, tree: string) {
  const files: string[] = [], exclude: string[] = []
  const visible = (path: string) => visibleWorkspacePath(path) && runReport.shape.filesChanged.element.safeParse(path).success
  const diff = async (flags: string[]) => (await git([
    '--no-replace-objects', '-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv',
    '--no-color', '--find-renames', ...flags, base, tree, '--', ...exclude,
  ], undefined, { buffer: true, maxBuffer: RUN_CHECKPOINT_TURN_MAX_INFLATED })).stdout as Uint8Array
  try {
    const names = await diff(['--name-status', '-z'])
    const parts = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(names).split('\0')
    if (parts.pop() !== '') return
    for (let i = 0; i < parts.length;) {
      const status = parts[i++]!
      if (!/^(?:[ADMT]|R\d+)$/.test(status)) return
      const from = parts[i++], to = status.startsWith('R') ? parts[i++] : from
      if (!from || !to) return
      if (visible(from) && (from === to || visible(to))) files.push(to)
      else {
        exclude.push(`:(exclude,literal)${from}`)
        if (from !== to) exclude.push(`:(exclude,literal)${to}`)
      }
    }
    const patch = files.length ? await diff(['--src-prefix=a/', '--dst-prefix=b/']) : new Uint8Array()
    return { files, turn: encodeTurnPatch(patch) }
  } catch (error) {
    if (error instanceof ExecaError && (error.isMaxBuffer || error.code === 'E2BIG'))
      return { files, turn: { state: 'tooLarge' as const } }
    // E.g. the unreferenced baseline tree was pruned, or a path was not UTF-8.
    return undefined
  }
}

/**
 * The worktree against `baseCommit`. `lastTree` is the tree of the previous
 * checkpoint: when nothing changed since, there is nothing to send.
 */
export async function takeCheckpoint(options: {
  repoPath: string
  worktree: string
  baseCommit: string
  turnBaseTree?: string
  lastTree?: string
  lastHead?: string | null
  repoId?: string
}): Promise<TakenCheckpoint | null> {
  const git = await pinnedGit(options.repoPath, options.worktree)
  const before = String((await git(['rev-parse', '--verify', 'HEAD'])).stdout).trim()
  const tree = await snapshotTree(options.repoPath, options.worktree)
  const after = String((await git(['rev-parse', '--verify', 'HEAD'])).stdout).trim()
  const head = before === after ? after : null
  if (!options.turnBaseTree && tree === options.lastTree && (!options.repoId || (head !== null && head === options.lastHead))) return null
  const names = String(
    (await git(["diff", "--name-only", options.baseCommit, tree])).stdout
  )
    .split("\n")
    .filter(Boolean)
  // Bytes, not text: binary patches must survive unchanged.
  const diff = (
    await git(
      ["diff", "--binary", "--no-color", options.baseCommit, tree],
      undefined,
      { buffer: true }
    )
  ).stdout as unknown as Uint8Array
  const gzipped = gzipSync(diff)
  const unavailable = gzipped.length > RUN_CHECKPOINT_MAX_BYTES
  const display = options.turnBaseTree ? await captureTurn(git, options.turnBaseTree, tree) : undefined
  return {
    tree,
    head,
    ...(display ? { turnFiles: display.files } : {}),
    checkpoint: {
      baseCommit: options.baseCommit,
      patch: (unavailable ? gzipSync(Buffer.alloc(0)) : gzipped).toString("base64"),
      files: names.length,
      takenAt: new Date().toISOString(),
      ...(unavailable ? { unavailableReason: 'too_large' as const } : {}),
      ...(display?.turn ? { turn: display.turn } : {}),
      ...(options.repoId ? { review: await captureCheckpointReview({ repoPath: options.repoPath, worktree: options.worktree,
        repoId: options.repoId, baseSha: options.baseCommit, headSha: head, treeSha: tree }) } : {}),
    },
  }
}

/**
 * Applies a checkpoint to a fresh worktree as uncommitted changes. False
 * when it does not apply. The caller must block recovery instead of starting
 * the agent without the work it was asked to continue.
 */
export async function applyCheckpoint(options: {
  repoPath: string
  worktree: string
  checkpoint: RunCheckpoint
}): Promise<boolean> {
  const git = await pinnedGit(options.repoPath, options.worktree)
  const dir = mkdtempSync(join(tmpdir(), "mikka-checkpoint-"))
  const file = join(dir, "checkpoint.patch")
  try {
    const patch = gunzipSync(Buffer.from(options.checkpoint.patch, "base64"))
    if (!patch.length && options.checkpoint.files === 0) return true
    writeFileSync(file, patch)
    for (const args of [
      ["apply", "--binary", "--whitespace=nowarn", file],
      ["apply", "--binary", "--3way", "--whitespace=nowarn", file],
    ]) {
      try {
        await git(args)
        return true
      } catch {
        // Try the next way; the last failure means it does not apply.
      }
    }
    return false
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Whether `commit` is in the main repo, so a worktree can start there. */
export async function hasCommit(
  repoPath: string,
  commit: string
): Promise<boolean> {
  return execa(
    "git",
    ["-c", "core.hooksPath=/dev/null", "cat-file", "-e", `${commit}^{commit}`],
    { cwd: repoPath, stdin: "ignore" }
  ).then(
    () => true,
    () => false
  )
}
