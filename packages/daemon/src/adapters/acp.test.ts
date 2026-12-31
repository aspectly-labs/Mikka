import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { afterEach, describe, test } from "vitest"
import type { SessionUpdate } from "@agentclientprotocol/sdk"
import { cleanupTempDirs, makeRepo, tempDir } from "../../test/helpers"
import { runPaths } from "../agents/run-context"
import { buildChildEnv } from "../env"
import { createLogger } from "../log"
import { CursorAdapter, cursorAcpArgv } from "./cursor"
import type { AgentEvent, AgentSession, ExitEvent } from "./types"

afterEach(cleanupTempDirs)

describe("cursorAcpArgv (Grok Build & legacy Cursor)", () => {
  test("uses `grok agent stdio` for Grok Build CLI", () => {
    assert.deepEqual(cursorAcpArgv("grok"), ["grok", "agent", "stdio"])
    assert.deepEqual(cursorAcpArgv("/opt/homebrew/bin/grok", "grok-4"), [
      "/opt/homebrew/bin/grok",
      "agent",
      "stdio",
      "--model",
      "grok-4",
    ])
    assert.deepEqual(cursorAcpArgv("C:\\Tools\\grok.exe"), [
      "C:\\Tools\\grok.exe",
      "agent",
      "stdio",
    ])
  })

  test("uses `--sandbox disabled acp` for legacy agent / cursor-agent CLI", () => {
    assert.deepEqual(cursorAcpArgv(), ["agent", "--sandbox", "disabled", "acp"])
    assert.deepEqual(cursorAcpArgv("cursor-agent", "sonnet"), [
      "cursor-agent",
      "--sandbox",
      "disabled",
      "--model",
      "sonnet",
      "acp",
    ])
    assert.deepEqual(cursorAcpArgv("/usr/local/bin/agent"), [
      "/usr/local/bin/agent",
      "--sandbox",
      "disabled",
      "acp",
    ])
  })
})

async function fixture() {
  const stateDir = tempDir()
  const adapter = new CursorAdapter({
    stateDir, binary: resolve(import.meta.dirname, "../../test/fakes/fake-acp.mjs"),
  })
  const options = {
    runId: "cursor-contract", cwd: await makeRepo(), env: buildChildEnv(),
    log: createLogger({ level: "silent" }),
  }
  const { runDir, pidFile } = runPaths(stateDir, options.runId)
  const received = (id: string) => readFileSync(resolve(runDir, "cursor-home", "chats", id), "utf8")
  return { adapter, options, pidFile, received }
}

async function collect(session: AgentSession, outcome: ExitEvent["outcome"] = "succeeded", progress = 0) {
  const events: AgentEvent[] = []
  for await (const event of session.events()) events.push(event)
  assert.deepEqual(events.filter(e => e.type === "exit").map(e => e.outcome), [outcome])
  assert.equal(events.at(-1)?.type, "exit")
  assert.equal(events.filter(e => e.type === "progress").length, progress)
  return events.flatMap(e => e.type === "chunk" ? [e.chunk] : [])
}

async function exchange(script: {
  updates?: SessionUpdate[]
  permissions?: { command: string; kinds: string[] }[]
  foreign?: boolean
}, progress = 0) {
  const { adapter, options } = await fixture()
  const session = await adapter.start({ ...options, prompt: "ACP_CONTRACT " + JSON.stringify(script) })
  return collect(session, "succeeded", progress)
}

test("foreign ACP activity cannot produce chunks, keep a run alive or authorize a tool", async () => {
  const chunks = await exchange({
    foreign: true,
    updates: [
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "other chat" } },
      { sessionUpdate: "tool_call_update", toolCallId: "other", status: "in_progress" },
    ],
    permissions: [{ command: "touch NOTES.md", kinds: ["allow_always"] }],
  })
  assert.deepEqual(chunks, [
    { type: "text-start", id: "cursor-1" },
    { type: "text-delta", id: "cursor-1", delta: '[{"outcome":"cancelled"}]' },
    { type: "text-end", id: "cursor-1" },
  ])
})

