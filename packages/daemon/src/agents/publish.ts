// After a run is handed in and verified, the daemon
// commits exactly the tree that was verified on the run's branch and, when
// the repo allows it, pushes the commit to the issue's branch, which the
// issue's pull request follows (ADR 0009: `git push` is the daemon's job,
// never the agent's; ADR 0024: one branch and one pull request per issue).
//
// Every daemon git call here is pinned to
// the git dir the main repo lists for this worktree (never what a `.git`
// file in the tree says), and hooks, fsmonitor, signing and `ext::`
// transports are off.
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { assertSafeId } from "../ids"

import type { RunGitIdentity, RunPublish } from "@mikka/protocol"
import { execa } from "execa"

import { visibleWorkspacePath } from "@mikka/protocol/coding-workspace-common"
import { RUN_CHECKPOINT_TURN_MAX_INFLATED } from "@mikka/protocol"
import { runBranch } from "../worktrees"

export interface PublishOptions {
  runId: string
  /** The daemon-owned clone cache (or private hosted workspace). */
  repoPath: string
  worktree: string
  /** The verified tree (`snapshotTree`); what gets committed. */
  tree: string
  /** Commit message body: the agent's summary. */
  summary: string
  issueId: string
  /**
   * The issue's branch (ADR 0024): the commit is pushed there instead of
   * the run's own branch. The local commit stays on the run's branch.
   */
  pushBranch?: string
  /** The branch the run started from; tells an issue commit from base. */
  baseBranch?: string
  /**
   * Push only when the run's assignment allows the daemon to push its task
   * branch (`pushDecision` in ../permissions).
   * `note` says why not otherwise.
   */
  push: { approved: boolean; remote: string; note?: string }
  /** Resolved personal/workspace Git commit author & committer identity (#3110). */
  gitIdentity?: RunGitIdentity
  /** The daemon's own env (git credentials, SSH agent). */
  env?: NodeJS.ProcessEnv
  /** Local run cancellation or lease loss, including an in-flight push. */
  signal?: AbortSignal
}

/**
 * Git config that keeps agent-written files from running code here.
 *
 * GPG commit signing (`commit.gpgSign=false`) intentionally stays disabled (#3110):
 * (1) untrusted worktree/config content must never execute an external `gpg.program`
 *     on the daemon host, (2) sandboxed runs cannot reach host `gpg-agent` / hardware
 *     signers (`github-runtime.ts:87-88`, `local-github.ts:62-63`), and (3) exporting
 *     long-lived user GPG private keys into E2B task VMs or daemons violates the
 *     credential exposure boundary (`2026-11-08-0240-credential-exposure-boundary.md`).
 */
const SAFE_GIT = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "commit.gpgSign=false",
  "-c",
  "protocol.ext.allow=never",
]

const DEFAULT_GIT_AUTHOR_NAME = "Mikka Agent"
const DEFAULT_GIT_AUTHOR_EMAIL = "agent@mikka.invalid"

const FALLBACK_IDENTITY = [
  "-c",
  `user.name=${DEFAULT_GIT_AUTHOR_NAME}`,
  "-c",
  `user.email=${DEFAULT_GIT_AUTHOR_EMAIL}`,
]

const REPO_ONLY_GIT_CONFIG_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
}

/**
 * The worktree's git dir as the main repo records it: the entry under
 * `<common dir>/worktrees` whose `gitdir` points back at this worktree.
 */
export async function worktreeGitDir(
  repoPath: string,
  worktree: string,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted()
  const common = realpathSync(
    (
      await execa(
        "git",
        [
          ...SAFE_GIT,
          "rev-parse",
          "--path-format=absolute",
          "--git-common-dir",
        ],
        {
          cwd: repoPath,
          stdin: "ignore",
          cancelSignal: signal,
          killDescendants: true,
        }
      )
    ).stdout.trim()
  )
  const dotGit = join(realpathSync(worktree), ".git")
  const root = join(common, "worktrees")
  for (const name of readdirSync(root)) {
    const gitdirFile = join(root, name, "gitdir")
    let target: string
    try {
      target = readFileSync(gitdirFile, "utf8").trim()
    } catch {
      continue
    }
    if (target === dotGit || safeRealpath(target) === dotGit) {
      return join(root, name)
    }
  }
  throw new Error(`${worktree} is not a worktree of ${repoPath}`)
}

// Before launch, require the run's worktree to belong to a standard clone.
export async function assertRunWorktree(repoPath: string, worktree: string, runId: string): Promise<void> {
  assertSafeId('run id', runId)
  const common = resolve(await worktreeGitDir(repoPath, worktree), '..', '..')
  if (basename(common) !== '.git') throw new Error(`${repoPath} is not a standard clone`)
}

