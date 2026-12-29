import { expect, it, vi } from "vitest"
import { defaultRunPolicy, readOnlyRunPolicy } from "@mikka/protocol/agent-policy"
import * as fixedChecks from "./check"
import type { RunAssignment } from "../server-link"
import { baseReport, finishRun, verifyAndPublish, type PublicationDeps } from "./publication"
import type { JournalEntry } from "./journal"

const runAssignment: RunAssignment = {
  runId: "run",
  deviceId: "device",
  repoId: "repo",
  issueId: "issue",
  prompt: "Verify the delivery",
  harness: "mock",
}

function publicationContext(assignment: RunAssignment, signal = new AbortController().signal) {
  return {
    deps: {
      adapterStateDir: "/fixture/adapters",
      journal: { get: () => undefined, update: vi.fn() },
      worktrees: { changedFiles: async () => ["package.json"] },
    },
    runId: assignment.runId,
    assignment,
    repo: { repoId: "repo", name: "fixture", path: "/repo" },
    worktree: "/worktree",
    signal,
    assertLive: () => signal.throwIfAborted(),
    active: { cancelRequested: false },
    isStopping: () => false,
    logPublishError: vi.fn(),
    emitPublish: vi.fn(),
  }
}

const repositorySelection = {
  repository: "example/correct", reason: "The README identifies a different repository.",
  observedRemote: null, observedHead: "a".repeat(40),
}
const issue = { key: "one", title: "First issue", criteria: [{ body: "It works" }] }
const plan = {
  specId: "10000000-0000-4000-8000-000000000001",
  spec: { title: "Plan", sections: [{ heading: "Goals", items: ["Ship it"] }] },
  split: { issues: [issue] },
}

it("admits plans and repository changes only for the assigned work and stop", async () => {
  const report = { kind: "blocked", summary: "Still useful", plan, repositorySelection }
  const blocked = { type: "exit", outcome: "failed", stopReason: "blocked", report } as const
  const implement = { ...runAssignment, kind: "implement" } as const
  const ordinary = { ...baseReport("Still useful"), filesChanged: ["package.json"] }
  const acceptance = { ...runAssignment, kind: "acceptance" } as const
  expect((await verifyAndPublish(publicationContext(acceptance), blocked))?.report).toEqual(ordinary)
  expect((await verifyAndPublish(publicationContext(implement), {
    type: "exit", outcome: "succeeded", stopReason: "submitted", report,
  }))?.report).toEqual(ordinary)
  expect((await verifyAndPublish(publicationContext(implement), blocked))?.report).toEqual({ ...ordinary, repositorySelection })
  expect((await verifyAndPublish(publicationContext(implement), {
    ...blocked, report: { ...report, repositorySelection: { ...repositorySelection, observedHead: "invalid" } },
  }))?.report).toEqual(ordinary)
})

it("keeps valid siblings when an adapter sends a broken plan or malformed fields", async () => {
  const result = await verifyAndPublish(publicationContext({ ...runAssignment, kind: "plan" }), {
    type: "exit", outcome: "succeeded", stopReason: "submitted", report: {
      summary: "Partial notes", awaitingCi: "-".repeat(36), openQuestions: ["Valid", null],
      plan: { ...plan, split: { issues: [{ ...issue, blockedBy: ["unknown"] }] } },
      question: { question: "Missing ID" }, blockedOn: { secret: "private" }, reviewVerdict: "invented",
      verificationCommand: { command: "do not run", basis: "  " }, verify: { status: "passed" },
      sourceCommit: "f".repeat(40), publish: { pushed: true }, filesChanged: ["invented"],
    },
  })
  expect(result?.report).toEqual({ ...baseReport("Partial notes"), filesChanged: ["package.json"] })
})

it("keeps only admitted report fields when cancellation interrupts collection", async () => {
  const controller = new AbortController()
  const context = publicationContext({ ...runAssignment, kind: "fix" }, controller.signal)
  context.deps.worktrees.changedFiles = async () => {
    context.active.cancelRequested = true
    controller.abort()
    return []
  }
  const result = await verifyAndPublish(context, {
    type: "exit", outcome: "succeeded", stopReason: "submitted", report: {
      summary: "Stopped", awaitingCi: { private: true }, repositorySelection, plan,
      verify: { status: "passed" }, failureDetails: { private: true }, safePoint: { session: "exited" },
    },
  })
  expect(result?.stopReason).toBe("cancelled")
  expect(result?.report).toEqual(baseReport("Stopped"))
})

