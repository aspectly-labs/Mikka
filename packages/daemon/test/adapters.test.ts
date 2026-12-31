// The Claude Code, Codex and Cursor adapters driven end to end through the
// daemon, against fake CLIs that speak each real protocol (stream-json,
// `codex app-server` JSON-RPC, ACP) and call Mikka's MCP hand-in tool.
import { chmodSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

import { isTerminalRunState, type Harness } from "@mikka/protocol"
import { execa } from "execa"
import { afterEach, describe, expect, it } from "vitest"

import { ToolApprovalGate } from "../src/agents/tool-approval"
import type { RunChunk } from "../src/chunks"
import { Daemon } from "../src/main"
import { RunJournal } from "../src/runs/journal"
import { MemoryServer } from "./memory-server"
import { blueprintGrant, cleanupTempDirs, gatewayCredential, makeRepo, tempDir, waitFor } from "./helpers"
import { resolveAgentSettings, type RunPolicy } from "@mikka/protocol/agent-policy"

/** A policy as a server sends it: the daemon's own push is the host's flag. */
const sentPolicy = (git_push: RunPolicy["permissions"]["git_push"]): RunPolicy => {
  const base = resolveAgentSettings(null).policy
  return { ...base, permissions: { ...base.permissions, git_push } }
}

const FAKES = resolve(import.meta.dirname, "fakes")
const BINARIES = {
  claude_code: join(FAKES, "fake-claude.mjs"),
  codex: join(FAKES, "fake-codex.mjs"),
  cursor: join(FAKES, "fake-acp.mjs"),
}
for (const file of Object.values(BINARIES)) chmodSync(file, 0o755)

const DEVICE = "device-fake"
const daemons: Daemon[] = []

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop()
  cleanupTempDirs()
})

async function boot(server: MemoryServer, dataDir: string, harnessBinaries = BINARIES) {
  const link = server.link()
  link.prepareRunToolApproval = async assignment => new ToolApprovalGate(assignment.runId, { isLive: () => true })
  const daemon = await new Daemon({
    dataDir,
    flavor: "dev",
    link,
    credential: "cred",
    harnesses: (["claude_code", "codex", "cursor"] as const).map((harness) => ({
      harness,
      installed: true,
      version: "fake",
    })),
    harnessBinaries,
  }).start()
  daemons.push(daemon)
  await daemon.syncWithServer()
  return daemon
}

async function setup(repoPushApproved = true) {
  const repo = await makeRepo()
  const origin = tempDir("orvo-")
  await execa("git", ["init", "-q", "--bare", origin])
  await execa("git", ["remote", "add", "origin", origin], { cwd: repo })
  await execa("git", ["push", "-q", "origin", "main"], { cwd: repo })
  await execa("git", ["symbolic-ref", "HEAD", "refs/heads/main"], { cwd: origin })
  const server = new MemoryServer(DEVICE)
  server.addRepo(DEVICE, {
    repoId: "repo",
    name: "sandbox",
    // The fixture's upstream is cloned into the daemon cache. A user's
    // checkout is never the fetch/push target for a local thread.
    path: origin,
    ...(repoPushApproved ? { push: { approved: true } } : {}),
  })
  const dataDir = tempDir()
  return { repo, origin, server, dataDir, daemon: await boot(server, dataDir) }
}

function modelCredential(harness: Harness) {
  if (harness === "codex") return gatewayCredential("openai")
  if (harness === "claude_code") return gatewayCredential("anthropic")
}

function queue(
  server: MemoryServer,
  harness: Harness,
  prompt: string,
  verifyCommand = "test -f NOTES.md",
) {
  return server.queueRun(DEVICE, {
    issueId: `issue-${harness}`, threadId: crypto.randomUUID(), blueprint: blueprintGrant(),
    repoId: "repo",
    baseBranch: "main",
    harness, modelCredential: modelCredential(harness),
    prompt,
    verifyCommand,
    // The server admitted this run's push (the GitHub App grant) and sends allow.
    policy: sentPolicy("allow"),
  })
}

/** The run got going: running, or already over (a quick turn can end before a poll sees it running). */
async function started(daemon: Daemon, runId: string) {
  await daemon.syncWithServer()
  await waitFor(() => {
    const { state } = daemon.supervisor.get(runId)
    return state === "running" || isTerminalRunState(state)
  })
}

