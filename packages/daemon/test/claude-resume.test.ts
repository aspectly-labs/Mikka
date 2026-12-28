// Native CLI transport with a protocol fixture; no daemon, socket or provider.
import { randomUUID } from "node:crypto"
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { afterEach, expect, it } from "vitest"

import { ClaudeAdapter } from "../src/adapters/claude"
import type { AgentEvent, AgentSession, StartOptions } from "../src/adapters/types"
import { ToolApprovalGate } from "../src/agents/tool-approval"
import { buildChildEnv } from "../src/env"
import { createLogger } from "../src/log"
import { cleanupTempDirs, makeRepo, tempDir } from "./helpers"

afterEach(cleanupTempDirs)

it("starts a native read-only Claude Plan and finishes without entering execution mode", async () => {
  const runId = "claude-native-plan"
  const binary = resolve(import.meta.dirname, "fakes/fake-claude.mjs")
  chmodSync(binary, 0o755)
  const adapter = new ClaudeAdapter({ stateDir: tempDir(), binary })
  const prompt = "PERMISSION_MODE_TEST"
  const session = await adapter.start({
    runId, cwd: await makeRepo(), prompt, planTask: prompt,
    toolApproval: new ToolApprovalGate(runId, { isLive: () => true }),
    env: buildChildEnv(), log: createLogger({ level: "silent" }),
  })
  try {
    const events: AgentEvent[] = []
    for await (const event of session.events()) events.push(event)
    const output = events.flatMap(event => event.type === "chunk" && event.chunk.type === "text-delta" ? [event.chunk.delta] : []).join("")
    expect(JSON.parse(output)).toMatchObject({ permissionMode: "plan", skipPermissions: false })
    expect(events.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded", stopReason: "plan_finished" })
  } finally {
    await session.detach?.()
  }
})

it("publishes a native Claude Plan question on the existing answer path", async () => {
  const runId = "claude-native-plan-question"
  const binary = resolve(import.meta.dirname, "fakes/fake-claude.mjs")
  chmodSync(binary, 0o755)
  const adapter = new ClaudeAdapter({ stateDir: tempDir(), binary })
  const prompt = "PLAN_QUESTION_TEST"
  const session = await adapter.start({
    runId, cwd: await makeRepo(), prompt, planTask: prompt, canAskPlanQuestion: true,
    toolApproval: new ToolApprovalGate(runId, { isLive: () => true }),
    env: buildChildEnv(), log: createLogger({ level: "silent" }),
  })
  try {
    const events: AgentEvent[] = []
    for await (const event of session.events()) events.push(event)
    expect(events.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded", stopReason: "asked_human", report: {
      question: { kind: "decision", question: "Which target should the plan use?", options: ["Existing target", "New target"] },
    } })
  } finally {
    await session.detach?.()
  }
})

it("refuses a Claude Plan when the native CLI is too old to advertise the verified mode", async () => {
  const runId = "claude-old-plan-cli"
  const binary = resolve(import.meta.dirname, "fakes/fake-claude.mjs")
  chmodSync(binary, 0o755)
  const adapter = new ClaudeAdapter({ stateDir: tempDir(), binary })
  const prompt = "Plan the fixture change"
  const session = await adapter.start({
    runId, cwd: await makeRepo(), prompt, planTask: prompt,
    toolApproval: new ToolApprovalGate(runId, { isLive: () => true }),
    env: { ...buildChildEnv(), FAKE_CLAUDE_NATIVE_VERSION: "2.1.0" }, log: createLogger({ level: "silent" }),
  })
  try {
    const events: AgentEvent[] = []
    for await (const event of session.events()) events.push(event)
    expect(events.at(-1)).toMatchObject({ type: "exit", outcome: "failed" })
    expect(events.some(event => event.type === "chunk" && event.chunk.type === "text-delta")).toBe(false)
  } finally {
    await session.detach?.()
  }
})

