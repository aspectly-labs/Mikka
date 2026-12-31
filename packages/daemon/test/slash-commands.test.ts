import { chmodSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { runStateForStop } from "@mikka/protocol/daemon"

import { ClaudeAdapter, claudeChunks } from "../src/adapters/claude"
import { CodexAdapter, codexItemChunks, rewriteCodexSkillSlash } from "../src/adapters/codex"
import { spawnCli } from "../src/agents/child"
import { ToolApprovalGate } from "../src/agents/tool-approval"
import type { AgentEvent } from "../src/adapters/types"
import { buildChildEnv } from "../src/env"
import { createLogger } from "../src/log"
import { cleanupTempDirs, makeRepo, tempDir } from "./helpers"

afterEach(cleanupTempDirs)

describe("Issue #3333: runtime slash commands, blocklist, real /compact, system events, and skills", () => {
  it("streams Claude system events (local_command_output, status, compact_boundary) in claudeChunks", () => {
    expect(
      claudeChunks({ type: "system", subtype: "local_command_output", content: "Compacted ok", uuid: "u1", session_id: "s1" } as never),
    ).toEqual([{ type: "data-system-event", data: { kind: "local_command_output", text: "Compacted ok" } }])

    expect(
      claudeChunks({ type: "system", subtype: "status", status: "compacting", uuid: "u2", session_id: "s1" } as never),
    ).toEqual([{ type: "data-system-event", data: { kind: "status", status: "compacting" } }])

    expect(
      claudeChunks({
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: { trigger: "manual", pre_tokens: 12000, post_tokens: 3000, duration_ms: 800 },
        uuid: "u3",
        session_id: "s1",
      } as never),
    ).toEqual([
      {
        type: "data-system-event",
        data: { kind: "compact_boundary", harness: "claude_code", trigger: "manual", preTokens: 12000, postTokens: 3000, durationMs: 800 },
      },
    ])
  })

  it("streams Codex contextCompaction and exitedReviewMode items in codexItemChunks", () => {
    const streamed = new Set<string>()
    expect(codexItemChunks("started", { type: "contextCompaction", id: "c1" }, streamed, "/repo")).toEqual([
      { type: "data-system-event", data: { kind: "status", status: "compacting" } },
    ])
    expect(codexItemChunks("completed", { type: "contextCompaction", id: "c1" }, streamed, "/repo")).toEqual([
      { type: "data-system-event", data: { kind: "compact_boundary", harness: "codex", trigger: "manual" } },
    ])
    expect(codexItemChunks("completed", { type: "exitedReviewMode", id: "r1", review: "LGTM" }, streamed, "/repo")).toEqual([
      { type: "data-system-event", data: { kind: "local_command_output", command: "review", text: "LGTM" } },
    ])
  })

  it("ClaudeAdapter: discovers init + supportedCommands + commands_changed, blocks dangerous commands, supports client_composed, real /compact, and skill resolution", async () => {
    const binary = resolve(import.meta.dirname, "fakes/fake-claude-commands.mjs")
    chmodSync(binary, 0o755)
    const stateDir = tempDir("mikka-claude-cmd-state-")
    const logFile = join(stateDir, "received.jsonl")
    const cwd = await makeRepo()
    const adapter = new ClaudeAdapter({ stateDir, binary })

    const session = await adapter.start({
      runId: "claude-cmd-run-1",
      cwd,
      prompt: "KEEP_OPEN",
      env: { ...buildChildEnv({ host: { PATH: process.env.PATH, HOME: stateDir } }), FAKE_CLAUDE_LOG_FILE: logFile },
      log: createLogger({ level: "silent" }),
      toolApproval: new ToolApprovalGate("claude-cmd-run-1", { isLive: () => true }),
    })

    const collected: AgentEvent[] = []
    const reader = (async () => {
      for await (const event of session.events()) {
        collected.push(event)
      }
    })()

    // Wait until init available-commands chunk arrives
    const waitFor = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 8_000
      while (Date.now() < deadline) {
        if (predicate()) return
        await new Promise(r => setTimeout(r, 25))
      }
      throw new Error(`Timed out waiting for ${label}; collected=${JSON.stringify(collected)}`)
    }

    await waitFor(
      () => collected.some(e => e.type === "chunk" && e.chunk.type === "data-available-commands"),
      "data-available-commands",
    )

    const initCmdChunk = collected.find(e => e.type === "chunk" && e.chunk.type === "data-available-commands")
    expect(initCmdChunk?.type === "chunk" && initCmdChunk.chunk.type === "data-available-commands").toBe(true)
    if (initCmdChunk?.type === "chunk" && initCmdChunk.chunk.type === "data-available-commands") {
      const names = initCmdChunk.chunk.data.commands.map(c => c.name)
      expect(names).toContain("compact")
      expect(names).toContain("review")
      expect(names).toContain("audit-ui")
      expect(names).toContain("mcp:github:summarize")
      // Dangerous pass-through + terminal_slash_commands MUST be stripped
      for (const blocked of ["login", "logout", "config", "model", "permissions", "mcp", "resume", "terminal-only"]) {
        expect(names).not.toContain(blocked)
      }
    }

    // Bug 1: blocked commands MUST NEVER reach the fake CLI stdin and emit command_blocked
    await session.send("/login")
    await session.send("/terminal-only", { slashCommand: { name: "terminal-only" } })
    await waitFor(
      () =>
        collected.filter(
          e => e.type === "chunk" && e.chunk.type === "data-system-event" && e.chunk.data.kind === "command_blocked",
        ).length >= 2,
      "command_blocked notices",
    )

    // "Send as text" delivers /login WITH client_composed: true
    await session.send("/login", { clientComposed: true })
    await waitFor(
      () => collected.some(e => e.type === "chunk" && e.chunk.type === "text-delta" && e.chunk.delta.includes("Echo(literal): /login")),
      "client_composed echo",
    )

    // Bug 4: $audit-ui resolves for Claude Code without mangling $HOME
    await session.send("Run $audit-ui and check $HOME")
    await waitFor(
      () => collected.some(e => e.type === "chunk" && e.chunk.type === "text-delta" && e.chunk.delta.includes("/audit-ui") && e.chunk.delta.includes("$HOME")),
      "resolved skill echo",
    )

    // Allowed slash command `/review` triggers local_command_output + commands_changed
    await session.send("/review src/", { slashCommand: { name: "review", args: "src/" } })
    await waitFor(
      () => collected.some(e => e.type === "chunk" && e.chunk.type === "data-system-event" && e.chunk.data.kind === "local_command_output" && e.chunk.data.text.includes("Review output")),
      "review local_command_output",
    )
    await waitFor(
      () =>
        collected.some(
          e =>
            e.type === "chunk" &&
            e.chunk.type === "data-available-commands" &&
            e.chunk.data.commands.some(c => c.name === "deploy-check"),
        ),
      "commands_changed update",
    )

    // Bug 2: real /compact sends raw `/compact focus auth` without JSON wrapper and without client_composed
    await session.compact!("focus auth")
    await waitFor(
      () => collected.some(e => e.type === "chunk" && e.chunk.type === "data-system-event" && e.chunk.data.kind === "compact_boundary"),
      "compact_boundary",
    )

    await session.cancel()
    await reader

    const received = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map(line => JSON.parse(line) as { text: string; client_composed: boolean })

    // Blocked `/login` (non-literal) and `/terminal-only` NEVER reached the CLI
    expect(received.some(r => r.text === "/login" && !r.client_composed)).toBe(false)
    expect(received.some(r => r.text.includes("terminal-only"))).toBe(false)
    // Literal "Send as text" `/login` reached the CLI WITH client_composed: true
    expect(received.some(r => r.text === "/login" && r.client_composed === true)).toBe(true)
    // Real `/compact focus auth` reached the CLI RAW without JSON wrapper and without client_composed
    expect(received.some(r => r.text === "/compact focus auth" && r.client_composed === false)).toBe(true)
  })

  it("CodexAdapter: discovers skills/list + curated commands, runs real thread/compact/start and review/start, and preserves isolated CODEX_HOME", async () => {
    const binary = resolve(import.meta.dirname, "fakes/fake-codex-commands.mjs")
    chmodSync(binary, 0o755)
    const stateDir = tempDir("mikka-codex-cmd-state-")
    const logFile = join(stateDir, "codex-rpc.jsonl")
    const cwd = await makeRepo()
    const adapter = new CodexAdapter({ stateDir, spawnCli, binary })

    const session = await adapter.start({
      runId: "codex-cmd-run-1",
      cwd,
      prompt: "KEEP_OPEN",
      env: { ...buildChildEnv({ host: { PATH: process.env.PATH, HOME: stateDir } }), FAKE_CODEX_LOG_FILE: logFile },
      log: createLogger({ level: "silent" }),
      toolApproval: new ToolApprovalGate("codex-cmd-run-1", { isLive: () => true }),
    })

    const collected: AgentEvent[] = []
    const reader = (async () => {
      for await (const event of session.events()) collected.push(event)
    })()

    const waitFor = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 8_000
      while (Date.now() < deadline) {
        if (predicate()) return
        await new Promise(r => setTimeout(r, 25))
      }
      throw new Error(`Timed out waiting for ${label}; collected=${JSON.stringify(collected)}`)
    }

    // Wait for skills/list enriched commands chunk
    await waitFor(
      () =>
        collected.some(
          e =>
            e.type === "chunk" &&
            e.chunk.type === "data-available-commands" &&
            e.chunk.data.commands.some(c => c.name === "deploy-check" && c._meta.source === "skill"),
        ),
      "codex skills/list available-commands",
    )

    const cmdChunks = collected.filter(e => e.type === "chunk" && e.chunk.type === "data-available-commands")
    const latest = cmdChunks.at(-1)!
    if (latest.type === "chunk" && latest.chunk.type === "data-available-commands") {
      expect(latest.chunk.data.commands.map(c => c.name)).toEqual(["review", "compact", "init", "plan", "deploy-check"])
    }

    // Real Codex /review -> review/start
    await session.send("/review check auth", { slashCommand: { name: "review", args: "check auth" } })
    await waitFor(
      () =>
        collected.some(
          e =>
            e.type === "chunk" &&
            e.chunk.type === "data-system-event" &&
            e.chunk.data.kind === "local_command_output" &&
            e.chunk.data.text.includes("check auth"),
        ),
      "codex review output",
    )
    await reader

    // Real Codex live /compact -> thread/compact/start
    const session2 = await adapter.start({
      runId: "codex-cmd-run-2",
      cwd,
      prompt: "KEEP_OPEN",
      env: { ...buildChildEnv({ host: { PATH: process.env.PATH, HOME: stateDir } }), FAKE_CODEX_LOG_FILE: logFile },
      log: createLogger({ level: "silent" }),
      toolApproval: new ToolApprovalGate("codex-cmd-run-2", { isLive: () => true }),
    })
    const collected2: AgentEvent[] = []
    const reader2 = (async () => {
      for await (const event of session2.events()) collected2.push(event)
    })()
    await session2.compact!()
    const waitFor2 = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 8_000
      while (Date.now() < deadline) {
        if (predicate()) return
        await new Promise(r => setTimeout(r, 25))
      }
      throw new Error(`Timed out waiting for ${label}; collected2=${JSON.stringify(collected2)}`)
    }
    await waitFor2(
      () =>
        collected2.some(
          e =>
            e.type === "chunk" &&
            e.chunk.type === "data-system-event" &&
            e.chunk.data.kind === "compact_boundary" &&
            e.chunk.data.harness === "codex",
        ),
      "codex compact_boundary",
    )
    await reader2

    // Ended-thread continuation with followUpControl: { kind: 'compact' } -> thread/resume + thread/compact/start
    const session3 = await adapter.start({
      runId: "codex-cmd-run-3",
      cwd,
      prompt: "Full brief",
      continueSession: {
        sessionId: session2.sessionId,
        runId: "codex-cmd-run-2",
        message: "/compact",
        followUpControl: { kind: "compact" },
      },
      env: { ...buildChildEnv({ host: { PATH: process.env.PATH, HOME: stateDir } }), FAKE_CODEX_LOG_FILE: logFile },
      log: createLogger({ level: "silent" }),
      toolApproval: new ToolApprovalGate("codex-cmd-run-3", { isLive: () => true }),
    })
    const collected3: AgentEvent[] = []
    for await (const event of session3.events()) collected3.push(event)
    expect(
      collected3.some(
        e => e.type === "chunk" && e.chunk.type === "data-system-event" && e.chunk.data.kind === "compact_boundary",
      ),
    ).toBe(true)

    const calls = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map(line => JSON.parse(line) as { method: string; params: Record<string, unknown>; codexHome: string })

    expect(calls.some(c => c.method === "skills/list")).toBe(true)
    expect(calls.some(c => c.method === "review/start")).toBe(true)
    expect(calls.filter(c => c.method === "thread/compact/start").length).toBeGreaterThanOrEqual(2)
    expect(calls.some(c => c.method === "thread/resume")).toBe(true)
    // Verify CODEX_HOME stayed isolated inside run stateDir (never user's real ~/.codex)
    for (const call of calls) {
      expect(call.codexHome.startsWith(stateDir)).toBe(true)
    }
  })

  it("CodexAdapter with mailbox enabled settles compact() and /review turns cleanly", async () => {
    const binary = resolve(import.meta.dirname, "fakes/fake-codex-commands.mjs")
    chmodSync(binary, 0o755)
    const stateDir = tempDir("mikka-codex-mailbox-cmd-")
    const cwd = await makeRepo()
    const adapter = new CodexAdapter({ stateDir, spawnCli, binary })
    const mailbox = {
      tools: [{ name: "ping", description: "Ping test tool", inputSchema: { type: "object" as const, properties: {} } }],
      request: async () => ({ content: [{ type: "text" as const, text: "pong" }], isError: false }),
      close: async () => {},
    }

    const session = await adapter.start({
      runId: "codex-mb-compact-1",
      cwd,
      prompt: "KEEP_OPEN",
      mailbox,
      env: buildChildEnv({ host: { PATH: process.env.PATH, HOME: stateDir } }),
      log: createLogger({ level: "silent" }),
      toolApproval: new ToolApprovalGate("codex-mb-compact-1", { isLive: () => true }),
    })
    const events: AgentEvent[] = []
    const done = (async () => {
      for await (const event of session.events()) events.push(event)
    })()

    await session.compact!()
    await done

    expect(events.some(e => e.type === "chunk" && e.chunk.type === "data-system-event" && e.chunk.data.kind === "compact_boundary")).toBe(true)
    expect(events.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded" })

    // Resumed continuation with mailbox enabled and followUpControl: { kind: 'compact' } as the very first turn
    const resumedCompact = await adapter.start({
      runId: "codex-mb-compact-resumed",
      cwd,
      prompt: "Full brief",
      mailbox,
      continueSession: {
        sessionId: session.sessionId,
        runId: "codex-mb-compact-1",
        message: "/compact",
        followUpControl: { kind: "compact" },
      },
      env: buildChildEnv({ host: { PATH: process.env.PATH, HOME: stateDir } }),
      log: createLogger({ level: "silent" }),
      toolApproval: new ToolApprovalGate("codex-mb-compact-resumed", { isLive: () => true }),
    })
    const resumedEvents: AgentEvent[] = []
    for await (const event of resumedCompact.events()) resumedEvents.push(event)
    expect(resumedEvents.some(e => e.type === "chunk" && e.chunk.type === "data-system-event" && e.chunk.data.kind === "compact_boundary")).toBe(true)
    expect(resumedEvents.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded" })

    const reviewSession = await adapter.start({
      runId: "codex-mb-review-1",
      cwd,
      prompt: "KEEP_OPEN",
      mailbox,
      env: buildChildEnv({ host: { PATH: process.env.PATH, HOME: stateDir } }),
      log: createLogger({ level: "silent" }),
      toolApproval: new ToolApprovalGate("codex-mb-review-1", { isLive: () => true }),
    })
    const reviewEvents: AgentEvent[] = []
    const reviewDone = (async () => {
      for await (const event of reviewSession.events()) reviewEvents.push(event)
    })()

    await reviewSession.send("/review mailbox check", { slashCommand: { name: "review", args: "mailbox check" } })
    await reviewDone

    expect(reviewEvents.some(e => e.type === "chunk" && e.chunk.type === "data-system-event" && e.chunk.data.kind === "local_command_output")).toBe(true)
    expect(reviewEvents.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded" })
  })

  it('starts a read-only planning turn, surfaces the plan, then restores normal execution on continuation', async () => {
    const binary = resolve(import.meta.dirname, 'fakes/fake-codex-commands.mjs')
    chmodSync(binary, 0o755)
    const stateDir = tempDir('mikka-plan-mode-')
    const logFile = join(stateDir, 'codex-rpc.jsonl')
    const cwd = await makeRepo()
    const adapter = new CodexAdapter({ stateDir, spawnCli, binary })
    const options = {
      cwd,
      github: { endpoint: 'https://example.test/token', repository: 'fixture/repo', branch: 'delivery', issueId: 'issue' },
      githubEnvironment: {},
      env: { ...buildChildEnv({ host: { PATH: process.env.PATH, HOME: stateDir } }), FAKE_CODEX_LOG_FILE: logFile },
      log: createLogger({ level: 'silent' }),
    }
    const planning = await adapter.start({
      ...options,
      runId: 'planning',
      prompt: 'Fix the workspace tests',
      planTask: 'Fix the workspace tests',
      toolApproval: new ToolApprovalGate('planning', { isLive: () => true }),
    })
    const events: AgentEvent[] = []
    for await (const event of planning.events()) events.push(event)
    expect(events.at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded', stopReason: 'plan_finished' })
    expect(events).toContainEqual({ type: 'chunk', chunk: { type: 'text-delta', id: 'plan-1', delta: '1. Inspect the repository' } })
    expect(events).toContainEqual(expect.objectContaining({ type: 'chunk', chunk: expect.objectContaining({
      type: 'data-available-commands', data: expect.objectContaining({ commands: expect.arrayContaining([
        expect.objectContaining({ name: 'plan', input: { hint: '<task>' } }),
      ]) }),
    }) }))
    const revisedPrompt = 'Revise the plan to cover deployment too'
    const revision = await adapter.start({
      ...options,
      env: { ...options.env, FAKE_CODEX_RESUME_PLAN: '1' },
      runId: 'plan-revision',
      prompt: revisedPrompt,
      continueSession: { sessionId: planning.sessionId!, runId: 'planning', message: revisedPrompt,
        followUpControl: { kind: 'plan', task: revisedPrompt } },
      toolApproval: new ToolApprovalGate('plan-revision', { isLive: () => true }),
    })
    const revisedEvents: AgentEvent[] = []
    for await (const event of revision.events()) revisedEvents.push(event)
    expect(revisedEvents.at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded', stopReason: 'plan_finished' })

    const implementation = await adapter.start({
      ...options,
      env: { ...options.env, FAKE_CODEX_RESUME_PLAN: '1' },
      runId: 'implementation',
      prompt: 'Implement the plan',
      continueSession: { sessionId: revision.sessionId!, runId: 'plan-revision', message: 'Implement the plan' },
      toolApproval: new ToolApprovalGate('implementation', { isLive: () => true }),
    })
    for await (const event of implementation.events()) expect(event.type).toBeTruthy()
    const calls = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    const threads = calls.filter(call => call.method === 'thread/start' || call.method === 'thread/resume')
    expect(threads.map(call => call.params.sandbox)).toEqual(['read-only', 'read-only', 'danger-full-access'])
    const instructions = threads.map(call => call.params.developerInstructions)
    for (const plan of instructions.slice(0, 2))
      expect(plan).not.toMatch(/submit|report_blocked|pull request|push HEAD|full access|Network access is open/)
    expect(instructions[2]).toMatch(/push HEAD to delivery/)
    expect(instructions[2]).toContain('submit')
    const turns = calls.filter(call => call.method === 'turn/start').map(call => call.params)
    expect(turns).toEqual([
      expect.objectContaining({
        input: [{ type: 'text', text: 'Fix the workspace tests', text_elements: [] }],
        collaborationMode: { mode: 'plan', settings: { model: 'gpt-5.3-codex', reasoning_effort: null, developer_instructions: null } },
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
      }),
      expect.objectContaining({
        input: [{ type: 'text', text: revisedPrompt, text_elements: [] }],
        collaborationMode: expect.objectContaining({ mode: 'plan' }),
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
      }),
      expect.objectContaining({
        input: [{ type: 'text', text: 'Implement the plan', text_elements: [] }],
        collaborationMode: expect.objectContaining({ mode: 'default' }),
      }),
    ])
    expect(turns[2]).not.toHaveProperty('sandboxPolicy')

    const clarification = await adapter.start({
      ...options,
      env: { ...options.env, FAKE_CODEX_PLAN_CLARIFICATION: '1' },
      runId: 'clarification',
      prompt: 'Check which workflow to plan',
      planTask: 'Check which workflow to plan',
      toolApproval: new ToolApprovalGate('clarification', { isLive: () => true }),
    })
    const clarificationEvents: AgentEvent[] = []
    for await (const event of clarification.events()) clarificationEvents.push(event)
    expect(clarificationEvents.at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded', stopReason: 'plan_finished' })
    expect(clarificationEvents).toContainEqual({ type: 'chunk', chunk: { type: 'text-delta', id: 'msg-1', delta: 'Codex received: Check which workflow to plan' } })

  })

  it.each(['codex', 'claude'])('resumes native /plan after a daemon restart without asking for delivery (%s)', async harness => {
    const stateDir = tempDir()
    const runId = 'restart-plan-' + harness
    const adapter = harness === 'codex'
      ? new CodexAdapter({ stateDir, spawnCli, binary: resolve(import.meta.dirname, 'fakes/fake-codex-commands.mjs') })
      : new ClaudeAdapter({ stateDir, binary: resolve(import.meta.dirname, 'fakes/fake-claude.mjs') })
    const session = await adapter.resume(harness === 'codex' ? 'codex-cmd-thread-1' : crypto.randomUUID(), {
      runId, cwd: await makeRepo(), planTask: 'Plan the release',
      env: buildChildEnv(), log: createLogger({ level: 'silent' }),
      toolApproval: new ToolApprovalGate(runId, { isLive: () => true }),
    })
    const events: AgentEvent[] = []
    for await (const event of session.events()) events.push(event)
    const output = events.flatMap(event => event.type === 'chunk' && event.chunk.type === 'text-delta' ? [event.chunk.delta] : []).join('')
    expect(output).toContain('read-only plan')
    expect(output).not.toContain('submit')
    expect(events.at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded', stopReason: 'plan_finished' })
  })

  it.each(['plan', 'default', 'foreign', 'stale', 'secret', 'unattended', 'revoked'])('answers only a live Codex request on its own RPC (%s)', async scenario => {
    const stateDir = tempDir()
    const logFile = join(stateDir, 'rpc.jsonl')
    const adapter = new CodexAdapter({ stateDir, spawnCli, binary: resolve(import.meta.dirname, 'fakes/fake-codex-commands.mjs') })
    const runId = 'question-' + scenario
    const plan = scenario !== 'default' && scenario !== 'unattended'
    let live = true
    const session = await adapter.start({
      runId, cwd: await makeRepo(), prompt: 'Check the workflow', planTask: plan ? 'Check the workflow' : undefined,
      nativeInput: scenario !== 'unattended',
      env: { ...buildChildEnv(), FAKE_CODEX_LOG_FILE: logFile,
        FAKE_CODEX_PLAN_CLARIFICATION: ['foreign', 'stale', 'secret'].includes(scenario) ? scenario : 'native' },
      log: createLogger({ level: 'silent' }),
      toolApproval: new ToolApprovalGate(runId, { isLive: () => live }),
    })
    const answers = { location: { answers: ['In CI'] }, scope: { answers: ['Release'] } }
    const method = 'item/tool/requestUserInput'
    let asked = 0
    try {
      const events: AgentEvent[] = []
      for await (const event of session.events()) {
        events.push(event)
        if (event.type !== 'input') continue
        asked++
        expect(event.pending.request).toEqual({ method, requestId: 'fixture-question', params: {
          threadId: session.sessionId, turnId: 'turn-1', itemId: 'fixture-question', isBlocking: true, autoResolutionMs: null,
          questions: [
            { id: 'scope', header: 'Scope', question: 'Which workflow should the plan cover?', isSecret: false, isOther: false,
              options: [{ label: 'Build', description: 'Compile the project' }, { label: 'Release', description: 'Publish the build' }] },
            { id: 'location', header: 'Location', question: 'Where?', isSecret: false, isOther: true, options: null },
          ],
        } })
        if (scenario === 'revoked') live = false
        expect(event.pending.reply({ method, requestId: 'fixture-question', answers })).toBe(true)
      }
      expect(asked).toBe(['plan', 'default', 'revoked'].includes(scenario) ? 1 : 0)
      const calls = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      expect(calls.filter(call => call.id === 'native-question')).toEqual([
        { id: 'native-question', result: { answers: ['plan', 'default'].includes(scenario) ? answers : {} } },
      ])
      expect(calls.filter(call => call.method === 'turn/start' || call.method === 'turn/steer')).toHaveLength(1)
      expect(calls).toContainEqual({ nativeInputEnabled: scenario === 'default' })
      expect(events.at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded', ...(plan && { stopReason: 'plan_finished' }) })
    } finally { await session.detach?.() }
  })

  it("CodexAdapter rewrites discovered skills/list /<skill> invocations to $<skill> on active send and resumed continuation (#3333)", async () => {
    const known = new Set(["deploy-check"])
    expect(rewriteCodexSkillSlash("/deploy-check staging", { name: "deploy-check", args: "staging" }, known)).toBe("$deploy-check staging")
    expect(rewriteCodexSkillSlash("/deploy-check", { name: "deploy-check" }, known)).toBe("$deploy-check")
    expect(rewriteCodexSkillSlash("/unknown foo", { name: "unknown", args: "foo" }, known)).toBe("/unknown foo")
    expect(rewriteCodexSkillSlash("/review src", { name: "review", args: "src" }, new Set(["review"]))).toBe("/review src")

    const binary = resolve(import.meta.dirname, "fakes/fake-codex-commands.mjs")
    chmodSync(binary, 0o755)
    const stateDir = tempDir("mikka-codex-skill-rewrite-")
    const logFile = join(stateDir, "codex-skill-rpc.jsonl")
    const cwd = await makeRepo()
    const adapter = new CodexAdapter({ stateDir, spawnCli, binary })

    const session = await adapter.start({
      runId: "codex-skill-run-1",
      cwd,
      prompt: "KEEP_OPEN",
      env: { ...buildChildEnv({ host: { PATH: process.env.PATH, HOME: stateDir } }), FAKE_CODEX_LOG_FILE: logFile },
      log: createLogger({ level: "silent" }),
      toolApproval: new ToolApprovalGate("codex-skill-run-1", { isLive: () => true }),
    })
    const events: AgentEvent[] = []
    const done = (async () => {
      for await (const event of session.events()) events.push(event)
    })()

    const deadline = Date.now() + 8_000
    while (
      Date.now() < deadline &&
      !events.some(
        e => e.type === "chunk" && e.chunk.type === "data-available-commands" && e.chunk.data.commands.some(c => c.name === "deploy-check"),
      )
    ) {
      await new Promise(r => setTimeout(r, 25))
    }

    await session.send("/deploy-check staging", { slashCommand: { name: "deploy-check", args: "staging" } })
    await done

    // Resumed continuation with followUpControl: { kind: 'slash', name: 'deploy-check', args: 'prod' }
    const resumed = await adapter.start({
      runId: "codex-skill-run-2",
      cwd,
      prompt: "Full brief",
      continueSession: {
        sessionId: session.sessionId,
        runId: "codex-skill-run-1",
        message: "/deploy-check prod",
        followUpControl: { kind: "slash", name: "deploy-check", args: "prod" },
      },
      env: { ...buildChildEnv({ host: { PATH: process.env.PATH, HOME: stateDir } }), FAKE_CODEX_LOG_FILE: logFile },
      log: createLogger({ level: "silent" }),
      toolApproval: new ToolApprovalGate("codex-skill-run-2", { isLive: () => true }),
    })
    const resumedEvents: AgentEvent[] = []
    for await (const event of resumed.events()) resumedEvents.push(event)

    const calls = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map(line => JSON.parse(line) as { method: string; params?: { input?: { text?: string }[] } })
    const steeredTexts = calls.filter(c => c.method === "turn/steer").map(c => c.params?.input?.[0]?.text)
    const startedTexts = calls.filter(c => c.method === "turn/start").map(c => c.params?.input?.[0]?.text)
    expect(steeredTexts).toContain("$deploy-check staging")
    expect(startedTexts).toContain("$deploy-check prod")
    expect([...steeredTexts, ...startedTexts].some(t => t?.startsWith("/deploy-check"))).toBe(false)
    expect(resumedEvents.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded" })
  })

  it("CodexAdapter active session.send awaits delayed skills/list and preserves canonical skill casing (#3333)", async () => {
    const canonicalMap = new Map([["deploy-check", "Deploy-Check"]])
    expect(rewriteCodexSkillSlash("/deploy-check prod", { name: "deploy-check", args: "prod" }, canonicalMap)).toBe("$Deploy-Check prod")
    expect(rewriteCodexSkillSlash("/DEPLOY-CHECK", { name: "DEPLOY-CHECK" }, new Map([["deploy-check", "deploy-check"]]))).toBe("$deploy-check")

    const binary = resolve(import.meta.dirname, "fakes/fake-codex-commands.mjs")
    chmodSync(binary, 0o755)
    const stateDir = tempDir("mikka-codex-skill-race-")
    const logFile = join(stateDir, "codex-skill-race-rpc.jsonl")
    const cwd = await makeRepo()
    const adapter = new CodexAdapter({ stateDir, spawnCli, binary })

    const session = await adapter.start({
      runId: "codex-skill-race-1",
      cwd,
      prompt: "KEEP_OPEN",
      env: {
        ...buildChildEnv({ host: { PATH: process.env.PATH, HOME: stateDir } }),
        FAKE_CODEX_LOG_FILE: logFile,
        FAKE_CODEX_SKILLS_DELAY_MS: "150",
      },
      log: createLogger({ level: "silent" }),
      toolApproval: new ToolApprovalGate("codex-skill-race-1", { isLive: () => true }),
    })
    const events: AgentEvent[] = []
    const done = (async () => {
      for await (const event of session.events()) events.push(event)
    })()

    // Send immediately without waiting for data-available-commands to arrive first.
    await session.send("/DEPLOY-CHECK staging", { slashCommand: { name: "DEPLOY-CHECK", args: "staging" } })
    await done

    const calls = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map(line => JSON.parse(line) as { method: string; params?: { input?: { text?: string }[] } })
    const steeredTexts = calls.filter(c => c.method === "turn/steer").map(c => c.params?.input?.[0]?.text)
    expect(steeredTexts).toContain("$deploy-check staging")
    expect(steeredTexts.some(t => t?.startsWith("/DEPLOY-CHECK") || t?.startsWith("$DEPLOY-CHECK"))).toBe(false)
    expect(events.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded" })
  })
})

it.each(['new', 'existing'] as const)("keeps an admitted Codex goal alive across its native turns on a %s thread", async kind => {
  const binary = resolve(import.meta.dirname, "fakes/fake-codex-commands.mjs")
  const stateDir = tempDir("mikka-codex-goal-")
  const logFile = join(stateDir, "received.jsonl")
  const cwd = await makeRepo()
  const adapter = new CodexAdapter({ stateDir, binary, spawnCli })
  const goal = { id: "f1e7993a-41b9-4d0f-90db-8644272aefd9", objective: "Verify the scripted fixture", tokenBudget: 500 }
  const env = buildChildEnv({ host: { PATH: process.env.PATH, HOME: stateDir } })
  const log = createLogger({ level: "silent" })
  let continueSession: { sessionId: string; runId: string; message: string } | undefined
  if (kind === 'existing') {
    const seed = await adapter.start({ runId: 'earlier-goal-context', cwd, env, log, prompt: 'Earlier owner turn',
      toolApproval: new ToolApprovalGate('earlier-goal-context', { isLive: () => true }) })
    for await (const event of seed.events()) if (event.type === 'exit') expect(event.outcome).toBe('succeeded')
    continueSession = { sessionId: seed.sessionId, runId: 'earlier-goal-context', message: 'Continue the same thread' }
  }
  const session = await adapter.start({
    runId: "goal-1",
    cwd,
    prompt: "Ordinary brief",
    codexGoal: goal,
    continueSession,
    env: { ...env, FAKE_CODEX_LOG_FILE: logFile },
    log,
    toolApproval: new ToolApprovalGate("goal-1", { isLive: () => true }),
  })

  const events: AgentEvent[] = []
  for await (const event of session.events()) events.push(event)
  const chunks = events.flatMap(event => event.type === "chunk" ? [event.chunk] : [])
  const progress = [
    { goalId: goal.id, status: "active", tokensUsed: 0, timeUsedSeconds: 0 },
    { goalId: goal.id, status: "active", tokensUsed: 12, timeUsedSeconds: 1 },
    { goalId: goal.id, status: "complete", tokensUsed: 23, timeUsedSeconds: 2 },
    { goalId: goal.id, status: "complete", tokensUsed: 24, timeUsedSeconds: 2 },
  ]
  expect(chunks.flatMap(chunk => chunk.type === "data-codex-goal" ? [chunk.data] : [])).toEqual(
    progress.map(data => ({ ...data, sessionId: session.sessionId })),
  )
  expect(chunks.filter(chunk => chunk.type === "data-usage")).toHaveLength(2)
  expect(events.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded", stopReason: "goal_finished" })
  expect(runStateForStop("goal_finished")).toBe("succeeded")
  const calls = readFileSync(logFile, "utf8").trim().split("\n").map(line => JSON.parse(line))
  const context = calls.findIndex(call => call.method === "thread/inject_items")
  const activation = calls.findIndex(call => call.method === "thread/goal/set")
  if (continueSession) {
    expect(session.sessionId).toBe(continueSession.sessionId)
    const existing = calls.findIndex(call => call.method === 'thread/goal/get')
    const resume = calls.findIndex(call => call.method === 'thread/resume')
    expect(existing).toBeGreaterThanOrEqual(0)
    expect(resume).toBeGreaterThan(existing)
    expect(context).toBeGreaterThan(resume)
  }
  expect(context).toBeGreaterThanOrEqual(0)
  expect(activation).toBeGreaterThan(context)
  expect(calls[context].params).toEqual({
    threadId: session.sessionId, items: [{ type: "message", role: "user", content: [{ type: "input_text", text: continueSession?.message ?? 'Ordinary brief' }] }],
  })
  expect(calls.filter(call => call.method === "thread/goal/set")).toMatchObject([
    { method: "thread/goal/set", params: { objective: goal.objective, tokenBudget: goal.tokenBudget, status: "active", origin: "user", threadId: session.sessionId } },
  ])
  expect(calls.some(call => call.method === "turn/start")).toBe(false)

  if (continueSession) {
    const refusedLog = join(stateDir, 'goal-refusal.jsonl')
    await expect(adapter.start({ runId: 'goal-refused', cwd, prompt: 'Refused brief', codexGoal: goal, continueSession, log,
      env: { ...env, FAKE_CODEX_LOG_FILE: refusedLog, FAKE_CODEX_EXISTING_GOAL: '1' },
      toolApproval: new ToolApprovalGate('goal-refused', { isLive: () => true }),
    })).rejects.toThrow('The Codex thread already has a Goal')
    const refused = readFileSync(refusedLog, 'utf8').trim().split('\n').map(line => JSON.parse(line).method)
    expect(refused).toContain('thread/goal/get')
    expect(refused).not.toContain('thread/resume')
    expect(refused).not.toContain('thread/goal/set')
    expect(refused).not.toContain('turn/start')
  }
})

it('restores the paused Goal with its remaining budget before opening the original thread', async () => {
  const binary = resolve(import.meta.dirname, 'fakes/fake-codex-commands.mjs')
  const stateDir = tempDir('mikka-codex-goal-resume-')
  const logFile = join(stateDir, 'received.jsonl')
  const cwd = await makeRepo()
  const adapter = new CodexAdapter({ stateDir, binary, spawnCli })
  const env = buildChildEnv({ host: { PATH: process.env.PATH, HOME: stateDir } })
  const log = createLogger({ level: 'silent' })
  const goal = { id: 'f1e7993a-41b9-4d0f-90db-8644272aefd9', objective: 'Verify the scripted fixture', tokenBudget: 500 }
  const paused = await adapter.start({ runId: 'goal-to-resume', cwd, env: { ...env, FAKE_CODEX_HOLD_GOAL: '1' }, log,
    prompt: goal.objective, codexGoal: goal, toolApproval: new ToolApprovalGate('goal-to-resume', { isLive: () => true }) })
  for await (const event of paused.events()) {
    if (event.type === 'chunk' && event.chunk.type === 'data-codex-goal' && event.chunk.data.status === 'active' && event.chunk.data.tokensUsed === 12)
      await paused.pauseGoal!(goal.id)
    if (event.type === 'exit') expect(event.stopReason).toBe('goal_stopped')
  }
  const priorUsage = { tokensUsed: 12, timeUsedSeconds: 1 }
  const resumeOptions = { cwd, log, prompt: goal.objective, codexGoal: { ...goal, priorUsage } }
  const refused = await adapter.start({ ...resumeOptions, runId: 'refused-resume', env: { ...env, FAKE_CODEX_REFUSE_THREAD_RESUME: '1' },
    continueSession: { sessionId: paused.sessionId, runId: 'goal-to-resume', message: goal.objective },
    toolApproval: new ToolApprovalGate('refused-resume', { isLive: () => true }) })
  const refusedEvents: AgentEvent[] = []
  for await (const event of refused.events()) refusedEvents.push(event)
  expect(refusedEvents.flatMap(event => event.type === 'chunk' && event.chunk.type === 'data-codex-goal' ? [event.chunk.data] : []))
    .toEqual([{ goalId: goal.id, sessionId: paused.sessionId, status: 'paused', ...priorUsage }])
  expect(refusedEvents.at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded', stopReason: 'goal_stopped' })
  const session = await adapter.start({ ...resumeOptions, runId: 'resumed-goal', env: { ...env, FAKE_CODEX_LOG_FILE: logFile },
    continueSession: { sessionId: refused.sessionId, runId: 'refused-resume', message: goal.objective },
    toolApproval: new ToolApprovalGate('resumed-goal', { isLive: () => true }) })
  const events: AgentEvent[] = []
  for await (const event of session.events()) events.push(event)
  const requests = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const lifecycle = requests.filter(({ method }) => ['thread/goal/get', 'thread/goal/set', 'thread/resume', 'thread/inject_items', 'turn/start'].includes(method))
  expect(lifecycle.map(({ method }) => method)).toEqual(['thread/goal/get', 'thread/goal/set', 'thread/resume', 'thread/goal/set'])
  expect(lifecycle[1]?.params).toMatchObject({ threadId: paused.sessionId, status: 'paused', objective: goal.objective, tokenBudget: 488 })
  expect(lifecycle[3]?.params).toEqual({ threadId: paused.sessionId, status: 'active', origin: 'user' })
  expect(session.sessionId).toBe(paused.sessionId)
  expect(events.flatMap(event => event.type === 'chunk' && event.chunk.type === 'data-codex-goal' ? [event.chunk.data] : []))
    .toEqual([
      { status: 'active', tokensUsed: 12, timeUsedSeconds: 1 },
      { status: 'active', tokensUsed: 24, timeUsedSeconds: 2 },
      { status: 'complete', tokensUsed: 35, timeUsedSeconds: 3 },
      { status: 'complete', tokensUsed: 36, timeUsedSeconds: 3 },
    ].map(receipt => ({ goalId: goal.id, sessionId: paused.sessionId, ...receipt })))
  expect(events.at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded', stopReason: 'goal_finished' })
})

it.each([
  { pauseFailures: 0, interruptFailures: 0, paused: true },
  { pauseFailures: 1, interruptFailures: 1, paused: true },
  { pauseFailures: 3, interruptFailures: 0, paused: false },
] as const)('settles the native Goal pause with $pauseFailures pause and $interruptFailures interrupt refusals', async ({ pauseFailures, interruptFailures, paused }) => {
  const binary = resolve(import.meta.dirname, 'fakes/fake-codex-commands.mjs')
  const stateDir = tempDir('mikka-codex-goal-pause-')
  const logFile = join(stateDir, 'received.jsonl')
  const cwd = await makeRepo()
  const adapter = new CodexAdapter({ stateDir, binary, spawnCli })
  const goal = { id: 'f1e7993a-41b9-4d0f-90db-8644272aefd9', objective: 'Verify the scripted fixture', tokenBudget: 500 }
  const env = buildChildEnv({ host: { PATH: process.env.PATH, HOME: stateDir } })
  const session = await adapter.start({ runId: 'pause-native-goal', cwd, prompt: goal.objective, codexGoal: goal,
    env: { ...env, FAKE_CODEX_HOLD_GOAL: '1', FAKE_CODEX_LOG_FILE: logFile, FAKE_CODEX_GOAL_PAUSE_FAILURES: String(pauseFailures),
      FAKE_CODEX_GOAL_INTERRUPT_FAILURES: String(interruptFailures) }, log: createLogger({ level: 'silent' }),
    toolApproval: new ToolApprovalGate('pause-native-goal', { isLive: () => true }) })
  const events: AgentEvent[] = []
  for await (const event of session.events()) {
    events.push(event)
    if (event.type !== 'chunk' || event.chunk.type !== 'data-codex-goal') continue
    if (event.chunk.data.status === 'active' && event.chunk.data.tokensUsed === 12) {
      await expect(session.pauseGoal!('different-goal')).rejects.toThrow('Codex Goal is unavailable')
      await session.pauseGoal!(goal.id)
    }
  }
  const pauseReceipt = expect.objectContaining({ type: 'chunk', chunk: expect.objectContaining({
    type: 'data-codex-goal', data: { goalId: goal.id, sessionId: session.sessionId, status: 'paused', tokensUsed: 12, timeUsedSeconds: 1 },
  }) })
  if (paused) {
    expect(events).toContainEqual(pauseReceipt)
    expect(events.at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded', stopReason: 'goal_stopped' })
  } else {
    expect(events).not.toContainEqual(pauseReceipt)
    expect(events.at(-1)).toMatchObject({ type: 'exit', outcome: 'failed', error: 'Codex did not confirm the Goal pause' })
  }
  const requests = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const stop = requests.filter(request => ['thread/goal/set', 'turn/interrupt'].includes(request.method))
  expect(stop.map(request => [request.method, request.params.status ?? request.params.turnId])).toEqual([
    ['thread/goal/set', 'active'],
    ...Array.from({ length: pauseFailures + Number(paused) }, () => ['thread/goal/set', 'paused']),
    ...Array.from({ length: paused ? interruptFailures + 1 : 0 }, () => ['turn/interrupt', 'goal-turn-1']),
  ])
})