async function ended(daemon: Daemon, runId: string) {
  await daemon.supervisor.idle()
  await waitFor(() => daemon.status().pendingUploads === 0)
  return daemon.supervisor.get(runId)
}

function texts(chunks: RunChunk[]) {
  return chunks
    .flatMap((c) => (c.type === "text-delta" ? [c.delta] : []))
    .join("")
}

it('advertises the run gate without any sandbox (decision 2026-11-01-2335), for any Codex version', async () => {
  const { server } = await setup()
  const reported = server.registration?.info.harnesses ?? []
  expect(reported.filter(item => item.toolApproval === true).map(item => item.harness).sort()).toEqual(['claude_code', 'codex'])
})

describe.each(["claude_code", "codex", "cursor"] as const)(
  "%s adapter",
  (harness) => {
    it("hands in through the MCP tool, then the daemon verifies, commits and pushes", async () => {
      const { origin, server, daemon } = await setup()
      const runId = queue(server, harness, "Please SUBMIT")
      await started(daemon, runId)
      const run = await ended(daemon, runId)
      expect(run).toMatchObject({ state: "succeeded", stopReason: "submitted" })
      const completion = server.runs.get(runId)?.completion
      expect(completion?.report).toMatchObject({
        summary: "Wrote NOTES.md",
        filesChanged: ["NOTES.md"],
        verify: { status: "passed" },
      })
      const chunks = server.chunksFor(runId)
      expect(chunks.some((c) => c.type === "tool-input-available")).toBe(true)
      expect(chunks.some((c) => c.type === "tool-output-available")).toBe(true)
      expect(texts(chunks)).not.toBe("")
      const publish = chunks.find((c) => c.type === "data-publish")
      expect(publish).toMatchObject({
        data: { branch: `mikka/run-${runId}`, pushed: true },
      })
      // The completion carries the same result for the orchestrator.
      expect(completion?.report.publish).toEqual(
        publish?.type === "data-publish" ? publish.data : undefined,
      )
      const { stdout } = await execa("git", [
        "--git-dir",
        origin,
        "show",
        `mikka/run-${runId}:NOTES.md`,
      ])
      expect(stdout).toBe("notes")
    })

    it("ends as turn_ended, with nothing committed, when the agent never hands in", async () => {
      const { server, daemon } = await setup()
      const runId = queue(server, harness, "just chat")
      await started(daemon, runId)
      expect(await ended(daemon, runId)).toMatchObject({
        state: "stopped",
        stopReason: "turn_ended",
      })
      expect(
        server.chunksFor(runId).some((c) => c.type === "data-publish"),
      ).toBe(false)
    })

    // The live plan (Claude Code's TodoWrite, Codex's turn/plan/updated, ACP's plan update) reaches the thread as a
    // plan call whose input is the whole list, each revision a call of its own, so the thread can show the newest.
    it("streams each revision of the agent's plan as a plan call with the whole list", async () => {
      const { server, daemon } = await setup()
      const runId = queue(server, harness, "PLAN")
      await started(daemon, runId)
      await ended(daemon, runId)
      const chunks = server.chunksFor(runId)
      if (harness === "codex") {
        expect(chunks.filter(c => "id" in c && c.id === "proposed")).toEqual([
          { type: "data-plan-delta", id: "proposed", data: "A draft", transient: true },
          { type: "text-start", id: "proposed" },
          { type: "text-delta", id: "proposed", delta: "A revised plan" },
          { type: "text-end", id: "proposed" },
        ])
      }
      const calls = chunks.flatMap(c => c.type === "tool-input-available" && ["todowrite", "update_plan"].includes(c.toolName.toLowerCase()) ? [c] : [])
      const lists = calls.map(c => {
        const input = c.input as { todos?: { content: string; status: string }[]; plan?: { step: string; status: string }[] }
        return (input.todos ?? input.plan ?? []).map(item => ["content" in item ? item.content : item.step, item.status])
      })
      expect(lists).toEqual([
        [["Read the brief", "in_progress"], ["Write NOTES.md", "pending"]],
        [["Read the brief", "completed"], ["Write NOTES.md", "in_progress"]],
      ])
      // Each call is answered, so it does not read as still running.
      for (const call of calls) expect(chunks.some(c => c.type === "tool-output-available" && c.toolCallId === call.toolCallId)).toBe(true)
    })

    // A person's model per harness (ADR 0060) reaches the CLI the run is on:
    // `--model` for Claude Code and Cursor, the `thread/start` param for
    // Codex. The fake CLIs report back what they were started with, so this
    // fails if the assignment's model is dropped on the way.
    it("starts the CLI with the model the assignment named, and with none when it named none", async () => {
      const { server, daemon } = await setup()
      const asked = server.queueRun(DEVICE, {
        issueId: `issue-model-${harness}`, blueprint: blueprintGrant(),
        repoId: "repo",
        baseBranch: "main",
        harness, modelCredential: modelCredential(harness),
        prompt: "MODEL",
        model: "test-model-1",
        verifyCommand: "test -f NOTES.md",
      })
      await started(daemon, asked)
      await ended(daemon, asked)
      expect(texts(server.chunksFor(asked))).toContain("model: test-model-1")

      // An assignment with no model leaves the CLI on its own default; the
      // daemon must not pass an empty flag.
      const unasked = queue(server, harness, "MODEL")
      await started(daemon, unasked)
      await ended(daemon, unasked)
      expect(texts(server.chunksFor(unasked))).toContain("model: none")
    })
  },
)

