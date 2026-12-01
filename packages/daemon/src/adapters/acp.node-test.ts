import assert from "node:assert/strict"
import { describe, test } from "node:test"

import {
  AcpChunker,
  acpAppServers,
  acpPermissionResponse,
  opencodeAcpArgv,
  type AcpPermissionRequest,
} from "./acp"
import {
  AcpChunker as CursorAcpChunker,
  acpPermissionResponse as cursorAcpPermissionResponse,
  cursorAcpArgv,
  cursorAppServers,
} from "./cursor"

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

describe("opencodeAcpArgv", () => {
  test("builds `opencode acp` argv with optional model", () => {
    assert.deepEqual(opencodeAcpArgv(), ["opencode", "acp"])
    assert.deepEqual(opencodeAcpArgv("/usr/local/bin/opencode", "claude-sonnet"), [
      "/usr/local/bin/opencode",
      "acp",
      "--model",
      "claude-sonnet",
    ])
  })
})

describe("acpPermissionResponse", () => {
  const makeRequest = (
    options: Array<{ optionId: string; kind: string }>
  ): AcpPermissionRequest =>
    ({
      sessionId: "s1",
      toolCall: { toolCallId: "tc1" },
      options,
    }) as unknown as AcpPermissionRequest

  test("prefers allow_always, then allow_once, then first available option", async () => {
    assert.deepEqual(
      await acpPermissionResponse(
        makeRequest([
          { optionId: "once", kind: "allow_once" },
          { optionId: "always", kind: "allow_always" },
        ])
      ),
      { outcome: { outcome: "selected", optionId: "always" } }
    )

    assert.deepEqual(
      await acpPermissionResponse(
        makeRequest([
          { optionId: "deny", kind: "reject_once" },
          { optionId: "once", kind: "allow_once" },
        ])
      ),
      { outcome: { outcome: "selected", optionId: "once" } }
    )

    assert.deepEqual(
      await acpPermissionResponse(
        makeRequest([{ optionId: "custom", kind: "other" }])
      ),
      { outcome: { outcome: "selected", optionId: "custom" } }
    )

    assert.deepEqual(await acpPermissionResponse(makeRequest([])), {
      outcome: { outcome: "cancelled" },
    })
  })
})

describe("AcpChunker", () => {
  test("coalesces consecutive text/reasoning chunks and handles tools and plans", () => {
    const chunker = new AcpChunker("acp")

    const chunks = [
      ...chunker.update({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Thinking " },
      }),
      ...chunker.update({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "hard" },
      }),
      ...chunker.update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Done." },
      }),
      ...chunker.update({
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        kind: "execute",
        title: "Run tests",
        rawInput: { cmd: "pnpm test" },
      }),
      ...chunker.update({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "in_progress",
      }),
      ...chunker.update({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "completed",
        rawOutput: "all passed",
      }),
      ...chunker.update({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-2",
        status: "failed",
        content: [
          { type: "content", content: { type: "text", text: "exit 1" } },
        ],
      }),
      ...chunker.update({
        sessionUpdate: "plan",
        entries: [
          { content: "Step 1", status: "completed", priority: "high" },
          { content: "Step 2", status: "in_progress", priority: "medium" },
        ],
      }),
      ...chunker.close(),
      ...chunker.close(),
    ]

    assert.deepEqual(chunks, [
      { type: "reasoning-start", id: "acp-1" },
      { type: "reasoning-delta", id: "acp-1", delta: "Thinking " },
      { type: "reasoning-delta", id: "acp-1", delta: "hard" },
      { type: "reasoning-end", id: "acp-1" },
      { type: "text-start", id: "acp-2" },
      { type: "text-delta", id: "acp-2", delta: "Done." },
      { type: "text-end", id: "acp-2" },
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
        toolCallId: "acp-plan-1",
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
        toolCallId: "acp-plan-1",
        output: "Plan updated",
      },
    ])
  })
})

describe("cursor.ts re-exports from acp.ts", () => {
  test("preserves backward-compatible exports without breaking CursorAdapter callers", () => {
    assert.equal(CursorAcpChunker, AcpChunker)
    assert.equal(cursorAcpPermissionResponse, acpPermissionResponse)
    assert.equal(cursorAppServers, acpAppServers)
  })
})