function safeRealpath(path: string) {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

export type Git = (
  args: string[],
  env?: Record<string, string>,
  options?: { buffer?: boolean; maxBuffer?: number }
) => ReturnType<typeof execa>

export async function pinnedGit(
  repoPath: string,
  worktree: string,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<Git> {
  const gitDir = await worktreeGitDir(repoPath, worktree, signal)
  signal?.throwIfAborted()
  const workTree = realpathSync(worktree)
  return (args, extra, options) => {
    signal?.throwIfAborted()
    return execa("git", [...SAFE_GIT, ...args], {
      cwd: workTree,
      env: { ...env, ...extra, GIT_DIR: gitDir, GIT_COMMON_DIR: resolve(gitDir, "..", ".."), GIT_WORK_TREE: workTree },
      extendEnv: false,
      stdin: "ignore",
      cancelSignal: signal,
      killDescendants: true,
      maxBuffer: options?.maxBuffer,
      ...(options?.buffer
        ? { encoding: "buffer" as const, stripFinalNewline: false }
        : {}),
    })
  }
}

/**
 * The worktree's content as a git tree (what `git add --all` would stage),
 * built in a throwaway index so the worktree's own index is untouched.
 * Comparing two snapshots tells whether anything changed in between.
 */
export async function snapshotTree(
  repoPath: string,
  worktree: string,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  scope: 'all' | 'visible' = 'all',
): Promise<string> {
  const git = await pinnedGit(repoPath, worktree, env, signal)
  const dir = mkdtempSync(join(tmpdir(), "mikka-index-"))
  const index = { GIT_INDEX_FILE: join(dir, "index") }
  try {
    await git(["read-tree", "HEAD"], index)
    if (scope === 'visible') {
      // A sibling needs names only. Never add its untracked private files to the clone's object store.
      const names = await git(['ls-files', '-z', '--modified', '--others', '--exclude-standard'], index,
        { buffer: true, maxBuffer: RUN_CHECKPOINT_TURN_MAX_INFLATED })
      const paths = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(names.stdout as Uint8Array)
        .split('\0').filter(path => path && visibleWorkspacePath(path))
      if (paths.length) {
        const file = join(dir, 'paths')
        writeFileSync(file, paths.join('\0') + '\0')
        await git(['--literal-pathspecs', 'add', '--all', '--pathspec-from-file=' + file, '--pathspec-file-nul'], index)
      }
    } else await git(["add", "--all"], index)
    // Also remove force-staged or already tracked verification downloads from
    // this temporary index. The agent's real index remains untouched.
    await git(["rm", "--cached", "-r", "--ignore-unmatch", "--", ".verify"], index)
    return String((await git(["write-tree"], index)).stdout).trim()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function readRepoGitConfig(git: Git, key: "user.name" | "user.email"): Promise<string> {
  return git(["config", key], REPO_ONLY_GIT_CONFIG_ENV).then(
    result => String(result.stdout).trim(),
    () => "",
  )
}

/**
 * Commit author/committer resolution order (#3110):
 * (1) repository `git config` (`user.name` / `user.email`)
 * (2) resolved run setting (`gitAuthorName` / `gitAuthorEmail`)
 * (3) `FALLBACK_IDENTITY` (`Mikka Agent <agent@mikka.invalid>`)
 */
async function resolvePublishGitIdentity(
  git: Git,
  gitIdentity?: RunGitIdentity,
): Promise<string[]> {
  const [repoName, repoEmail] = await Promise.all([
    readRepoGitConfig(git, "user.name"),
    readRepoGitConfig(git, "user.email"),
  ])
  const name = repoName || gitIdentity?.name?.trim() || DEFAULT_GIT_AUTHOR_NAME
  const email = repoEmail || gitIdentity?.email?.trim() || DEFAULT_GIT_AUTHOR_EMAIL
  if (name === DEFAULT_GIT_AUTHOR_NAME && email === DEFAULT_GIT_AUTHOR_EMAIL) {
    return FALLBACK_IDENTITY
  }
  return ["-c", `user.name=${name}`, "-c", `user.email=${email}`]
}

/** Keep actual delivery files in a local snapshot for a fresh independent session. No remote push. */
export async function retainDeliverable(
  repoPath: string,
  worktree: string,
  runId: string,
  signal?: AbortSignal,
  gitIdentity?: RunGitIdentity,
): Promise<string> {
  const tree = await snapshotTree(repoPath, worktree, undefined, signal)
  const git = await pinnedGit(repoPath, worktree, undefined, signal)
  const head = String((await git(['rev-parse', 'HEAD'])).stdout).trim()
  const before = String((await git(['rev-parse', 'HEAD^{tree}'])).stdout).trim()
  if (tree === before) return head
  const identity = await resolvePublishGitIdentity(git, gitIdentity)
  const commit = String((await git([...identity, 'commit-tree', tree, '-p', head, '-m', 'Retain task delivery for independent inspection'])).stdout).trim()
  await git(['update-ref', `refs/heads/${runBranch(runId)}`, commit, head])
  await git(['read-tree', commit])
  return commit
}

export function commitMessage(options: {
  runId: string
  issueId: string
  summary: string
}): string {
  const lines = options.summary.trim().split("\n")
  const title = (lines[0] || "Agent changes").slice(0, 72)
  const body = lines.slice(1).join("\n").trim()
  return [
    `mikka: ${title}`,
    ...(body ? ["", body] : []),
    "",
    `Mikka-Run: ${options.runId}`,
    `Mikka-Issue: ${options.issueId}`,
  ].join("\n")
}

/**
 * Commits the verified tree on the run's branch and pushes it to the
 * issue's branch (or the run's own without one). Every outcome is a
 * `RunPublish`: `skipped` says why nothing was pushed on purpose; a failed
 * commit or push has `pushed: false`, no `skipped`, and a `note`.
 */
export async function publishRun(options: PublishOptions): Promise<RunPublish> {
  const runBranchName = runBranch(options.runId)
  const target = options.pushBranch ?? runBranchName
  const remote = options.push.remote
  const git = await pinnedGit(options.repoPath, options.worktree, options.env, options.signal)
  const head = String((await git(["rev-parse", "HEAD"])).stdout).trim()
  const headTree = String(
    (await git(["rev-parse", "HEAD^{tree}"])).stdout
  ).trim()

  // Never forced: the issue branch only moves forward, so a person's
  // commits pushed there in the meantime make this fail instead of vanish.
  const push = async (
    commit: string,
    skipped?: "no_changes"
  ): Promise<RunPublish> => {
    try {
      await assertBranchName(target, options.signal)
      await git([
        "push",
        "--no-verify",
        "--porcelain",
        "--end-of-options",
        remote,
        `${commit}:refs/heads/${target}`,
      ])
      return {
        branch: target,
        commit,
        pushed: true,
        remote,
        ...(skipped ? { skipped } : {}),
      }
    } catch (error) {
      options.signal?.throwIfAborted()
      return {
        branch: target,
        commit,
        pushed: false,
        remote,
        note: `Push failed: ${gitError(error)}`,
      }
    }
  }

  if (options.tree === headTree) {
    // Nothing new to commit, but HEAD may already be this issue's work (an
    // earlier run's commit in a continued worktree, or the issue branch a
    // fresh worktree was built on). Pushing it again is a no-op or a
    // fast-forward, and tells the orchestrator which commit CI checks.
    if (
      options.push.approved &&
      options.pushBranch &&
      !(await onBase(git, head, options.baseBranch))
    ) {
      return push(head, "no_changes")
    }
    return {
      branch: runBranchName,
      commit: null,
      pushed: false,
      remote: null,
      skipped: "no_changes",
      note: "No changes to commit",
    }
  }

  let commit: string
  try {
    const identity = await resolvePublishGitIdentity(git, options.gitIdentity)
    commit = String(
      (
        await git([
          ...identity,
          "commit-tree",
          options.tree,
          "-p",
          head,
          "-m",
          commitMessage(options),
        ])
      ).stdout
    ).trim()
    // The worktree's branch (and HEAD) move to the commit; its index follows.
    await git(["update-ref", `refs/heads/${runBranchName}`, commit, head])
    await git(["read-tree", commit])
  } catch (error) {
    options.signal?.throwIfAborted()
    return {
      branch: runBranchName,
      commit: null,
      pushed: false,
      remote: null,
      note: `Commit failed: ${gitError(error)}`,
    }
  }
  if (!options.push.approved) {
    return {
      branch: runBranchName,
      commit,
      pushed: false,
      remote: null,
      skipped: "not_approved",
      note: options.push.note ?? "This run has no task branch to push",
    }
  }
  return push(commit)
}

/**
 * HEAD is the base branch's tip or behind it: the worktree holds no commit
 * of the issue's own. A base that does not resolve counts as on base, so
 * nothing is pushed.
 */
async function onBase(git: Git, head: string, baseBranch?: string) {
  if (!baseBranch) return true
  const base = await git([
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${baseBranch}^{commit}`,
  ]).then(
    (result) => String(result.stdout).trim(),
    () => ""
  )
  if (!base) return true
  return git(["merge-base", "--is-ancestor", head, base]).then(
    () => true,
    () => false
  )
}

/** Branch names come from the server: only a plain branch name passes. */
export async function assertBranchName(branch: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const { exitCode } = await execa(
    "git",
    ["check-ref-format", `refs/heads/${branch}`],
    { reject: false, stdin: "ignore", cancelSignal: signal, killDescendants: true }
  )
  signal?.throwIfAborted()
  if (exitCode !== 0 || branch.startsWith("-")) {
    throw new Error(`Not a valid branch name: ${branch}`)
  }
}

function gitError(error: unknown) {
  const stderr =
    (error as { stderr?: string }).stderr || (error as Error).message
  return String(stderr).trim().slice(-500)
}