it("bounds text and salvages the first 200 valid criteria, skipping malformed entries", async () => {
  const long = "x".repeat(10_001)
  const result = await verifyAndPublish(publicationContext(runAssignment), {
    type: "exit", outcome: "succeeded", stopReason: "submitted", report: {
      summary: long, openQuestions: Array(51).fill(long), nextStep: long, blockedOn: long,
      previewDatabaseBranch: "  " + long, verificationCommand: { command: long, basis: long },
      criteria: [
        null, { passed: true }, { text: "No reason", passed: false, status: "unverified" },
        { text: long, passed: false, evidence: long, exitCode: 0, private: true },
        ...Array.from({ length: 200 }, (_, i) => ({ text: String(i), passed: true })),
      ],
    },
  })
  const report = result!.report
  expect(report.summary).toHaveLength(10_000)
  expect(report.openQuestions).toEqual(Array(50).fill("x".repeat(2_000)))
  expect(report.nextStep).toHaveLength(2_000)
  expect(report.blockedOn).toHaveLength(500)
  expect(report.previewDatabaseBranch).toEqual("x".repeat(500))
  expect(report).not.toHaveProperty("verificationCommand")
  expect(report.criteria).toHaveLength(200)
  expect(report.criteria?.[0]).toEqual({ text: "x".repeat(2_000), passed: false, evidence: "x".repeat(10_000) })
  expect(report.criteria?.at(-1)?.text).toBe("198")
})

it("reports the pinned review despite a stale setting or model command proposal", async () => {
  const sha = "c".repeat(40)
  const fixed = vi.spyOn(fixedChecks, "fixedCheckSnapshot").mockResolvedValue({ sha, tree: "fixed-tree" })
  try {
    const assignment: RunAssignment = {
      ...runAssignment, kind: "acceptance", policy: readOnlyRunPolicy(defaultRunPolicy()), baseBranch: sha,
      factoryCheck: { stage: "review", inferCommand: false, reportOnly: true }, verifyCommand: "stale",
    }
    const context = publicationContext(assignment)
    const verify = vi.fn(), snapshot = vi.fn(), publish = vi.fn()
    const result = await verifyAndPublish({
      ...context, deps: { ...context.deps, verify, publisher: { snapshot, publish } },
    }, {
      type: "exit", outcome: "succeeded", stopReason: "submitted",
      report: { reviewVerdict: "passed", verificationCommand: { command: "npm test", basis: "project script" } },
    })
    expect(fixed).toHaveBeenCalledExactlyOnceWith("/repo", "/worktree", sha, context.signal)
    expect(result?.report).toMatchObject({
      verify: { status: "not_run" }, check: { sha, readOnly: true }, reviewVerdict: "passed",
    })
    expect(result?.report).not.toHaveProperty("verificationCommand")
    expect(verify).not.toHaveBeenCalled()
    expect(snapshot).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
  } finally { fixed.mockRestore() }
})

it.each([true, false])("runs only the host's ordinary command (configured: %s)", async configured => {
  const assignment: RunAssignment = { ...runAssignment, kind: 'implement', ...(configured ? { verifyCommand: 'host-check' } : {}) }
  const verify = vi.fn<NonNullable<PublicationDeps["verify"]>>(async () => ({
    exitCode: 0, signal: null, timedOut: false, output: "checks passed",
  }))
  const publish = vi.fn<NonNullable<PublicationDeps["publisher"]>["publish"]>(async () => ({
    branch: "mikka/issue", commit: "a".repeat(40), pushed: false, remote: null,
  }))
  const snapshot = vi.fn(async () => "verified-tree")
  const context = publicationContext(assignment)
  const result = await verifyAndPublish({
    ...context, deps: { ...context.deps, verify, publisher: { snapshot, publish } },
  }, {
    type: "exit",
    outcome: "succeeded",
    stopReason: "submitted",
    report: { verificationCommand: { command: "pnpm test", basis: "package.json test script" } },
  })

  expect(result?.report).not.toHaveProperty("verificationCommand")
  expect(snapshot).toHaveBeenCalledTimes(configured ? 2 : 0)
  if (configured) {
    expect(verify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: "host-check" }))
    expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tree: "verified-tree" }))
    expect(result?.report).toMatchObject({
      filesChanged: ["package.json"],
      verify: { status: "passed", command: "host-check", exitCode: 0 },
      publish: { commit: "a".repeat(40) },
    })
  } else {
    expect(verify).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
    expect(result?.report.verify).toEqual({ status: "not_run" })
  }
})

it("completes a late cancellation with the journal's source commit, not the agent's", () => {
  const journalEntry: JournalEntry = {
    assignment: runAssignment,
    state: "finishing",
    sessionId: "session",
    worktree: "/worktree",
    baseCommit: "a".repeat(40),
    lastSeq: 0,
    error: null,
    updatedAt: new Date(0).toISOString(),
  }
  const setState = vi.fn()
  const complete = vi.fn()
  finishRun({
    runId: runAssignment.runId,
    entry: journalEntry,
    active: { cancelRequested: true, session: null },
    closeOutput: vi.fn(),
    setState,
    complete,
  }, "submitted", undefined, { ...baseReport(), sourceCommit: "b".repeat(40) })

  expect(setState).toHaveBeenCalledExactlyOnceWith("cancelled", { stopReason: "cancelled" })
  expect(complete).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    stopReason: "cancelled",
    report: expect.objectContaining({ sourceCommit: journalEntry.baseCommit }),
  }))
})