// Claude Code's newer task tools build the plan one call at a time: TaskCreate's result names the task, which
// TaskUpdate then addresses. The id comes from the CLI's structured result and rides on the call's output chunk.
it("claude: keeps the id TaskCreate gave each task, so its later updates find it", async () => {
  const { server, daemon } = await setup()
  const runId = queue(server, "claude_code", "TASKS")
  await started(daemon, runId)
  await ended(daemon, runId)
  const chunks = server.chunksFor(runId)
  const outputs = chunks.flatMap(c => c.type === "tool-output-available" ? [[c.toolCallId, c.planTask?.id ?? null]] : [])
  expect(outputs).toEqual([["toolu_task_1", "1"], ["toolu_task_2", "2"], ["toolu_task_3", null], ["toolu_task_4", null]])
  const inputs = chunks.flatMap(c => c.type === "tool-input-available" ? [[c.toolName, c.input]] : [])
  expect(inputs).toEqual([
    ["TaskCreate", { subject: "Read the brief", description: "Read it" }], ["TaskCreate", { subject: "Write NOTES.md", description: "Write it" }],
    ["TaskUpdate", { taskId: "1", status: "completed" }], ["TaskUpdate", { taskId: "2", status: "in_progress" }],
  ])
})

describe("the issue branch", () => {
  const PERSON = {
    GIT_AUTHOR_NAME: "Person",
    GIT_AUTHOR_EMAIL: "person@mikka.invalid",
    GIT_COMMITTER_NAME: "Person",
    GIT_COMMITTER_EMAIL: "person@mikka.invalid",
  }

  it("hands in unverified changes for a draft PR without inventing a verify pass", async () => {
    const { origin, server, daemon } = await setup(false)
    const runId = server.queueRun(DEVICE, {
      issueId: "issue-unverified", blueprint: blueprintGrant(), repoId: "repo", baseBranch: "main",
      harness: "claude_code", modelCredential: gatewayCredential("anthropic"), prompt: "Please SUBMIT", pushBranch: "mikka/orv-4",
      policy: sentPolicy("allow"),
    })
    await started(daemon, runId)
    expect(await ended(daemon, runId)).toMatchObject({ state: "succeeded" })
    expect(server.runs.get(runId)?.completion?.report).toMatchObject({ verify: { status: "not_run" }, publish: { pushed: true, branch: "mikka/orv-4" } })
    expect((await execa("git", ["--git-dir", origin, "show", "mikka/orv-4:NOTES.md"])).stdout).toBeTruthy()
  })

  function queueOnIssue(server: MemoryServer, pushBranch: string, claimApproved = true) {
    return server.queueRun(DEVICE, {
      issueId: "issue-orv-1", blueprint: blueprintGrant(),
      repoId: "repo",
      baseBranch: "main",
      harness: "claude_code", modelCredential: gatewayCredential("anthropic"),
      prompt: "Please SUBMIT",
      verifyCommand: "test -f NOTES.md",
      pushBranch,
      ...(claimApproved ? { policy: sentPolicy("allow") } : {}),
    })
  }

  it("builds on the remote branch, keeping a person's commit, and pushes there", async () => {
    const { repo, origin, server, daemon } = await setup()
    await execa("git", ["push", "-q", "origin", "main"], { cwd: repo })
    const person = join(tempDir("orvp-"), "clone")
    await execa("git", ["clone", "-q", origin, person])
    await execa("git", ["checkout", "-q", "-b", "mikka/orv-1"], {
      cwd: person,
    })
    writeFileSync(join(person, "PERSON.md"), "by hand\n")
    await execa("git", ["add", "PERSON.md"], { cwd: person })
    await execa("git", ["commit", "-q", "-m", "person"], {
      cwd: person,
      env: PERSON,
    })
    await execa("git", ["push", "-q", "origin", "mikka/orv-1"], {
      cwd: person,
    })
    const personTip = (
      await execa("git", ["rev-parse", "HEAD"], { cwd: person })
    ).stdout

    const runId = queueOnIssue(server, "mikka/orv-1")
    await started(daemon, runId)
    expect(await ended(daemon, runId)).toMatchObject({ state: "succeeded" })
    const publish = server.runs.get(runId)?.completion?.report.publish
    expect(publish).toMatchObject({
      branch: "mikka/orv-1",
      pushed: true,
      remote: "origin",
    })
    const remote = (...args: string[]) =>
      execa("git", ["--git-dir", origin, ...args]).then((r) => r.stdout)
    expect(await remote("rev-parse", "mikka/orv-1")).toBe(publish?.commit)
    expect(await remote("rev-parse", "mikka/orv-1^")).toBe(personTip)
    const files = await remote("ls-tree", "--name-only", "mikka/orv-1")
    expect(files.split("\n")).toEqual(
      expect.arrayContaining(["NOTES.md", "PERSON.md"]),
    )
  })

  it("starts from the base branch when the issue branch cannot be fetched", async () => {
    const { repo, origin, server, daemon } = await setup()
    await execa("git", ["push", "-q", "origin", "main"], { cwd: repo })
    const runId = queueOnIssue(server, "mikka/orv-2")
    await started(daemon, runId)
    expect(await ended(daemon, runId)).toMatchObject({ state: "succeeded" })
    expect(server.runs.get(runId)?.completion?.report.publish).toMatchObject({
      branch: "mikka/orv-2",
      pushed: true,
    })
    const parent = await execa("git", [
      "--git-dir",
      origin,
      "rev-parse",
      "mikka/orv-2^",
    ])
    expect(parent.stdout).toBe(
      (await execa("git", ["rev-parse", "main"], { cwd: repo })).stdout,
    )
  })

  it("continues an existing issue branch when push approval comes only from claim policy", async () => {
    const { origin, server, daemon } = await setup(false)
    const first = queueOnIssue(server, "mikka/orv-3", true)
    await started(daemon, first)
    await ended(daemon, first)
    expect(server.runs.get(first)?.completion?.report.publish?.pushed).toBe(true)

    const person = join(tempDir("mikka-person-"), "clone")
    await execa("git", ["clone", "-q", "--branch", "mikka/orv-3", origin, person])
    writeFileSync(join(person, "PERSON.md"), "A follow-up made by the person.\n")
    await execa("git", ["add", "PERSON.md"], { cwd: person })
    await execa("git", ["commit", "-q", "-m", "follow-up"], { cwd: person, env: PERSON })
    await execa("git", ["push", "-q", "origin", "mikka/orv-3"], { cwd: person })
    const personTip = (await execa("git", ["rev-parse", "HEAD"], { cwd: person })).stdout

    const second = queueOnIssue(server, "mikka/orv-3", true)
    await started(daemon, second)
    await ended(daemon, second)
    expect(server.runs.get(second)?.completion?.report.publish).toMatchObject({ pushed: true, branch: "mikka/orv-3", commit: personTip })
    expect((await execa("git", ["--git-dir", origin, "show", "mikka/orv-3:PERSON.md"])).stdout).toBe("A follow-up made by the person.")
  })
})