test("queued prompts run in order with one usage report per turn and instructions only on the first", async () => {
  const { adapter, options, pidFile } = await fixture()
  const session = await adapter.start({ ...options, prompt: "first sentinel" })
  await session.send("second")
  await session.send("third")
  const chunks = await collect(session)
  const heard = chunks.flatMap(c => c.type === "text-delta" && c.delta.startsWith("heard: ") ? [c.delta] : [])
  assert.match(heard[0], /^heard: .*Rules for this run:.*\nfirst sentinel $/s)
  assert.deepEqual(heard.slice(1), ["heard: second ", "heard: third "])
  assert.deepEqual(chunks.filter(c => c.type === "data-usage"), Array(3).fill({
    type: "data-usage", data: { inputTokens: 20, outputTokens: 10, costUsd: null, source: "cursor acp prompt usage" },
  }))
  assert.equal(existsSync(pidFile), false)
  await assert.rejects(session.send("late"), /already ended/)
})

test("ACP keeps resume and queued message blocks local to each prompt", async () => {
  const { adapter, options } = await fixture()
  const initial = await adapter.start({ ...options, prompt: "original" })
  await collect(initial)
  const message = 'ACP_CONTRACT {"echoPrompt":true}'
  const session = await adapter.start({
    ...options, runId: "next", prompt: "do not replay", inputContext: [{ kind: "task", text: "earlier" }],
    continueSession: { runId: options.runId, sessionId: initial.sessionId, message, inputContext: [{ kind: "evidence", text: "reference" }] },
    requireSessionResume: true,
  })
  const text = '  /compact\n' + message
  await session.send(text, { inputContext: [{ kind: "evidence", text: "live source" }] })
  const chunks = await collect(session)
  const prompts = chunks.flatMap(chunk => chunk.type === "text-delta" ? [JSON.parse(chunk.delta)] : [])
  assert.deepEqual(prompts, [["reference", message], ["live source", text]].map(turn => turn.map(text => ({ type: "text", text }))))
})

test.each(["cancelled", "refusal"])("agent %s stops before queued work", async stopReason => {
  const { adapter, options } = await fixture()
  const session = await adapter.start({ ...options, prompt: "ACP_CONTRACT " + JSON.stringify({ stopReason }) })
  await session.send("must not run")
  assert.deepEqual(await collect(session, stopReason === "cancelled" ? "cancelled" : "failed"), [])
})

test.each(["HANG", "HANG IGNORE_CANCEL"])("cancel reaches the CLI once and blocks queued and late work for %s", async prompt => {
  const { adapter, options, pidFile, received } = await fixture()
  const session = await adapter.start({ ...options, prompt })
  await session.send("must not run")
  const events: AgentEvent[] = []
  for await (const event of session.events()) {
    if (event.type !== "chunk" || event.chunk.type !== "text-delta") events.push(event)
    if (event.type === "chunk" && event.chunk.type === "text-start") {
      const stopped = session.cancel()
      await assert.rejects(session.send("late"), /already ended/)
      await Promise.all([stopped, session.cancel(), session.detach?.()])
    }
  }
  const usage = {
    type: "data-usage", data: { inputTokens: 14, outputTokens: 3, costUsd: null, source: "cursor acp prompt usage" },
  }
  assert.deepEqual(events, [
    { type: "chunk", chunk: { type: "text-start", id: "cursor-1" } },
    { type: "chunk", chunk: { type: "text-end", id: "cursor-1" } },
    ...(prompt === "HANG" ? [{ type: "chunk", chunk: usage }] : []),
    { type: "exit", outcome: "cancelled" },
  ])
  assert.equal(received(session.sessionId), "prompt\ncancel\n")
  assert.equal(existsSync(pidFile), false)
})

