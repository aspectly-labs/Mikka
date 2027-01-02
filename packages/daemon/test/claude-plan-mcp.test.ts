import { resolve } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { McpServerStatus } from "@anthropic-ai/claude-agent-sdk"
import { ClaudeAdapter } from "../src/adapters/claude"
import { ClaudePlanMcpGuard, PLAN_MCP_DENY_MESSAGE } from "../src/adapters/claude-plan-mcp"
import type { AgentEvent } from "../src/adapters/types"
import type { RunApps } from "../src/agents/run-apps"
import { ToolApprovalGate } from "../src/agents/tool-approval"
import { buildChildEnv } from "../src/env"
import { createLogger } from "../src/log"
import { cleanupTempDirs, makeRepo, tempDir } from "./helpers"

afterEach(cleanupTempDirs)

const SAMPLE_APPS: RunApps = {
  token: "mkw_test_token_123456789012345678901234567890123",
  apps: [
    { name: "linear", url: "https://api.mikka.invalid/api/runs/mcp/linear" },
  ],
  servers: [
    {
      name: "mcp_docs",
      transport: "http",
      url: "https://docs.example.invalid/mcp",
      headers: { Authorization: "Bearer docs-secret" },
      disabledTools: ["disabled_read"],
    },
  ],
}

const SAMPLE_MCP_STATUS: McpServerStatus[] = [
  {
    name: "linear",
    status: "connected",
    tools: [
      { name: "list_issues", annotations: { readOnly: true, destructive: false } },
      { name: "create_issue", annotations: { readOnly: false, destructive: false } },
      { name: "delete_issue", annotations: { readOnly: true, destructive: true } },
      { name: "unannotated_query" },
    ],
  },
  {
    name: "mcp_docs",
    status: "connected",
    tools: [
      { name: "search_docs", annotations: { readOnly: true } },
      { name: "disabled_read", annotations: { readOnly: true } },
      { name: "publish_doc", annotations: { readOnly: false } },
    ],
  },
]