describe("workspace agent policy (ADR 0028)", () => {
  it("keeps a verified run local when the workspace turned pushes off", async () => {
    const { origin, server, daemon } = await setup()
    const runId = server.queueRun(DEVICE, {
      issueId: "issue-policy", blueprint: blueprintGrant(),
      repoId: "repo",
      baseBranch: "main",
      harness: "claude_code", modelCredential: gatewayCredential("anthropic"),
      prompt: "Please SUBMIT",
      verifyCommand: "test -f NOTES.md",
      policy: sentPolicy("deny"),
    })
    await started(daemon, runId)
    expect(await ended(daemon, runId)).toMatchObject({ state: "succeeded" })
    expect(
      server.chunksFor(runId).find((c) => c.type === "data-publish"),
    ).toMatchObject({
      data: {
        pushed: false,
        note: "Push is turned off for this run",
      },
    })
    await expect(
      execa("git", ["--git-dir", origin, "rev-parse", `mikka/run-${runId}`]),
    ).rejects.toThrow()
  })

  it("commits and pushes nothing for a read-only check (ADR 0046)", async () => {
    const { origin, server, daemon } = await setup()
    const runId = server.queueRun(DEVICE, {
      issueId: "issue-check", blueprint: blueprintGrant("review"),
      repoId: "repo",
      baseBranch: "main",
      harness: "claude_code", modelCredential: gatewayCredential("anthropic"),
      prompt: "Please SUBMIT",
      verifyCommand: "test -f NOTES.md",
      kind: "acceptance",
      policy: {
        ...sentPolicy("allow"),
        readOnly: true,
      },
    })
    await started(daemon, runId)
    // The submit is verified, so a normal run would publish here.
    expect(await ended(daemon, runId)).toMatchObject({ state: "succeeded" })
    expect(server.chunksFor(runId).some((c) => c.type === "data-publish")).toBe(
      false,
    )
    await expect(
      execa("git", ["--git-dir", origin, "rev-parse", `mikka/run-${runId}`]),
    ).rejects.toThrow()
  })
})