it("refuses Plan in an original Claude session whose native Goal is still active", async () => {
  const stateDir = tempDir()
  const originalRunId = "goal-run"
  const runId = "plan-run"
  const sessionId = randomUUID()
  const project = join(stateDir, "runs", originalRunId, "native-home", ".claude", "projects", "fixture")
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, sessionId + ".jsonl"), JSON.stringify({
    type: "attachment", attachment: { type: "goal_status", met: false, sentinel: true },
  }) + "\n")
  const binary = resolve(import.meta.dirname, "fakes/fake-claude.mjs")
  const adapter = new ClaudeAdapter({ stateDir, binary })
  const gate = new ToolApprovalGate(runId, { isLive: () => true })
  await expect(adapter.start({
    runId, cwd: await makeRepo(), prompt: "Plan the fixture", planTask: "Plan the fixture",
    continueSession: { runId: originalRunId, sessionId, message: "Plan the fixture" },
    toolApproval: gate, env: buildChildEnv(), log: createLogger({ level: "silent" }),
  })).rejects.toThrow("Clear the active Claude Code Goal before starting Plan mode")
  expect(gate.revoked).toBe(true)
})

async function missingSession() {
  const runId = "claude-missing-session"
  const binary = resolve(import.meta.dirname, "fakes/fake-claude.mjs")
  chmodSync(binary, 0o755)
  let liveChecks = 0
  const gate = new ToolApprovalGate(runId, { isLive: () => { liveChecks++; return true } })
  const adapter = new ClaudeAdapter({ stateDir: tempDir(), binary })
  const options: StartOptions = {
    runId, cwd: await makeRepo(), prompt: "BRIEF with the follow-up",
    continueSession: { runId: "earlier-run", sessionId: "gone-session", message: "FOLLOW_UP_ONLY" },
    toolApproval: gate, env: buildChildEnv(), log: createLogger({ level: "silent" }),
  }
  return { adapter, options, gate, liveChecks: () => liveChecks }
}

it("ends a blocked Claude continuation once without accepting any more prompts", async () => {
  const { adapter, options, gate } = await missingSession()
  const sessionId = randomUUID()
  const session = await adapter.start({
    ...options,
    continueSession: { runId: "earlier-run", sessionId, message: "/login", followUpControl: { kind: "slash", name: "login" } },
  })
  const events: AgentEvent[] = []
  for await (const event of session.events()) events.push(event)
  expect(session.sessionId).toBe(sessionId)
  expect(events).toContainEqual(expect.objectContaining({ chunk: expect.objectContaining({
    type: "data-system-event", data: expect.objectContaining({ kind: "command_blocked", command: "login" }),
  }) }))
  expect(events.filter(event => event.type === "exit")).toEqual([{ type: "exit", outcome: "succeeded" }])
  expect(gate.revoked).toBe(true)
  await expect(session.send("late input")).rejects.toThrow("already ended")
  await expect(session.compact?.()).rejects.toThrow("already ended")
})

it("rechecks the same live gate before replacing a missing Claude session with the full brief", async () => {
  const fixture = await missingSession()
  let session: AgentSession | undefined
  try {
    session = await fixture.adapter.start(fixture.options)
    const events: AgentEvent[] = []
    for await (const event of session.events()) events.push(event)
    const output = events.flatMap(event => event.type === "chunk" && event.chunk.type === "text-delta" ? [event.chunk.delta] : []).join("")
    expect(session.sessionId).not.toBe("gone-session")
    expect(output).toContain("BRIEF with the follow-up")
    expect(output).not.toContain("FOLLOW_UP_ONLY")
    expect(events.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded" })
    expect(fixture.liveChecks()).toBe(2)
    expect(fixture.gate.revoked).toBe(true)
  } finally {
    await session?.detach?.()
  }
})

it("revokes the gate and refuses a fresh session when the missing Claude session is required", async () => {
  const fixture = await missingSession()
  await expect(fixture.adapter.start({ ...fixture.options, requireSessionResume: true }))
    .rejects.toThrow("Original Claude question session is unavailable; refusing a fresh session")
  expect(fixture.liveChecks()).toBe(1)
  expect(fixture.gate.revoked).toBe(true)
})

it("keeps a native Goal control on the original Claude session when that session is unavailable", async () => {
  const fixture = await missingSession()
  await expect(fixture.adapter.start({
    ...fixture.options,
    continueSession: {
      ...fixture.options.continueSession!,
      followUpControl: { kind: "slash", name: "goal", args: "clear" },
    },
  })).rejects.toThrow("Original Claude session is unavailable for Goal")
  expect(fixture.liveChecks()).toBe(1)
  expect(fixture.gate.revoked).toBe(true)
})
