import { createHash } from "node:crypto"

import type { RunAssignment } from "@mikka/protocol"
import { policySnapshotHash } from "@mikka/protocol/node-policy-snapshot"

import { pinnedGit } from "../agents/publish"
import { runPolicy } from "../permissions"

// Daemon-owned receipt for the existing read-only check. Agent reports cannot set it.
export async function fixedCheckSnapshot(
  repoPath: string,
  worktree: string,
  sha: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  if (!/^[a-f0-9]{40}$/.test(sha))
    throw new Error("Check requires an exact candidate SHA")
  const git = await pinnedGit(repoPath, worktree, undefined, signal)
  const read = async (...args: string[]) => String((await git(args)).stdout).trim()
  if ((await read("rev-parse", "HEAD")) !== sha)
    throw new Error("Check worktree HEAD differs from the fixed candidate")
  if (await read("status", "--porcelain"))
    throw new Error(
      "Check worktree contains changes outside the fixed candidate"
    )
  return { sha, tree: await read("rev-parse", `${sha}^{tree}`) }
}

/** Verify the same frozen fixture before launch and when collecting the report. */
export async function checkBenchmarkFixture(
  benchmark: NonNullable<RunAssignment["benchmark"]>,
  repoPath: string,
  worktree: string,
  signal?: AbortSignal,
) {
  const fixed = await fixedCheckSnapshot(repoPath, worktree, benchmark.sourceCommit, signal)
  const digest = createHash("sha256").update(fixed.sha).digest("hex")
  if (digest !== benchmark.fixtureDigest) throw new Error("Frozen benchmark fixture digest mismatch")
  return digest
}

export async function checkExecutionInputs(
  assignment: RunAssignment,
  baseCommit: string | undefined,
  repoPath: string,
  worktree: string,
) {
  const { benchmark, skillReceipt } = assignment
  const policy = runPolicy(assignment.policy)
  const policyDigest = skillReceipt ? policySnapshotHash(policy) : undefined
  if (!benchmark) return { policyDigest, fixtureDigest: undefined }
  if (!skillReceipt || assignment.harness === "mock" || !assignment.verifyCommand ||
      benchmark.sourceCommit !== baseCommit || policyDigest !== benchmark.policyDigest)
    throw new Error("Frozen benchmark execution configuration mismatch")
  if (policy.readOnly !== true) throw new Error("Benchmark fixture must be read-only")
  return { policyDigest, fixtureDigest: await checkBenchmarkFixture(benchmark, repoPath, worktree) }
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