describe("verify", () => {
  it("fails a hand-in, and commits nothing, when verify changes the worktree", async () => {
    const { server, daemon } = await setup()
    const runId = queue(
      server,
      "claude_code",
      "Please SUBMIT",
      "test -f NOTES.md && echo patched > NOTES.md",
    )
    await started(daemon, runId)
    const run = await ended(daemon, runId)
    expect(run).toMatchObject({ state: "failed", stopReason: "submitted" })
    expect(run.error).toMatch(/changed the worktree/)
    expect(server.chunksFor(runId).some((c) => c.type === "data-publish")).toBe(
      false,
    )
  })
})

describe("interjections and cancel", () => {
  it("claude: a message during the turn reaches the CLI and can lead to a hand-in", async () => {
    const { server, daemon } = await setup()
    const runId = queue(server, "claude_code", "WAIT for me")
    await started(daemon, runId)
    await waitFor(() => texts(server.chunksFor(runId)).includes("waiting"))
    await daemon.supervisor.send(runId, "now SUBMIT")
    expect(await ended(daemon, runId)).toMatchObject({ state: "succeeded" })
    expect(texts(server.chunksFor(runId))).toContain("steered: now SUBMIT")
  })

  it("claude: a hand-in read before the last turn ends keeps that turn's last words", async () => {
    const { server, daemon } = await setup()
    const runId = queue(server, "claude_code", "WAIT for me")
    await started(daemon, runId)
    await waitFor(() => texts(server.chunksFor(runId)).includes("waiting"))
    // The WAIT turn's result is read only after the next turn handed in.
    await daemon.supervisor.send(runId, "LATE: now SUBMIT")
    expect(await ended(daemon, runId)).toMatchObject({ state: "succeeded" })
    expect(texts(server.chunksFor(runId))).toMatch(/now SUBMIThanded in$/)
  })

  it("codex: a message during the turn is a turn/steer", async () => {
    const { server, daemon } = await setup()
    const runId = queue(server, "codex", "WAIT for me")
    await started(daemon, runId)
    await waitFor(() => texts(server.chunksFor(runId)).includes("on it"))
    await daemon.supervisor.send(runId, "now SUBMIT")
    expect(await ended(daemon, runId)).toMatchObject({ state: "succeeded" })
    expect(server.runs.get(runId)?.completion?.report.summary).toBe(
      "Steered and wrote NOTES.md",
    )
  })

  it.each(["claude_code", "cursor"] as const)(
    "%s: cancel stops the CLI and ends the run as cancelled",
    async (harness) => {
      const { server, daemon } = await setup()
      const runId = queue(server, harness, "HANG please")
      await started(daemon, runId)
      await waitFor(() => texts(server.chunksFor(runId)) !== "")
      const run = await daemon.supervisor.cancel(runId)
      expect(run).toMatchObject({ state: "cancelled", stopReason: "cancelled" })
    },
  )
})