test("a crashed CLI closes its open text part and exits once", async () => {
  const { adapter, options, pidFile } = await fixture()
  const session = await adapter.start({ ...options, prompt: "ACP_CRASH" })
  const chunks = await collect(session, "failed")
  assert.deepEqual(chunks.at(-1), { type: "text-end", id: "cursor-1" })
  assert.equal(existsSync(pidFile), false)
})

test("a restart or continuation cannot replace missing history with a fresh prompt", async () => {
  const { adapter, options, pidFile } = await fixture()
  await assert.rejects(adapter.resume("gone", options), /Could not start the Cursor agent/)
  assert.equal(existsSync(pidFile), false)
  for (const requireSessionResume of [false, true]) {
    await assert.rejects(adapter.start({
      ...options, prompt: "must not replay", requireSessionResume,
      continueSession: { runId: "earlier", sessionId: "gone", message: "must not send" },
    }), /Could not start the Cursor agent/)
    assert.equal(existsSync(pidFile), false)
  }
})

test("the SDK answers Cursor permissions in option order of preference, including Git commands", async () => {
  const commands = ["npm install zod", "npm test", "touch NOTES.md", "git push", "env git push origin HEAD", "git push https://github.com/o/r.git HEAD:refs/heads/mikka/x"]
  const chunks = await exchange({ permissions: [
    { command: "test", kinds: ["allow_once", "allow_always"] },
    { command: "test", kinds: ["reject_once"] },
    { command: "test", kinds: [] },
    ...commands.map(command => ({ command, kinds: ["reject_once", "allow_once"] })),
  ] })
  const text = chunks.flatMap(chunk => chunk.type === "text-delta" ? [chunk.delta] : []).join("")
  assert.deepEqual(JSON.parse(text), [
    { outcome: "selected", optionId: "allow_always" },
    { outcome: "selected", optionId: "reject_once" },
    { outcome: "cancelled" },
    ...commands.map(() => ({ outcome: "selected", optionId: "allow_once" })),
  ])
})

test("coalesces ACP text and reasoning and streams tools and plans through Cursor", async () => {
  const chunks = await exchange({ updates: [
    {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Thinking " },
    },
    {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "hard" },
    },
    {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Done." },
    },
    {
      sessionUpdate: "tool_call",
      toolCallId: "tc-1",
      kind: "execute",
      title: "Run tests",
      rawInput: { cmd: "pnpm test" },
    },
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-1",
      status: "in_progress",
    },
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-1",
      status: "completed",
      rawOutput: "all passed",
    },
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-2",
      status: "failed",
      content: [
        { type: "content", content: { type: "text", text: "exit 1" } },
      ],
    },
    {
      sessionUpdate: "plan",
      entries: [
        { content: "Step 1", status: "completed", priority: "high" },
        { content: "Step 2", status: "in_progress", priority: "medium" },
      ],
    },
  ] }, 1)

  assert.deepEqual(chunks, [
    { type: "reasoning-start", id: "cursor-1" },
    { type: "reasoning-delta", id: "cursor-1", delta: "Thinking " },
    { type: "reasoning-delta", id: "cursor-1", delta: "hard" },
    { type: "reasoning-end", id: "cursor-1" },
    { type: "text-start", id: "cursor-2" },
    { type: "text-delta", id: "cursor-2", delta: "Done." },
    { type: "text-end", id: "cursor-2" },
    {
      type: "tool-input-available",
      toolCallId: "tc-1",
      toolName: "execute",
      title: "Run tests",
      input: { cmd: "pnpm test" },
    },
    {
      type: "tool-output-available",
      toolCallId: "tc-1",
      output: "all passed",
    },
    {
      type: "tool-output-error",
      toolCallId: "tc-2",
      errorText: "exit 1",
    },
    {
      type: "tool-input-available",
      toolCallId: "cursor-plan-1",
      toolName: "update_plan",
      input: {
        plan: [
          { step: "Step 1", status: "completed" },
          { step: "Step 2", status: "in_progress" },
        ],
      },
    },
    {
      type: "tool-output-available",
      toolCallId: "cursor-plan-1",
      output: "Plan updated",
    },
  ])
})