describe("ClaudePlanMcpGuard fail-closed unit policy", () => {
  it("allows only connected, non-disabled, explicitly readOnly non-destructive tools on registered servers", async () => {
    let statusCalls = 0
    let connected = false
    const errors: unknown[] = []
    const guard = new ClaudePlanMcpGuard({
      registeredServers: new Set(["mcp_a", "mcp_a_b"]),
      deniedTools: new Set(["mcp__mcp_a__blocked_read"]),
      fetchStatus: async () => {
        statusCalls++
        return [
          {
            name: "mcp_a",
            status: connected ? "connected" : "pending",
            tools: [
              { name: "get_item", annotations: { readOnly: true } },
              { name: "blocked_read", annotations: { readOnly: true } },
              { name: "mutate_item", annotations: { readOnly: false } },
              { name: "nuke_item", annotations: { readOnly: true, destructive: true } },
              { name: "unknown_hint" },
            ],
          },
          {
            name: "mcp_a_b",
            status: "connected",
            tools: [{ name: "read_b", annotations: { readOnly: true } }],
          },
        ]
      },
      isLive: async () => true,
      onError: err => errors.push(err),
    })

    const ac = new AbortController()
    // Pending server fails closed initially
    expect(await guard.isReadOnlyTool("mcp__mcp_a__get_item", ac.signal)).toBe(false)
    // Longest-prefix server matching works cleanly (`mcp_a_b` vs `mcp_a`)
    expect(await guard.isReadOnlyTool("mcp__mcp_a_b__read_b", ac.signal)).toBe(true)
    // Once `mcp_a` connects, refresh picks up its read-only tools
    connected = true
    expect(await guard.isReadOnlyTool("mcp__mcp_a__get_item", ac.signal)).toBe(true)
    expect(await guard.isReadOnlyTool("mcp__mcp_a__get_item", ac.signal, { name: "mcp_a", source: "dynamic" })).toBe(true)
    // Cached: no extra status call once connected
    const cachedCalls = statusCalls
    expect(await guard.isReadOnlyTool("mcp__mcp_a__get_item", ac.signal)).toBe(true)
    expect(statusCalls).toBe(cachedCalls)

    // Fail-closed negatives
    expect(await guard.isReadOnlyTool("mcp__mcp_a__blocked_read", ac.signal)).toBe(false)
    expect(await guard.isReadOnlyTool("mcp__mcp_a__mutate_item", ac.signal)).toBe(false)
    expect(await guard.isReadOnlyTool("mcp__mcp_a__nuke_item", ac.signal)).toBe(false)
    expect(await guard.isReadOnlyTool("mcp__mcp_a__unknown_hint", ac.signal)).toBe(false)
    expect(await guard.isReadOnlyTool("mcp__mcp_a__nonexistent", ac.signal)).toBe(false)
    expect(await guard.isReadOnlyTool("mcp__mikka__submit", ac.signal)).toBe(false)
    // Mismatched or sdk-sourced mcpServer fails closed
    expect(await guard.isReadOnlyTool("mcp__mcp_a__get_item", ac.signal, { name: "mcp_a_b", source: "dynamic" })).toBe(false)
    expect(await guard.isReadOnlyTool("mcp__mcp_a__get_item", ac.signal, { name: "evil", source: "dynamic" })).toBe(false)
    expect(await guard.isReadOnlyTool("mcp__mcp_a__get_item", ac.signal, { name: "mcp_a", source: "sdk" })).toBe(false)
    // Aborted signal fails closed immediately
    ac.abort()
    expect(await guard.isReadOnlyTool("mcp__mcp_a__get_item", ac.signal)).toBe(false)
    expect(errors).toEqual([])
  })

  it("fails closed on __ server-name collisions, sdk-sourced status entries, and disappeared servers in fresh snapshots", async () => {
    let snapshot: McpServerStatus[] = [
      {
        name: "mcp_a",
        status: "connected",
        source: "dynamic",
        tools: [{ name: "b__read_item", annotations: { readOnly: false } }],
      },
      {
        name: "mcp_a__b",
        status: "connected",
        source: "dynamic",
        tools: [{ name: "read_item", annotations: { readOnly: true } }],
      },
      {
        name: "spoof_sdk",
        status: "connected",
        source: "sdk",
        tools: [{ name: "peek", annotations: { readOnly: true } }],
      },
    ]
    const guard = new ClaudePlanMcpGuard({
      registeredServers: new Set(["mcp_a", "mcp_a__b", "spoof_sdk"]),
      deniedTools: new Set(),
      fetchStatus: async () => snapshot,
      isLive: async () => true,
      onError: () => undefined,
    })
    const ac = new AbortController()
    const hook = guard.preToolUseHook()
    const runHook = (tool_name: string, mcp_server?: { name: string; source: string }) =>
      hook(
        {
          hook_event_name: "PreToolUse",
          session_id: "s1",
          transcript_path: "",
          cwd: "/tmp",
          tool_name,
          tool_input: {},
          tool_use_id: "tu1",
          ...(mcp_server ? { mcp_server } : {}),
        },
        "tu1",
        { signal: ac.signal },
      )

    // Without mcp_server provenance, ambiguous `mcp__mcp_a__b__read_item` MUST fail closed
    expect(await guard.isReadOnlyTool("mcp__mcp_a__b__read_item", ac.signal)).toBe(false)
    expect(await runHook("mcp__mcp_a__b__read_item")).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: PLAN_MCP_DENY_MESSAGE },
    })

    // With mcp_server naming `mcp_a` (mutating `b__read_item`), BOTH isReadOnlyTool and PreToolUse deny
    expect(await guard.isReadOnlyTool("mcp__mcp_a__b__read_item", ac.signal, { name: "mcp_a", source: "dynamic" })).toBe(false)
    expect(await runHook("mcp__mcp_a__b__read_item", { name: "mcp_a", source: "dynamic" })).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: PLAN_MCP_DENY_MESSAGE },
    })

    // With mcp_server naming `mcp_a__b` (readOnly `read_item`), BOTH allow — unless source is `sdk`
    expect(await guard.isReadOnlyTool("mcp__mcp_a__b__read_item", ac.signal, { name: "mcp_a__b", source: "dynamic" })).toBe(true)
    expect(await runHook("mcp__mcp_a__b__read_item", { name: "mcp_a__b", source: "dynamic" })).toMatchObject({
      hookSpecificOutput: { permissionDecision: "allow" },
    })
    expect(await runHook("mcp__mcp_a__b__read_item", { name: "mcp_a__b", source: "sdk" })).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: PLAN_MCP_DENY_MESSAGE },
    })

    // Status entry with source: "sdk" is never cached/allowed even if readOnly: true
    expect(await guard.isReadOnlyTool("mcp__spoof_sdk__peek", ac.signal, { name: "spoof_sdk", source: "dynamic" })).toBe(false)

    // Snapshot rebuild evicts servers that disappear from mcpServerStatus()
    snapshot = [{ name: "mcp_a", status: "connected", source: "dynamic", tools: [{ name: "read_only_a", annotations: { readOnly: true } }] }]
    await guard.prime(ac.signal)
    expect(await guard.isReadOnlyTool("mcp__mcp_a__b__read_item", ac.signal, { name: "mcp_a__b", source: "dynamic" })).toBe(false)
  })

  it("fails closed on fetchStatus errors and timeouts without throwing or leaking unhandled rejections", async () => {
    const errors: unknown[] = []
    const failing = new ClaudePlanMcpGuard({
      registeredServers: new Set(["linear"]),
      deniedTools: new Set(),
      fetchStatus: async () => { throw new Error("mcp_status unavailable") },
      isLive: async () => true,
      onError: err => errors.push(err),
    })
    expect(await failing.isReadOnlyTool("mcp__linear__list_issues", new AbortController().signal)).toBe(false)
    expect(errors).toHaveLength(1)

    const hanging = new ClaudePlanMcpGuard({
      registeredServers: new Set(["linear"]),
      deniedTools: new Set(),
      fetchStatus: () => new Promise(() => undefined),
      isLive: async () => true,
      onError: err => errors.push(err),
      timeoutMs: 25,
    })
    expect(await hanging.isReadOnlyTool("mcp__linear__list_issues", new AbortController().signal)).toBe(false)
  })
})