// A follow-up run reopens the earlier run's session in the same worktree
// and sends only the follow-up; the brief goes to a new session only when
// that session cannot be reopened.
describe.each(["claude_code", "codex", "cursor"] as const)(
  "%s follow-up run",
  (harness) => {
    const FOLLOW_UP = "FOLLOW the person's message"
    const BRIEF = `BRIEF of the issue\n\n${FOLLOW_UP}`

    async function earlierRun(server: MemoryServer, daemon: Daemon) {
      const runId = queue(server, harness, "just chat")
      await started(daemon, runId)
      return ended(daemon, runId)
    }

    function queueFollowUp(
      server: MemoryServer,
      continuesRunId: string,
      resumeSessionId: string,
    ) {
      const prior = server.runs.get(continuesRunId)!.assignment
      return server.queueRun(DEVICE, {
        issueId: `issue-${harness}`, threadId: prior.threadId, blueprint: { ...prior.blueprint!, attemptId: crypto.randomUUID() },
        repoId: "repo",
        baseBranch: "main",
        harness, modelCredential: modelCredential(harness),
        prompt: BRIEF,
        followUp: FOLLOW_UP,
        continuesRunId,
        resumeSessionId,
        verifyCommand: "test -f NOTES.md",
      })
    }

    it("continues the earlier session with only the follow-up", async () => {
      const { server, daemon } = await setup()
      const earlier = await earlierRun(server, daemon)
      const sessionId = earlier.sessionId as string
      const runId = queueFollowUp(server, earlier.runId, sessionId)
      await started(daemon, runId)
      const run = await ended(daemon, runId)
      expect(run).toMatchObject({ sessionId, worktree: earlier.worktree })
      const shown = texts(server.chunksFor(runId))
      expect(shown).toContain(FOLLOW_UP)
      expect(shown).not.toContain("BRIEF")
      if (harness === "claude_code")
        expect(shown).toContain(`resumed ${sessionId}`)
      expect(shown).not.toContain("REPLAYED HISTORY")
    })

    it("stops without replaying the brief when the earlier session is gone", async () => {
      const { server, daemon } = await setup()
      const earlier = await earlierRun(server, daemon)
      const runId = queueFollowUp(server, earlier.runId, "gone-session")
      await started(daemon, runId)
      const run = await ended(daemon, runId)
      expect(run.state).toBe("failed")
      expect(texts(server.chunksFor(runId))).not.toContain("BRIEF")
      expect(texts(server.chunksFor(runId))).not.toContain(FOLLOW_UP)
    })
    it.skipIf(harness === "cursor")(
      "question continuation refuses a missing original session without a fresh prompt",
      async () => {
        const { server, daemon } = await setup()
        const earlier = await earlierRun(server, daemon)
        const runId = queueFollowUp(server, earlier.runId, "gone-session")
        server.runs.get(runId)!.assignment.requireSessionResume = true
        await started(daemon, runId)
        const run = await ended(daemon, runId)
        expect(run.state).toBe("failed")
        expect(texts(server.chunksFor(runId))).not.toContain("BRIEF")
        expect(texts(server.chunksFor(runId))).not.toContain(FOLLOW_UP)
      },
    )
    it.skipIf(harness === "cursor")(
      "question continuation resumes the exact original session",
      async () => {
        const { server, daemon } = await setup()
        const earlier = await earlierRun(server, daemon)
        const runId = queueFollowUp(
          server,
          earlier.runId,
          earlier.sessionId as string,
        )
        server.runs.get(runId)!.assignment.requireSessionResume = true
        await started(daemon, runId)
        const run = await ended(daemon, runId)
        expect(run.sessionId).toBe(earlier.sessionId)
        expect(texts(server.chunksFor(runId))).toContain(FOLLOW_UP)
        expect(texts(server.chunksFor(runId))).not.toContain("BRIEF")
      },
    )
  },
)

