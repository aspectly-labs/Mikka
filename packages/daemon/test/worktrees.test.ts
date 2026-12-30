import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { WorktreeManager, readWorktreeInclude, runBranch, withRepoConfig } from "../src/worktrees"
import { cleanupTempDirs, makeRepo, tempDir } from "./helpers"

afterEach(() => cleanupTempDirs())

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

describe("starting on the issue branch", () => {
  /** A repo with an `origin` that has `main` and a person's commit on `mikka/orv-1`. */
  async function repoWithIssueBranch() {
    const repo = await makeRepo()
    const origin = tempDir("orvo-")
    git(origin, "init", "-q", "--bare")
    git(repo, "remote", "add", "origin", origin)
    git(repo, "push", "-q", "origin", "main")
    const person = join(tempDir("orvp-"), "clone")
    git(origin, "clone", "-q", origin, person)
    git(person, "checkout", "-q", "-b", "mikka/orv-1")
    writeFileSync(join(person, "PERSON.md"), "by hand\n")
    git(person, "add", "PERSON.md")
    git(
      person,
      "-c",
      "user.name=Person",
      "-c",
      "user.email=person@mikka.invalid",
      "commit",
      "-q",
      "-m",
      "person"
    )
    git(person, "push", "-q", "origin", "mikka/orv-1")
    return { repo, origin, tip: git(person, "rev-parse", "HEAD") }
  }

  it("builds a fresh worktree on the remote branch, with a person's commits", async () => {
    const { repo, tip } = await repoWithIssueBranch()
    const trees = new WorktreeManager(tempDir())
    const start = await trees.fetchBranch(repo, "origin", "mikka/orv-1", "r1")
    expect(start).toBe(tip)
    const path = await trees.create("r1", repo, start)
    expect(readFileSync(join(path, "PERSON.md"), "utf8")).toBe("by hand\n")
    expect(git(path, "rev-parse", "HEAD")).toBe(tip)
    expect(git(path, "symbolic-ref", "--short", "HEAD")).toBe(runBranch("r1"))
    // The fetch leaves no refs of its own behind.
    expect(git(repo, "for-each-ref", "refs/mikka")).toBe("")
  })

  it("throws when the branch or the remote is missing", async () => {
    const { repo } = await repoWithIssueBranch()
    const trees = new WorktreeManager(tempDir())
    await expect(
      trees.fetchBranch(repo, "origin", "mikka/orv-2", "r1")
    ).rejects.toThrow()
    await expect(
      trees.fetchBranch(repo, "nowhere", "mikka/orv-1", "r1")
    ).rejects.toThrow()
    await expect(
      trees.fetchBranch(repo, "origin", "--upload-pack=x", "r1")
    ).rejects.toThrow(/branch name/)
    expect(git(repo, "for-each-ref", "refs/mikka")).toBe("")
  })
})

describe("continuing a run's worktree", () => {
  it("keeps the earlier run's uncommitted work on the new run's branch", async () => {
    const repo = await makeRepo()
    const trees = new WorktreeManager(tempDir())
    const first = await trees.create("run-1", repo, "main")
    writeFileSync(join(first, "draft.md"), "half done\n")

    const path = await trees.continueFrom(repo, first, "run-2")
    // A third run continues the same tree.
    expect(await trees.continueFrom(repo, first, "run-3")).toBe(first)
    expect(path).toBe(first)
    expect(readFileSync(join(first, "draft.md"), "utf8")).toBe("half done\n")
    expect(git(first, "symbolic-ref", "--short", "HEAD")).toBe(
      runBranch("run-3")
    )
    expect(git(first, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "main"))
  })

  it("starts fresh when the earlier worktree is gone", async () => {
    const repo = await makeRepo()
    const trees = new WorktreeManager(tempDir())
    expect(
      await trees.continueFrom(repo, trees.pathFor("run-1"), "run-2")
    ).toBeNull()
    expect(await trees.continueFrom(repo, repo, "run-2")).toBeNull()
  })

  it("does not continue a worktree of another repo", async () => {
    const repo = await makeRepo()
    const other = await makeRepo()
    const trees = new WorktreeManager(tempDir())
    const first = await trees.create("run-1", other, "main")
    expect(await trees.continueFrom(repo, first, "run-2")).toBeNull()
    expect(existsSync(first)).toBe(true)
  })
})

