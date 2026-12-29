import type { RunAssignment } from "@mikka/protocol"
import { runPolicy } from "../permissions"
// Daemon-owned receipt for the existing read-only check. Agent reports cannot set it.
import { execa } from "execa"
import { worktreeGitDir } from "../agents/publish"

export async function fixedCheckSnapshot(
  repoPath: string,
  worktree: string,
  sha: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  if (!/^[a-f0-9]{40}$/.test(sha))
    throw new Error("Check requires an exact candidate SHA")
  const gitDir = await worktreeGitDir(repoPath, worktree, signal)
  const git = async (...args: string[]) =>
    (
      await execa(
        "git",
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "core.fsmonitor=false",
          ...args,
        ],
        {
          cwd: worktree,
          env: { GIT_DIR: gitDir, GIT_WORK_TREE: worktree },
          stdin: "ignore",
          cancelSignal: signal,
          killDescendants: true,
        }
      )
    ).stdout.trim()
  if ((await git("rev-parse", "HEAD")) !== sha)
    throw new Error("Check worktree HEAD differs from the fixed candidate")
  if (await git("status", "--porcelain"))
    throw new Error(
      "Check worktree contains changes outside the fixed candidate"
    )
  return { sha, tree: await git("rev-parse", `${sha}^{tree}`) }
}

/** A fixed acceptance run checks one immutable commit under a read-only policy. */
export function fixedCandidateSha(assignment: RunAssignment): string | undefined {
  const sha = assignment.baseBranch
  if (assignment.kind !== "acceptance" || !sha || !/^[a-f0-9]{40}$/.test(sha)) {
    if (assignment.factoryCheck) throw new Error("Factory review requires a fixed acceptance candidate")
    return
  }
  if (runPolicy(assignment.policy).readOnly !== true)
    throw new Error("Check assignment is missing its read-only policy")
  return sha
}
