// Native CLI transport with a protocol fixture; no daemon, socket or provider.
import { randomUUID } from "node:crypto"
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { afterEach, expect, it } from "vitest"

import { ClaudeAdapter } from "../src/adapters/claude"
import type { AgentEvent, StartOptions } from "../src/adapters/types"
import { ToolApprovalGate } from "../src/agents/tool-approval"
import { buildChildEnv } from "../src/env"
import { createLogger } from "../src/log"
import { cleanupTempDirs, makeRepo, tempDir } from "./helpers"

afterEach(cleanupTempDirs)

it.each(['plan', 'task', 'spec'])('only native /plan omits Claude task delivery instructions (%s)', async scenario => {
  const runId = 'claude-instructions-' + scenario
  const adapter = new ClaudeAdapter({ stateDir: tempDir(), binary: resolve(import.meta.dirname, 'fakes/fake-claude.mjs') })
  const prompt = 'INSPECT_PLAN_INSTRUCTIONS'
  const plan = scenario === 'plan'
  const session = await adapter.start({
    runId, cwd: await makeRepo(), prompt, nativeInput: true,
    kind: scenario === 'spec' ? 'plan' : 'implement', planTask: scenario === 'plan' ? prompt : undefined,
    github: { endpoint: 'https://example.test/token', repository: 'fixture/repo', branch: 'delivery', issueId: 'issue' },
    githubEnvironment: {}, toolApproval: new ToolApprovalGate(runId, { isLive: () => true }),
    env: buildChildEnv(), log: createLogger({ level: 'silent' }),
  })
  let output = ''
  for await (const event of session.events()) if (event.type === 'chunk' && event.chunk.type === 'text-delta') output += event.chunk.delta
  const result = JSON.parse(output)
  expect(result.permissionMode).toBe(plan ? 'plan' : 'bypassPermissions')
  expect(result.mikka).toBe(!plan)
  if (plan) {
    expect(result.plan).toContain('read-only')
    expect(result.instructions).not.toMatch(/submit|report_blocked|pull request|push HEAD|full access|Network access is open/)
  } else {
    expect(result.instructions).toContain('submit')
    expect(result.instructions).toContain(scenario === 'spec' ? 'split.issues' : 'push HEAD to delivery')
  }
})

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

it.each(["plan", "default", "revoked", "cancelled"])("returns Claude answers to the original AskUserQuestion callback (%s)", async scenario => {
  const runId = "claude-native-plan-question"
  const binary = resolve(import.meta.dirname, "fakes/fake-claude.mjs")
  const adapter = new ClaudeAdapter({ stateDir: tempDir(), binary })
  const prompt = "PLAN_QUESTION_TEST"
  let live = true
  const session = await adapter.start({
    runId, cwd: await makeRepo(), prompt, planTask: scenario === "plan" ? prompt : undefined, nativeInput: true,
    toolApproval: new ToolApprovalGate(runId, { isLive: () => live }),
    env: buildChildEnv(), log: createLogger({ level: "silent" }),
  })
  const answer = { method: "AskUserQuestion" as const, requestId: "plan-question", answers: {
    "Which target should the plan use?": "Custom target", "Which checks?": "Unit, Build",
  } }
  try {
    const events: AgentEvent[] = []
    let pending
    for await (const event of session.events()) {
      events.push(event)
      if (event.type === "input_resolved" && scenario === "cancelled") {
        expect(event.requestId).toBe(answer.requestId)
        expect(pending?.reply(answer)).toBe(false)
        await session.cancel()
      }
      if (event.type !== "input") continue
      pending = event.pending
      expect(pending.request).toMatchObject({ method: answer.method, requestId: answer.requestId, params: { questions: [
        { question: "Which target should the plan use?", header: "Target", multiSelect: false,
          options: [{ label: "Existing target", description: "Keep the current target", preview: "Preview" }, { label: "New target" }] },
        { question: "Which checks?", header: "Checks", multiSelect: true },
      ] } })
      if (scenario === "cancelled") await session.send("CANCEL_QUESTION_TEST")
      else {
        expect(pending.reply({ ...answer, answers: { "Which checks?": "Unit" } })).toBe(false)
        if (scenario === "revoked") live = false
        expect(pending.reply(answer)).toBe(true)
      }
    }
    expect(pending?.reply(answer)).toBe(false)
    expect(events.filter(event => event.type === "input_resolved")).toHaveLength(1)
    if (scenario === "cancelled") {
      expect(events.at(-1)).toMatchObject({ type: "exit", outcome: "cancelled" })
      return
    }
    expect(events.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded", ...(scenario === "plan" && { stopReason: "plan_finished" }) })
    const output = events.flatMap(event => event.type === "chunk" && event.chunk.type === "text-delta" ? [event.chunk.delta] : []).join("")
    expect(JSON.parse(output)).toMatchObject({
      sessionId: session.sessionId, permissionMode: scenario === "plan" ? "plan" : "bypassPermissions",
      reply: scenario === "revoked" ? { behavior: "deny" }
        : { behavior: "allow", updatedInput: { ...pending?.request.params, answers: answer.answers } },
    })
  } finally { await session.detach?.() }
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

it.each(['turn', 'question', 'plan'])('ends a missing Claude session without replaying the brief (%s)', async mode => {
  const fixture = await missingSession()
  await expect(fixture.adapter.start({
    ...fixture.options,
    requireSessionResume: mode === 'question',
    continueSession: {
      ...fixture.options.continueSession!,
      followUpControl: mode === 'plan' ? { kind: 'plan', task: 'Delta' } : undefined,
    },
  })).rejects.toThrow("Original Claude session is unavailable")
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