describe("discarding an empty run", () => {
  afterEach(() => { vi.unstubAllEnvs() })

  const commit = (cwd: string, file: string) => {
    writeFileSync(join(cwd, file), "x\n")
    git(cwd, "add", file)
    git(
      cwd,
      "-c",
      "user.name=Agent",
      "-c",
      "user.email=agent@mikka.invalid",
      "commit",
      "-q",
      "-m",
      file
    )
  }

  it("removes the worktree and branch when the run changed nothing", async () => {
    const repo = await makeRepo()
    const trees = new WorktreeManager(tempDir())
    const path = await trees.create("r1", repo, "main")
    expect(await trees.discardIfEmpty(["r1"], path, repo)).toBe(true)
    expect(existsSync(path)).toBe(false)
    expect(git(repo, "branch", "--list", runBranch("r1"))).toBe("")
  })

  it("keeps a run with a new commit or uncommitted changes", async () => {
    const repo = await makeRepo()
    const trees = new WorktreeManager(tempDir())
    const committed = await trees.create("r1", repo, "main")
    commit(committed, "a.txt")
    expect(await trees.discardIfEmpty(["r1"], committed, repo)).toBe(false)
    expect(existsSync(committed)).toBe(true)
    const dirty = await trees.create("r2", repo, "main")
    writeFileSync(join(dirty, "b.txt"), "wip\n")
    expect(await trees.discardIfEmpty(["r2"], dirty, repo)).toBe(false)
    expect(git(repo, "branch", "--list", runBranch("r2"))).not.toBe("")
  })

  it("checks a continuation chain in two Git reads before removing its empty worktree and branches", async () => {
    const repo = await makeRepo()
    const trees = new WorktreeManager(tempDir())
    const path = await trees.create("r1", repo, "main")
    expect(await trees.continueFrom(repo, path, "r2")).toBe(path)
    expect(await trees.continueFrom(repo, path, "r3")).toBe(path)
    // simple-git filters GIT_TRACE2_EVENT. Trace both Git clients in a disposable home.
    const home = tempDir()
    const trace = join(home, "git-trace.jsonl")
    git(repo, "config", "--file", join(home, ".gitconfig"), "trace2.eventTarget", trace)
    vi.stubEnv("HOME", home)
    expect(await trees.discardIfEmpty(["r1", "r2", "r3"], path, repo)).toBe(true)
    expect(existsSync(path)).toBe(false)
    expect(git(repo, "branch", "--list", "mikka/run-*")).toBe("")
    const reads = readFileSync(trace, "utf8").trim().split("\n")
      .map(line => JSON.parse(line) as { event: string; argv?: string[] })
      .filter(({ event, argv }) => event === "start" && argv?.some(arg => ["rev-parse", "for-each-ref", "rev-list"].includes(arg)))
    expect(reads).toHaveLength(2)
    expect(reads.find(({ argv }) => argv?.includes("rev-list"))?.argv).toContain("--max-count=1")
  })

  it("keeps a commit reachable only from an earlier run after a follow-up resets to main", async () => {
    const repo = await makeRepo()
    const trees = new WorktreeManager(tempDir())
    const path = await trees.create("r1", repo, "main")
    commit(path, "earlier.txt")
    const earlier = git(path, "rev-parse", "HEAD")
    await trees.continueFrom(repo, path, "r2")
    git(path, "reset", "--hard", "main")
    expect(await trees.discardIfEmpty(["r1", "r2"], path, repo)).toBe(false)
    expect(git(path, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "main"))
    expect(git(repo, "rev-parse", runBranch("r1"))).toBe(earlier)
  })

  it("ignores unrelated branches sharing the prefix of a missing run", async () => {
    const repo = await makeRepo()
    const trees = new WorktreeManager(tempDir())
    const path = await trees.create("empty", repo, "main")
    const other = await trees.create("r10", repo, "main")
    commit(other, "unrelated.txt")
    git(repo, "branch", "mikka/run-r1/nested", runBranch("r10"))
    expect(await trees.discardIfEmpty(["r1", "empty"], path, repo)).toBe(true)
    expect(existsSync(path)).toBe(false)
    expect(git(repo, "for-each-ref", "--format=%(refname)", "refs/heads/mikka")).toBe(
      "refs/heads/mikka/run-r1/nested\nrefs/heads/mikka/run-r10"
    )
  })

  it("keeps the checkout and branches if Git cannot inspect the repository", async () => {
    const repo = await makeRepo()
    const trees = new WorktreeManager(tempDir())
    const path = await trees.create("r1", repo, "main")
    await expect(trees.discardIfEmpty(["r1"], path, tempDir())).rejects.toThrow()
    expect(git(path, "symbolic-ref", "--short", "HEAD")).toBe(runBranch("r1"))
    expect(git(repo, "rev-parse", runBranch("r1"))).toBe(git(repo, "rev-parse", "main"))
  })

  it("inspects the daemon's clone even when the host points Git at another repository", async () => {
    const repo = await makeRepo()
    const trees = new WorktreeManager(tempDir())
    const path = await trees.create("r1", repo, "main")
    commit(path, "local.txt")
    vi.stubEnv("GIT_DIR", join(await makeRepo(), ".git"))
    expect(await trees.discardIfEmpty(["r1"], path, repo)).toBe(false)
    expect(readFileSync(join(path, "local.txt"), "utf8")).toBe("x\n")
  })

  it.each([
    ["a broken ref", "invalid"],
    ["a missing commit", "f".repeat(40)],
  ])("stops before removal when Git encounters %s", async (_, ref) => {
    const repo = await makeRepo()
    const trees = new WorktreeManager(tempDir())
    const path = await trees.create("r1", repo, "main")
    writeFileSync(join(repo, ".git", "refs", "heads", runBranch("broken")), ref + "\n")
    await expect(trees.discardIfEmpty(["r1", "broken"], path, repo)).rejects.toThrow()
    expect(git(path, "symbolic-ref", "--short", "HEAD")).toBe(runBranch("r1"))
    expect(git(repo, "rev-parse", runBranch("r1"))).toBe(git(repo, "rev-parse", "main"))
  })

  it("keeps a follow-up commit shared with another run until it is on a remote", async () => {
    const repo = await makeRepo()
    const trees = new WorktreeManager(tempDir())
    const path = await trees.create("r1", repo, "main")
    await trees.continueFrom(repo, path, "r2")
    commit(path, "c.txt")
    git(repo, "branch", runBranch("other"), runBranch("r2"))
    expect(await trees.discardIfEmpty(["r1", "r2"], path, repo)).toBe(false)
    expect(existsSync(path)).toBe(true)
    git(repo, "update-ref", "refs/remotes/origin/published", runBranch("r2"))
    expect(await trees.discardIfEmpty(["r1", "r2"], path, repo)).toBe(true)
    expect(existsSync(path)).toBe(false)
  })

  it("skips a run whose branch is already gone instead of failing", async () => {
    const repo = await makeRepo()
    const trees = new WorktreeManager(tempDir())
    // Already cleaned up, then asked again (every start sweeps the journal).
    expect(await trees.discardIfEmpty(["gone"], null, repo)).toBe(true)
    const path = await trees.create("r1", repo, "main")
    expect(await trees.discardIfEmpty(["gone", "r1"], path, repo)).toBe(true)
    expect(existsSync(path)).toBe(false)
    const kept = await trees.create("r2", repo, "main")
    commit(kept, "d.txt")
    expect(await trees.discardIfEmpty(["gone", "r2"], kept, repo)).toBe(false)
    expect(existsSync(kept)).toBe(true)
  })
})

