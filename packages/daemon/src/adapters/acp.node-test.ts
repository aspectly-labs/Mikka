import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"

import { NoSandbox } from "../agents/sandbox"
import { createLogger } from "../log"
import {
  ACP_AGENT_IDS,
  ACP_AGENT_SPECS,
  AcpChunker,
  GenericAcpAdapter,
  acpAgentArgv,
  acpAppServers,
  acpPermissionResponse,
  isAcpAgentId,
  opencodeAcpArgv,
  type AcpAgentId,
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

describe("ACP_AGENT_SPECS and acpAgentArgv", () => {
  test("registers all official ACP coding-agent CLIs and excludes deprecated gemini_cli", () => {
    const expectedIds: readonly AcpAgentId[] = [
      "grok_build",
      "opencode",
      "qwen_code",
      "devin",
      "cline",
      "kiro_cli",
      "auggie",
      "hermes",
      "openclaw",
      "fx",
      "dsh",
    ]
    assert.deepEqual(ACP_AGENT_IDS, expectedIds)
    for (const id of expectedIds) {
      assert.equal(isAcpAgentId(id), true)
      assert.equal(ACP_AGENT_SPECS[id].id, id)
    }
    assert.equal(isAcpAgentId("gemini_cli"), false)
    assert.equal(
      Object.prototype.hasOwnProperty.call(ACP_AGENT_SPECS, "gemini_cli"),
      false
    )
  })

  test("builds canonical default argv and model overrides for every registered ACP CLI", () => {
    const cases: ReadonlyArray<{
      id: AcpAgentId
      defaultArgv: string[]
      customBinary: string
      model: string
      withModelArgv: string[]
    }> = [
      {
        id: "grok_build",
        defaultArgv: ["grok", "agent", "stdio"],
        customBinary: "/opt/homebrew/bin/grok",
        model: "grok-4",
        withModelArgv: ["/opt/homebrew/bin/grok", "agent", "stdio", "--model", "grok-4"],
      },
      {
        id: "opencode",
        defaultArgv: ["opencode", "acp"],
        customBinary: "/usr/local/bin/opencode",
        model: "claude-sonnet",
        withModelArgv: ["/usr/local/bin/opencode", "acp", "--model", "claude-sonnet"],
      },
      {
        id: "qwen_code",
        defaultArgv: ["qwen", "--acp"],
        customBinary: "/usr/local/bin/qwen",
        model: "qwen3-coder",
        withModelArgv: ["/usr/local/bin/qwen", "--acp", "--model", "qwen3-coder"],
      },
      {
        id: "devin",
        defaultArgv: ["devin", "acp"],
        customBinary: "/usr/local/bin/devin",
        model: "devin-2",
        withModelArgv: ["/usr/local/bin/devin", "acp", "--model", "devin-2"],
      },
      {
        id: "cline",
        defaultArgv: ["cline", "--acp"],
        customBinary: "/usr/local/bin/cline",
        model: "claude-opus",
        withModelArgv: ["/usr/local/bin/cline", "--acp", "--model", "claude-opus"],
      },
      {
        id: "kiro_cli",
        defaultArgv: ["kiro-cli", "acp"],
        customBinary: "/usr/local/bin/kiro-cli",
        model: "kiro-default",
        withModelArgv: ["/usr/local/bin/kiro-cli", "acp", "--model", "kiro-default"],
      },
      {
        id: "auggie",
        defaultArgv: ["auggie", "--acp"],
        customBinary: "/usr/local/bin/auggie",
        model: "auggie-pro",
        withModelArgv: ["/usr/local/bin/auggie", "--acp", "--model", "auggie-pro"],
      },
      {
        id: "hermes",
        defaultArgv: ["hermes", "acp"],
        customBinary: "/usr/local/bin/hermes",
        model: "hermes-4",
        withModelArgv: ["/usr/local/bin/hermes", "acp", "--model", "hermes-4"],
      },
      {
        id: "openclaw",
        defaultArgv: ["openclaw", "acp"],
        customBinary: "/usr/local/bin/openclaw",
        model: "openclaw-1",
        withModelArgv: ["/usr/local/bin/openclaw", "acp", "--model", "openclaw-1"],
      },
      {
        id: "fx",
        defaultArgv: ["fx", "acp"],
        customBinary: "/usr/local/bin/fx",
        model: "fx-1",
        withModelArgv: ["/usr/local/bin/fx", "acp", "--model", "fx-1"],
      },
      {
        id: "dsh",
        defaultArgv: ["dsh", "--profile", "acp"],
        customBinary: "/usr/local/bin/dsh",
        model: "dsh-1",
        withModelArgv: ["/usr/local/bin/dsh", "--profile", "acp", "--model", "dsh-1"],
      },
    ]

    assert.equal(cases.length, ACP_AGENT_IDS.length)
    for (const c of cases) {
      assert.deepEqual(acpAgentArgv(c.id), c.defaultArgv)
      assert.deepEqual(acpAgentArgv(c.id, c.customBinary, c.model), c.withModelArgv)
    }
  })

  test("grok_build supports legacy agent and cursor-agent ACP fallback flags", () => {
    assert.deepEqual(acpAgentArgv("grok_build", "agent"), [
      "agent",
      "--sandbox",
      "disabled",
      "acp",
    ])
    assert.deepEqual(acpAgentArgv("grok_build", "cursor-agent", "sonnet"), [
      "cursor-agent",
      "--sandbox",
      "disabled",
      "--model",
      "sonnet",
      "acp",
    ])
    assert.deepEqual(acpAgentArgv("grok_build", "/usr/local/bin/agent"), [
      "/usr/local/bin/agent",
      "--sandbox",
      "disabled",
      "acp",
    ])
    assert.deepEqual(acpAgentArgv("grok_build", "C:\\Tools\\cursor-agent.exe"), [
      "C:\\Tools\\cursor-agent.exe",
      "--sandbox",
      "disabled",
      "acp",
    ])
  })
})

describe("GenericAcpAdapter", () => {
  test("can be instantiated for every registered ACP CLI without duplicating adapter code", () => {
    for (const id of ACP_AGENT_IDS) {
      const adapter = new GenericAcpAdapter({
        agentId: id,
        sandbox: new NoSandbox(),
        stateDir: "/tmp/unused",
      })
      assert.equal(adapter.localAgentId, id)
      assert.equal(adapter.displayName, ACP_AGENT_SPECS[id].displayName)
      assert.equal(adapter.transport, "acp")
      assert.deepEqual(adapter.capabilities, {
        supportsInterject: true,
        supportsResume: true,
      })
      assert.deepEqual(adapter.envAllow, [])
      assert.deepEqual(adapter.argv(), acpAgentArgv(id))
    }
  })

  test("runs an ACP session end-to-end via openAcpSession with the registered CLI argv", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "mikka-generic-acp-"))
    t.after(() => rm(dir, { recursive: true, force: true }))
    execFileSync("git", ["init", "-q"], { cwd: dir })

    const fakeCli = join(dir, "fake-acp.mjs")
    await writeFile(
      fakeCli,
      [
        `#!${process.execPath}`,
        `import readline from "node:readline";`,
        `const rl = readline.createInterface({ input: process.stdin });`,
        `const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");`,
        `rl.on("line", (line) => {`,
        `  if (!line.trim()) return;`,
        `  const req = JSON.parse(line);`,
        `  if (req.method === "initialize") {`,
        `    send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: req.params.protocolVersion, agentCapabilities: {} } });`,
        `  } else if (req.method === "session/new") {`,
        `    send({ jsonrpc: "2.0", id: req.id, result: { sessionId: "acp-sess-1" } });`,
        `  } else if (req.method === "session/prompt") {`,
        `    send({`,
        `      jsonrpc: "2.0",`,
        `      method: "session/update",`,
        `      params: {`,
        `        sessionId: "acp-sess-1",`,
        `        update: {`,
        `          sessionUpdate: "agent_message_chunk",`,
        `          content: { type: "text", text: JSON.stringify(process.argv.slice(2)) },`,
        `        },`,
        `      },`,
        `    });`,
        `    send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });`,
        `  }`,
        `});`,
      ].join("\n"),
      "utf8"
    )
    await chmod(fakeCli, 0o755)

    const adapter = new GenericAcpAdapter({
      agentId: "dsh",
      sandbox: new NoSandbox(),
      stateDir: join(dir, "state"),
      binary: fakeCli,
    })

    const session = await adapter.start({
      runId: "run_generic_acp_dsh",
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", HOME: dir },
      log: createLogger({ level: "silent" }),
      prompt: "Ping",
      model: "dsh-fast",
    })

    const textParts: string[] = []
    let outcome: string | undefined
    for await (const event of session.events()) {
      if (event.type === "chunk" && event.chunk.type === "text-delta") {
        textParts.push(event.chunk.delta)
      }
      if (event.type === "exit") {
        outcome = event.outcome
      }
    }

    assert.equal(session.sessionId, "acp-sess-1")
    assert.equal(outcome, "succeeded")
    assert.deepEqual(JSON.parse(textParts.join("")), [
      "--profile",
      "acp",
      "--model",
      "dsh-fast",
    ])
  })
})