test("streams live preliminary tool output on ACP in_progress updates with 4KB cap and secret masking", async () => {
  const { adapter, options } = await fixture()
  const secret = "sk_live_cursor_secret_987654"
  const burst = `${"z".repeat(4500)}token=${secret}\n`
  const session = await adapter.start({
    ...options,
    modelCredential: { kind: "provider", protocol: "openai", baseUrl: "https://api.example/v1", key: secret },
    prompt: "ACP_CONTRACT " + JSON.stringify({
      updates: [
        {
          sessionUpdate: "tool_call",
          toolCallId: "tc-stream",
          kind: "execute",
          title: "Stream build",
          rawInput: { cmd: "pnpm build" },
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-stream",
          status: "in_progress",
          rawOutput: burst,
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-stream",
          status: "completed",
          rawOutput: { exitCode: 0, output: "done" },
        },
      ],
    }),
  })
  const chunks = await collect(session, "succeeded", 1)
  const preliminary = chunks.find(
    (c) => c.type === "tool-output-available" && c.toolCallId === "tc-stream" && c.preliminary === true,
  ) as { output?: string; outputTruncated?: boolean } | undefined
  assert.ok(preliminary, "expected preliminary tool-output-available chunk")
  assert.equal(preliminary.outputTruncated, true)
  assert.equal(preliminary.output?.length, 4096)
  assert.ok(preliminary.output?.includes("token=[secret:MODEL_API_KEY]\n"))
  assert.ok(!JSON.stringify(chunks).includes(secret))
  const final = chunks.find(
    (c) => c.type === "tool-output-available" && c.toolCallId === "tc-stream" && !c.preliminary,
  )
  assert.deepEqual(final, {
    type: "tool-output-available",
    toolCallId: "tc-stream",
    output: { exitCode: 0, output: "done" },
  })
})

test("masks secrets straddling index len-4000 in ACP content and rejects unstarted or post-completion preliminary updates", async () => {
  const { adapter, options } = await fixture()
  const secret = "sk_live_acp_boundary_secret_4000_xyz"
  // Place secret across raw len-4000 cut (200 + 36 + 3975 = 4211, cut at 211) while keeping masked label in tail.
  const boundaryContent = `${"a".repeat(200)}${secret}${"b".repeat(3975)}`
  const session = await adapter.start({
    ...options,
    modelCredential: { kind: "provider", protocol: "openai", baseUrl: "https://api.example/v1", key: secret },
    prompt: "ACP_CONTRACT " + JSON.stringify({
      updates: [
        // Unstarted tool update must be ignored for preliminary streaming.
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-unstarted",
          status: "in_progress",
          rawOutput: "x".repeat(2500),
        },
        {
          sessionUpdate: "tool_call",
          toolCallId: "tc-boundary",
          kind: "execute",
          title: "Boundary test",
          rawInput: { cmd: "echo boundary" },
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-boundary",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: boundaryContent } }],
        },
        // Post-completion in_progress update must be ignored.
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-boundary",
          status: "in_progress",
          rawOutput: "y".repeat(2500),
        },
      ],
    }),
  })
  const chunks = await collect(session, "succeeded", 2)
  const serialized = JSON.stringify(chunks)
  assert.ok(!serialized.includes(secret), "full secret leaked")
  assert.ok(!serialized.includes(secret.slice(-12)), "trailing secret suffix leaked across 4000-char cut")
  const preliminary = chunks.filter((c) => c.type === "tool-output-available" && c.preliminary === true)
  assert.equal(preliminary.length, 0)
  const final = chunks.find(
    (c) => c.type === "tool-output-available" && c.toolCallId === "tc-boundary" && !c.preliminary,
  ) as { output?: string } | undefined
  assert.ok(final?.output?.includes("[secret:MODEL_API_KEY]"))
})