describe('task change reporting', () => {
  it('retains paths the CLI already committed before handing back its result', async () => {
    const repo = await makeRepo(), trees = new WorktreeManager(tempDir())
    const path = await trees.create('committed-report', repo, 'main')
    const base = git(path, 'rev-parse', 'HEAD')
    writeFileSync(join(path, 'DELIVERY.txt'), 'actual delivery\n')
    git(path, 'add', 'DELIVERY.txt')
    git(path, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@mikka.invalid', 'commit', '-qm', 'deliver')
    expect(await trees.changedFiles(path)).toEqual([])
    expect(await trees.changedFiles(path, base)).toEqual(['DELIVERY.txt'])
  })
})

describe("worktree removal", () => {
  it("waits for a worktree being added to the same repository (git reads every worktree's admin files while adding)", async () => {
    const repo = await makeRepo()
    const worktrees = new WorktreeManager(tempDir())
    const path = await worktrees.create("run-gone", repo, "main")
    let release!: () => void
    const adding = withRepoConfig(repo, () => new Promise<void>(resolve => { release = resolve }))
    let removed = false
    const removing = worktrees.remove("run-gone", repo).then(() => { removed = true })
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(removed).toBe(false)
    expect(existsSync(join(path, ".git"))).toBe(true)
    release()
    await adding
    await removing
    expect(existsSync(path)).toBe(false)
  })
})

describe(".worktreeinclude local worktree copy", () => {
  it("copies literal paths and globs listed in .worktreeinclude and merges with recipe.copyFiles", async () => {
    const repo = await makeRepo()
    writeFileSync(join(repo, ".env.local"), "LOCAL_FLAG=1\n")
    writeFileSync(join(repo, ".npmrc"), "//registry.npmjs.org/:always-auth=false\n")
    mkdirSync(join(repo, "apps/web"), { recursive: true })
    writeFileSync(join(repo, "apps/web/.env.development"), "WEB_PORT=3000\n")
    writeFileSync(join(repo, "apps/web/.env.secret"), "SKIP_ME=1\n")
    writeFileSync(
      join(repo, ".worktreeinclude"),
      "# local ignored files\n\n.env.local\napps/*/.env.*\n!apps/web/.env.secret\n"
    )

    const trees = new WorktreeManager(tempDir())
    const wt1 = await trees.create("inc-only", repo, "main")
    expect(await trees.bootstrap(wt1, repo, undefined)).toBe("done")
    expect(readFileSync(join(wt1, ".env.local"), "utf8")).toBe("LOCAL_FLAG=1\n")
    expect(readFileSync(join(wt1, "apps/web/.env.development"), "utf8")).toBe("WEB_PORT=3000\n")
    expect(existsSync(join(wt1, "apps/web/.env.secret"))).toBe(false)
    expect(existsSync(join(wt1, ".npmrc"))).toBe(false)

    const wt2 = await trees.create("inc-merged", repo, "main")
    expect(await trees.bootstrap(wt2, repo, { copyFiles: [".npmrc"], approved: true })).toBe("done")
    expect(readFileSync(join(wt2, ".env.local"), "utf8")).toBe("LOCAL_FLAG=1\n")
    expect(readFileSync(join(wt2, ".npmrc"), "utf8")).toContain("always-auth")
  })

  it("rejects path traversal, symlinks, and forbidden credential paths in .worktreeinclude", async () => {
    const repo = await makeRepo()
    const outside = join(tempDir("outside-"), "secret.txt")
    writeFileSync(outside, "nope\n")
    const trees = new WorktreeManager(tempDir())
    const wt = await trees.create("inc-safe", repo, "main")

    writeFileSync(join(repo, ".worktreeinclude"), "../secret.txt\n")
    expect(() => readWorktreeInclude(repo)).toThrow(/outside the repo/)

    writeFileSync(join(repo, ".worktreeinclude"), ".git/config\n")
    expect(() => readWorktreeInclude(repo)).toThrow(/forbidden path/)

    writeFileSync(join(repo, ".worktreeinclude"), ".codex/auth.json\n")
    expect(() => readWorktreeInclude(repo)).toThrow(/forbidden path/)

    writeFileSync(join(repo, ".worktreeinclude"), "escape.env\n")
    symlinkSync(outside, join(repo, "escape.env"))
    await expect(trees.bootstrap(wt, repo, undefined)).rejects.toThrow(/symlink/)
  })

  it("reads committed .worktreeinclude from the worktree when copySource is a separate checkout", async () => {
    const repo = await makeRepo()
    writeFileSync(join(repo, ".worktreeinclude"), ".env.local\n")
    git(repo, "add", ".worktreeinclude")
    git(repo, "-c", "user.name=Test", "-c", "user.email=test@mikka.invalid", "commit", "-q", "-m", "add worktreeinclude")

    const copySource = tempDir("copy-src-")
    writeFileSync(join(copySource, ".env.local"), "FROM_SOURCE=1\n")

    const trees = new WorktreeManager(tempDir())
    const wt = await trees.create("inc-source", repo, "main")
    expect(await trees.bootstrap(wt, repo, undefined, undefined, { copySource })).toBe("done")
    expect(readFileSync(join(wt, ".env.local"), "utf8")).toBe("FROM_SOURCE=1\n")
  })
})