describe("resume after a daemon restart", () => {
  it.each(["claude_code", "codex"] as const)(
    "%s: uncertain question delivery fails closed without another CLI turn",
    async (harness) => {
      const { server, dataDir, daemon } = await setup()
      const runId = queue(server, harness, harness === "codex" ? "WAIT please" : "HANG please")
      await started(daemon, runId)
      await waitFor(() => texts(server.chunksFor(runId)) !== "")
      await daemon.stop()
      daemons.splice(daemons.indexOf(daemon), 1)
      const journal = new RunJournal(join(dataDir, "runs.json"))
      const entry = journal.get(runId)!
      journal.put({
        ...entry,
        assignment: {
          ...entry.assignment,
          requireSessionResume: true,
          resumeSessionId: entry.sessionId!,
          continuesRunId: "original-run",
          followUp: "NEVER REPLAY THIS ANSWER",
        },
        questionResumeState: "starting",
      })
      const before = texts(server.chunksFor(runId))
      const second = await boot(server, dataDir)
      const run = await ended(second, runId)
      expect(run.state).toBe("failed")
      expect(run.error).toContain("delivery is uncertain")
      expect(texts(server.chunksFor(runId))).toBe(before)
    },
  )

  it.each(["claude_code", "codex", "cursor"] as const)(
    "%s: a restart reopens the session only when it needs no cleared credential",
    async (harness) => {
      const { server, dataDir, daemon } = await setup()
      const runId = queue(server, harness, harness === "codex" ? "WAIT please" : "HANG please")
      await started(daemon, runId)
      const sessionId = daemon.supervisor.get(runId).sessionId
      await waitFor(() => texts(server.chunksFor(runId)) !== "")
      await daemon.stop()
      daemons.splice(daemons.indexOf(daemon), 1)

      const before = texts(server.chunksFor(runId))
      const second = await boot(server, dataDir)
      const run = await ended(second, runId)
      expect(run.sessionId).toBe(sessionId)
      if (harness !== "cursor") {
        const saved = new RunJournal(join(dataDir, "runs.json")).get(runId)!
        expect(saved.credentialWithheld).toBe(true)
        expect(saved.assignment.modelCredential).toBeUndefined()
        expect(run.state).toBe("failed")
        expect(run.error).toContain("model credential")
        expect(texts(server.chunksFor(runId))).toBe(before)
        return
      }
      // The resume message carries no hand-in: the turn just ends.
      expect(run).toMatchObject({ state: "stopped", stopReason: "turn_ended" })
      const shown = texts(server.chunksFor(runId))
      expect(shown).toContain("heard: Mikka was restarted while you were working.")
      // ACP replays history on load; it must not be shown twice.
      expect(shown).not.toContain("REPLAYED HISTORY")
    },
  )

  it.each(["claude_code", "cursor"] as const)("%s: a saved hand-in cannot bypass a cleared credential on restart", async harness => {
    const { server, dataDir, daemon } = await setup()
    const runId = queue(server, harness, "HANG please")
    await started(daemon, runId)
    await waitFor(() => texts(server.chunksFor(runId)) !== "")
    const { worktree, sessionId } = daemon.supervisor.get(runId)
    await daemon.stop()
    daemons.splice(daemons.indexOf(daemon), 1)
    const before = texts(server.chunksFor(runId))
    // What the MCP tool would have written just before the daemon died.
    writeFileSync(join(worktree as string, "NOTES.md"), "notes\n")
    writeFileSync(
      join(dataDir, "adapters", "runs", runId, "handoff.json"),
      JSON.stringify({ kind: "submit", summary: "Done before the crash" }),
    )

    const second = await boot(server, dataDir, { ...BINARIES, [harness]: join(dataDir, "no-such-cli") })
    const run = await ended(second, runId)
    if (harness === "claude_code") {
      expect(run.state).toBe("failed")
      expect(run.error).toContain("model credential")
    } else {
      expect(run).toMatchObject({ state: "succeeded", stopReason: "submitted" })
      expect(server.runs.get(runId)?.completion?.report.summary).toBe("Done before the crash")
    }
    expect(run.sessionId).toBe(sessionId)
    expect(texts(server.chunksFor(runId))).toBe(before)
  })
})
