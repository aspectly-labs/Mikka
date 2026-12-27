import assert from "node:assert/strict"
import { resolve } from "node:path"
import { afterEach, describe, test } from "vitest"
import type { SessionUpdate } from "@agentclientprotocol/sdk"
import { cleanupTempDirs, makeRepo, tempDir } from "../../test/helpers"
import { NoSandbox } from "../agents/sandbox"
import type { RunChunk } from "../chunks"
import { buildChildEnv } from "../env"
import { createLogger } from "../log"
import { CursorAdapter, cursorAcpArgv } from "./cursor"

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

async function exchange(script: { updates?: SessionUpdate[]; permissions?: { command: string; kinds: string[] }[] }) {
  const adapter = new CursorAdapter({
    stateDir: tempDir(), sandbox: new NoSandbox(), binary: resolve(import.meta.dirname, "../../test/fakes/fake-acp.mjs"),
  })
  const session = await adapter.start({
    runId: 'cursor-contract', cwd: await makeRepo(), env: buildChildEnv(),
    log: createLogger({ level: "silent" }), prompt: "ACP_CONTRACT " + JSON.stringify(script),
  })
  const chunks: RunChunk[] = []
  for await (const event of session.events()) {
    if (event.type === 'chunk') chunks.push(event.chunk)
    if (event.type === 'exit') assert.equal(event.outcome, "succeeded")
  }
  return chunks
}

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
  ] })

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