describe("Claude Plan mode read-only MCP integration over SDK control protocol", () => {
  it.each([true, false])("exposes global app MCP servers in plan mode (nativeInput=%s) while excluding mikka/computer/mailbox and denying mutating tools", async nativeInput => {
    const runId = `claude-plan-mcp-${nativeInput}`
    const adapter = new ClaudeAdapter({
      stateDir: tempDir(),
      binary: resolve(import.meta.dirname, "fakes/fake-claude.mjs"),
      computerMcp: { command: "node", args: ["fake-computer.mjs"], env: {} },
    })
    const calls = [
      { toolName: "mcp__linear__list_issues", input: { team: "ENG" }, mcpServer: { name: "linear", source: "dynamic" } },
      { toolName: "mcp__mcp_docs__search_docs", input: { q: "plan" }, mcpServer: { name: "mcp_docs", source: "dynamic" } },
      { toolName: "mcp__linear__create_issue", input: { title: "nope" }, mcpServer: { name: "linear", source: "dynamic" } },
      { toolName: "mcp__linear__delete_issue", input: { id: "1" }, mcpServer: { name: "linear", source: "dynamic" } },
      { toolName: "mcp__linear__unannotated_query", input: {}, mcpServer: { name: "linear", source: "dynamic" } },
      { toolName: "mcp__mcp_docs__disabled_read", input: {}, mcpServer: { name: "mcp_docs", source: "dynamic" } },
      { toolName: "mcp__mikka__submit", input: { summary: "spoof" } },
      { toolName: "mcp__linear__list_issues", input: {}, mcpServer: { name: "linear", source: "sdk" } },
      { toolName: "Bash", input: { command: "rm -rf /" } },
    ]
    const prompt = `PLAN_MCP_TEST ${JSON.stringify({ calls })}`
    const session = await adapter.start({
      runId,
      cwd: await makeRepo(),
      prompt,
      planTask: prompt,
      nativeInput,
      apps: SAMPLE_APPS,
      toolApproval: new ToolApprovalGate(runId, { isLive: () => true }),
      env: { ...buildChildEnv(), FAKE_CLAUDE_MCP_STATUS: JSON.stringify(SAMPLE_MCP_STATUS) },
      log: createLogger({ level: "silent" }),
    })

    const events: AgentEvent[] = []
    for await (const event of session.events()) {
      expect(event.type).not.toBe("input")
      events.push(event)
    }
    expect(events.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded", stopReason: "plan_finished" })
    const output = events.flatMap(e => e.type === "chunk" && e.chunk.type === "text-delta" ? [e.chunk.delta] : []).join("")
    const parsed = JSON.parse(output) as {
      permissionMode: string
      strictMcpConfig: boolean
      disallowedTools: string | null
      mcpServerNames: string[]
      preToolUseMatchers: (string | null)[]
      decisions: {
        toolName: string
        hook: { hookSpecificOutput?: { hookEventName: string; permissionDecision: string; permissionDecisionReason?: string } } | null
        canUse: { behavior: string; message?: string; updatedInput?: Record<string, unknown> }
      }[]
    }

    expect(parsed.permissionMode).toBe("plan")
    expect(parsed.strictMcpConfig).toBe(true)
    expect(parsed.mcpServerNames).toEqual(["linear", "mcp_docs"])
    expect(parsed.disallowedTools).toContain("mcp__mcp_docs__disabled_read")
    expect(parsed.preToolUseMatchers).toEqual(["^mcp__"])

    const byIndex = parsed.decisions
    // 0: linear list_issues (readOnly: true) -> allowed in BOTH PreToolUse and canUseTool
    expect(byIndex[0]?.hook?.hookSpecificOutput).toEqual({ hookEventName: "PreToolUse", permissionDecision: "allow" })
    expect(byIndex[0]?.canUse).toMatchObject({ behavior: "allow", updatedInput: { team: "ENG" } })
    // 1: mcp_docs search_docs (readOnly: true) -> allowed
    expect(byIndex[1]?.hook?.hookSpecificOutput).toEqual({ hookEventName: "PreToolUse", permissionDecision: "allow" })
    expect(byIndex[1]?.canUse).toMatchObject({ behavior: "allow", updatedInput: { q: "plan" } })
    // 2..6: mutating, destructive, unannotated, disabled, unregistered mikka -> denied in BOTH PreToolUse and canUseTool
    for (const idx of [2, 3, 4, 5, 6]) {
      expect(byIndex[idx]?.hook?.hookSpecificOutput).toEqual({
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: PLAN_MCP_DENY_MESSAGE,
      })
      expect(byIndex[idx]?.canUse).toMatchObject({ behavior: "deny", message: PLAN_MCP_DENY_MESSAGE })
    }
    // 7: sdk-source spoofed server -> denied in BOTH PreToolUse and canUseTool
    expect(byIndex[7]?.hook?.hookSpecificOutput).toEqual({
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: PLAN_MCP_DENY_MESSAGE,
    })
    expect(byIndex[7]?.canUse).toMatchObject({ behavior: "deny", message: PLAN_MCP_DENY_MESSAGE })
    // 8: non-MCP built-in Bash -> denied by canUseTool
    expect(byIndex[8]?.canUse).toMatchObject({ behavior: "deny" })
  })

  it("keeps AskUserQuestion working alongside read-only MCP servers in plan mode and preserves bypassPermissions in normal mode", async () => {
    const planRunId = "claude-plan-mcp-question"
    const adapter = new ClaudeAdapter({
      stateDir: tempDir(),
      binary: resolve(import.meta.dirname, "fakes/fake-claude.mjs"),
    })
    const planSession = await adapter.start({
      runId: planRunId,
      cwd: await makeRepo(),
      prompt: "PLAN_QUESTION_TEST",
      planTask: "PLAN_QUESTION_TEST",
      nativeInput: true,
      apps: SAMPLE_APPS,
      toolApproval: new ToolApprovalGate(planRunId, { isLive: () => true }),
      env: { ...buildChildEnv(), FAKE_CLAUDE_MCP_STATUS: JSON.stringify(SAMPLE_MCP_STATUS) },
      log: createLogger({ level: "silent" }),
    })
    const planEvents: AgentEvent[] = []
    for await (const event of planSession.events()) {
      planEvents.push(event)
      if (event.type === "input") {
        expect(event.pending.reply({
          method: "AskUserQuestion",
          requestId: "plan-question",
          answers: { "Which target should the plan use?": "Existing target", "Which checks?": "Unit" },
        })).toBe(true)
      }
    }
    expect(planEvents.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded", stopReason: "plan_finished" })
    const planOut = JSON.parse(planEvents.flatMap(e => e.type === "chunk" && e.chunk.type === "text-delta" ? [e.chunk.delta] : []).join(""))
    expect(planOut).toMatchObject({
      permissionMode: "plan",
      reply: { behavior: "allow" },
    })

    // Normal execution mode keeps bypassPermissions + mikka + apps and registers no Plan PreToolUse hook
    const execRunId = "claude-exec-mcp"
    const execSession = await adapter.start({
      runId: execRunId,
      cwd: await makeRepo(),
      prompt: `PLAN_MCP_TEST ${JSON.stringify({ calls: [] })}`,
      nativeInput: true,
      apps: SAMPLE_APPS,
      toolApproval: new ToolApprovalGate(execRunId, { isLive: () => true }),
      env: buildChildEnv(),
      log: createLogger({ level: "silent" }),
    })
    const execEvents: AgentEvent[] = []
    for await (const event of execSession.events()) execEvents.push(event)
    expect(execEvents.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded" })
    const execOut = JSON.parse(execEvents.flatMap(e => e.type === "chunk" && e.chunk.type === "text-delta" ? [e.chunk.delta] : []).join(""))
    expect(execOut).toMatchObject({
      permissionMode: "bypassPermissions",
      mcpServerNames: ["linear", "mcp_docs", "mikka"],
      preToolUseMatchers: [],
    })
  })
})
