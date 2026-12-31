// Real-process persistent session stress suite & live shell tool output streaming tests.
// Exercises real fake CLI child processes across all 3 harnesses (codex, claude_code, cursor)
// covering multi-turn PID reuse + credential rotation, mid-turn steer, idle & mid-turn SIGKILL
// crash recovery with history sync, daemon restart recovery (RunJournal + Outbox), and
// concurrent multi-session isolation with link drop/reconnect and strict gateway/MCP teardown.
import { createHash, randomUUID } from "node:crypto"
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ClaudeAdapter } from "../src/adapters/claude"
import { CodexAdapter } from "../src/adapters/codex"
import { CursorAdapter } from "../src/adapters/cursor"
import type { AgentEvent, AgentSession, StartOptions } from "../src/adapters/types"
import { spawnCli } from "../src/agents/child"
import { LocalSessions } from "../src/agents/local-sessions"
import { runPaths } from "../src/agents/run-context"
import { ToolApprovalGate } from "../src/agents/tool-approval"
import type { RunChunk } from "../src/chunks"
import { buildChildEnv } from "../src/env"
import { createLogger } from "../src/log"
import { Daemon } from "../src/main"
import { Outbox } from "../src/outbox"
import { daemonPaths } from "../src/paths"
import { RunJournal } from "../src/runs/journal"
import { RunSupervisor } from "../src/runs/supervisor"
import { WorktreeManager } from "../src/worktrees"
import { blueprintGrant, cleanupTempDirs, gatewayCredential, makeRepo, tempDir, waitFor } from "./helpers"
import { MemoryServer } from "./memory-server"

type HarnessKind = "codex" | "claude_code" | "cursor"

const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  cleanupTempDirs()
})

function fakeScript(harness: HarnessKind) {
  const file = harness === "codex" ? "fake-codex.mjs" : harness === "claude_code" ? "fake-claude.mjs" : "fake-acp.mjs"
  return resolve(import.meta.dirname, "fakes", file)
}

function makeTrackedBinary(dir: string, harness: HarnessKind, extraEnv: Record<string, string> = {}) {
  const launches = join(dir, `${harness}-launches.log`)
  const binName = harness === "cursor" ? "agent" : harness === "claude_code" ? "claude" : "codex"
  const binary = join(dir, binName)
  const exports = Object.entries(extraEnv).map(([k, v]) => `export ${k}="${v}"`).join("\n")
  writeFileSync(
    binary,
    `#!/bin/sh\n${exports ? `${exports}\n` : ""}echo $$ >> "${launches}"\nexec "${process.execPath}" "${fakeScript(harness)}" "$@"\n`,
    { mode: 0o755 },
  )
  const pids = () =>
    existsSync(launches)
      ? readFileSync(launches, "utf8").trim().split("\n").filter(Boolean).map(Number)
      : []
  return { binary, pids }
}

function isProcessGone(pid: number) {
  try {
    process.kill(pid, 0)
    return false
  } catch {
    return true
  }
}

async function startUpstreamProbe() {
  const requests: Array<{ path: string; auth?: string; apiKey?: string }> = []
  const server = createServer((req, res) => {
    requests.push({
      path: req.url ?? "",
      auth: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
      apiKey: typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined,
    })
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise<void>((accept) => server.listen(0, "127.0.0.1", accept))
  cleanups.push(() => new Promise<void>((accept) => server.close(() => accept())))
  const port = (server.address() as AddressInfo).port
  return {
    requests,
    baseUrl: (protocol: "openai" | "anthropic") =>
      `http://127.0.0.1:${port}/api/model-gateway/${protocol === "openai" ? "openai/v1" : "anthropic"}`,
  }
}

function createHarnessAdapter(harness: HarnessKind, stateDir: string, binary: string) {
  if (harness === "codex") return new CodexAdapter({ stateDir, binary, spawnCli })
  if (harness === "claude_code") return new ClaudeAdapter({ stateDir, binary })
  return new CursorAdapter({ stateDir, binary })
}

async function drainSession(session: AgentSession) {
  const events: AgentEvent[] = []
  for await (const event of session.events()) events.push(event)
  return events
}

function extractText(events: AgentEvent[]) {
  return events
    .flatMap((event) => (event.type === "chunk" && event.chunk.type === "text-delta" ? [event.chunk.delta] : []))
    .join("")
}

function historyFilePath(stateDir: string, harness: HarnessKind, runId: string, sessionId: string) {
  const { runDir } = runPaths(stateDir, runId)
  if (harness === "codex") return join(runDir, "codex-home", "sessions", `${sessionId}.jsonl`)
  if (harness === "claude_code") return join(runDir, "native-home", ".claude", "projects", `${sessionId}.jsonl`)
  return join(runDir, "cursor-home", "chats", sessionId)
}

async function createManagedFixture(harness: HarnessKind) {
  const root = tempDir(`stress-${harness}-`)
  const stateDir = join(root, "adapters")
  const cwd = await makeRepo()
  const { binary, pids } = makeTrackedBinary(root, harness)
  const adapter = createHarnessAdapter(harness, stateDir, binary)
  const sessions = new LocalSessions()
  const rawStart = sessions.start.bind(sessions)
  sessions.start = async (...args) => {
    const session = await rawStart(...args)
    cleanups.push(() => session.detach?.())
    return session
  }
  cleanups.push(() => sessions.stop())

  const baseEnv = (runId: string) => ({
    ...buildChildEnv({ runId }),
    HOME: root,
    ...(harness === "claude_code" ? { FAKE_CLAUDE_ENFORCE_HISTORY: "1" } : {}),
  })

  const makeOptions = (runId: string, overrides: Partial<StartOptions> = {}): StartOptions => ({
    runId,
    cwd,
    prompt: "SUBMIT",
    model: "stress-model",
    nativeInput: harness !== "cursor",
    env: baseEnv(runId),
    log: createLogger({ level: "silent" }),
    toolApproval: new ToolApprovalGate(runId, { isLive: (id) => id === runId }),
    ...overrides,
  })

  return { root, stateDir, cwd, binary, pids, adapter, sessions, makeOptions }
}

describe("Live shell tool output streaming end-to-end", () => {
  it("streams Codex commandExecution outputDelta as throttled, 4KB tail-capped, secret-masked preliminary chunks through RunSupervisor", async () => {
    const root = tempDir("stream-codex-")
    const repo = { repoId: "repo-1", name: "sandbox", path: await makeRepo() }
    const server = new MemoryServer("dev-stream")
    server.addRepo("dev-stream", repo)
    const link = server.link()
    const log = createLogger({ level: "silent" })
    const secretA = "ws_secret_alpha_0123456789"
    const secretB = "ws_secret_bravo_9876543210"
    const runId = server.queueRun("dev-stream", {
      issueId: "issue-stream",
      blueprint: blueprintGrant(),
      modelCredential: gatewayCredential("openai"),
      repoId: "repo-1",
      baseBranch: "main",
      harness: "codex",
      prompt: `STRESS_STREAM_SHELL ${JSON.stringify({ secretA, secretB })}`,
      taskEnv: { SECRET_A: secretA, SECRET_B: secretB },
      taskSecretNames: ["SECRET_A", "SECRET_B"],
    })
    const assignment = await link.claimRun("dev-stream", runId)
    const journal = new RunJournal(join(root, "runs.json"))
    const outboxDir = join(root, "outbox")
    const outbox = new Outbox(outboxDir, link, log, 60_000)
    const worktrees = new WorktreeManager(join(root, "worktrees"))
    const adapter = new CodexAdapter({
      stateDir: join(root, "adapters"),
      binary: fakeScript("codex"),
      spawnCli,
    })
    const supervisor = new RunSupervisor({
      adapterStateDir: join(root, "adapters"),
      journal,
      outbox,
      worktrees,
      adapters: new Map([["codex", adapter]]),
      repository: () => repo,
      prepareRepository: async () => {},
      prepareRunToolApproval: async (claim) => new ToolApprovalGate(claim.runId, { isLive: () => true }),
      baseRef: async () => "main",
      log,
    })
    cleanups.push(async () => {
      await supervisor.stop()
      await outbox.close()
    })

    supervisor.start(assignment)
    await supervisor.idle()
    await outbox.flushAll()

    const chunks = server.chunksFor(runId)
    const serialized = JSON.stringify(chunks)
    expect(serialized).not.toContain(secretA)
    expect(serialized).not.toContain(secretA.slice(-12))
    expect(serialized).not.toContain(secretB)
    expect(serialized).not.toContain(secretB.slice(0, 12))
    expect(serialized).not.toContain("FOREIGN_IGNORED")
    expect(serialized).not.toContain("STALE_IGNORED")
    expect(serialized).not.toContain("UUUUUUUU")
    expect(serialized).not.toContain("LLLLLLLL")
    expect(chunks.some((c) => c.type === "tool-output-available" && c.toolCallId === "cmd-unstarted")).toBe(false)

    const toolOutputs = chunks.filter(
      (c): c is Extract<RunChunk, { type: "tool-output-available" }> =>
        c.type === "tool-output-available" && c.toolCallId === "cmd-stream-1",
    )
    const preliminary = toolOutputs.filter((c) => c.preliminary === true)
    const final = toolOutputs.filter((c) => !c.preliminary)

    expect(preliminary.length).toBeGreaterThanOrEqual(2)
    expect(final).toHaveLength(1)
    for (const part of preliminary) {
      expect(part).not.toHaveProperty("toolDurationMs")
      expect(typeof part.output).toBe("string")
      expect((part.output as string).length).toBeLessThanOrEqual(4096)
    }
    expect(preliminary[0]!.output).toContain("[secret:SECRET_A]")
    const lastPreliminary = preliminary.at(-1)!
    expect(lastPreliminary.outputTruncated).toBe(true)
    expect((lastPreliminary.output as string).length).toBe(4096)
    expect((lastPreliminary.output as string).endsWith("STREAM_TAIL\n")).toBe(true)
    expect(final[0]!.toolDurationMs).toBeGreaterThanOrEqual(0)
    expect(final[0]!.outputTruncated).toBe(true)
    expect(final[0]!.output).toMatchObject({ exitCode: 0 })
    const finalText = (final[0]!.output as { output: string }).output
    expect(finalText.endsWith("FINAL_END")).toBe(true)
    expect(finalText).toContain("[secret:SECRET_A]")
  }, 20_000)

  it("streams Cursor ACP in-progress tool output through RunSupervisor with workspace secret masking and final toolDurationMs", async () => {
    const root = tempDir("stream-cursor-")
    const repo = { repoId: "repo-1", name: "sandbox", path: await makeRepo() }
    const server = new MemoryServer("dev-cursor-stream")
    server.addRepo("dev-cursor-stream", repo)
    const link = server.link()
    const log = createLogger({ level: "silent" })
    const secret = "ws_cursor_secret_55555555"
    const runId = server.queueRun("dev-cursor-stream", {
      issueId: "issue-cursor-stream",
      blueprint: blueprintGrant(),
      repoId: "repo-1",
      baseBranch: "main",
      harness: "cursor",
      prompt: "ACP_CONTRACT " + JSON.stringify({
        updates: [
          { sessionUpdate: "tool_call", toolCallId: "acp-cmd-1", kind: "execute", title: "Run tests", rawInput: { command: "pnpm test" } },
          { sessionUpdate: "tool_call_update", toolCallId: "acp-cmd-1", status: "in_progress", rawOutput: `${"k".repeat(4200)}leaked=${secret}\n` },
          { sessionUpdate: "tool_call_update", toolCallId: "acp-cmd-1", status: "completed", rawOutput: { exitCode: 0, output: `ok ${secret}` } },
        ],
      }),
      taskEnv: { CURSOR_WS_SECRET: secret },
      taskSecretNames: ["CURSOR_WS_SECRET"],
    })
    const assignment = await link.claimRun("dev-cursor-stream", runId)
    const journal = new RunJournal(join(root, "runs.json"))
    const outbox = new Outbox(join(root, "outbox"), link, log, 60_000)
    const worktrees = new WorktreeManager(join(root, "worktrees"))
    const adapter = new CursorAdapter({ stateDir: join(root, "adapters"), binary: fakeScript("cursor") })
    const supervisor = new RunSupervisor({
      adapterStateDir: join(root, "adapters"),
      journal,
      outbox,
      worktrees,
      adapters: new Map([["cursor", adapter]]),
      repository: () => repo,
      prepareRepository: async () => {},
      baseRef: async () => "main",
      log,
    })
    cleanups.push(async () => {
      await supervisor.stop()
      await outbox.close()
    })

    supervisor.start(assignment)
    await supervisor.idle()
    await outbox.flushAll()

    const chunks = server.chunksFor(runId)
    expect(JSON.stringify(chunks)).not.toContain(secret)
    const outputs = chunks.filter(
      (c): c is Extract<RunChunk, { type: "tool-output-available" }> =>
        c.type === "tool-output-available" && c.toolCallId === "acp-cmd-1",
    )
    const preliminary = outputs.filter((c) => c.preliminary === true)
    const final = outputs.filter((c) => !c.preliminary)
    expect(preliminary).toHaveLength(1)
    expect(preliminary[0]).not.toHaveProperty("toolDurationMs")
    expect(preliminary[0]!.outputTruncated).toBe(true)
    expect((preliminary[0]!.output as string)).toContain("leaked=[secret:CURSOR_WS_SECRET]\n")
    expect(final).toHaveLength(1)
    expect(final[0]!.toolDurationMs).toBeGreaterThanOrEqual(0)
    expect(final[0]!.output).toEqual({ exitCode: 0, output: "ok [secret:CURSOR_WS_SECRET]" })
  }, 20_000)
})

describe("Invariant 1: Continuous multi-turn reuse (3+ turns) across all 3 harnesses", () => {
  it.each(["codex", "claude_code"] as const)(
    "%s reuses the exact same child PID across 3 turns with rotated SessionGateway + SessionMcp + GitHub credentials and zero key leaks",
    async (harness) => {
      const f = await createManagedFixture(harness)
      const upstream = await startUpstreamProbe()
      const protocol = harness === "codex" ? "openai" : "anthropic"
      const keys = ["mkg_" + "1".repeat(43), "mkg_" + "2".repeat(43), "mkg_" + "3".repeat(43)]
      const gatewayCreds: string[] = []
      const observedPids: number[] = []
      const observedGh: Array<string | null> = []
      let gatewayUrl = ""
      let sessionId = ""

      for (let i = 0; i < 3; i++) {
        const runId = `reuse-${harness}-${i + 1}`
        const ghDir = tempDir(`gh-${i + 1}-`)
        writeFileSync(join(ghDir, "fixture"), `gh-turn-${i + 1}`)
        const opts = f.makeOptions(runId, {
          prompt: "STRESS_GATEWAY SUBMIT",
          modelCredential: { kind: "provider", protocol, baseUrl: upstream.baseUrl(protocol), key: keys[i]! },
          github: { endpoint: "https://example.invalid", repository: "owner/repo", issueId: null },
          githubEnvironment: { GH_CONFIG_DIR: ghDir },
          onCredential: (name, value) => {
            if (name === "SESSION_GATEWAY_KEY") gatewayCreds.push(value)
          },
          ...(i > 0
            ? {
                continueSession: {
                  runId: `reuse-${harness}-${i}`,
                  sessionId,
                  message: "STRESS_GATEWAY SUBMIT",
                },
              }
            : {}),
        })

        const session = await f.sessions.start(f.adapter, opts, f.stateDir)
        if (i === 0) sessionId = session.sessionId
        expect(session.sessionId).toBe(sessionId)

        const events = await drainSession(session)
        expect(events.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded", sessionIdle: true })
        expect(existsSync(join(f.stateDir, "runs", runId, "handoff.json"))).toBe(true)

        const parsed = JSON.parse(extractText(events)) as {
          pid: number
          status: number
          baseUrl: string
          keySha: string
          ghFixture: string | null
        }
        observedPids.push(parsed.pid)
        observedGh.push(parsed.ghFixture)
        gatewayUrl = parsed.baseUrl

        // Raw upstream keys never reach the child CLI environment.
        for (const rawKey of keys) {
          expect(parsed.keySha).not.toBe(createHash("sha256").update(rawKey).digest("hex"))
        }

        // Between turns (while idle), SessionGateway MUST fail closed (503) and reject bad auth (401).
        const localSecret = gatewayCreds.at(-1)!
        const idleRes = await fetch(`${gatewayUrl}/${protocol === "openai" ? "responses" : "v1/messages"}`, {
          method: "POST",
          headers: protocol === "openai" ? { authorization: `Bearer ${localSecret}` } : { "x-api-key": localSecret },
          body: "{}",
        })
        expect(idleRes.status).toBe(503)
        const unauthRes = await fetch(`${gatewayUrl}/${protocol === "openai" ? "responses" : "v1/messages"}`, {
          method: "POST",
          headers: { authorization: "Bearer wrong-secret" },
          body: "{}",
        })
        expect(unauthRes.status).toBe(401)
      }

      // Single child PID across all 3 turns, rotated upstream credentials in exact order.
      expect(f.pids()).toHaveLength(1)
      expect(new Set(observedPids)).toEqual(new Set(f.pids()))
      expect(observedGh).toEqual(["gh-turn-1", "gh-turn-2", "gh-turn-3"])
      expect(upstream.requests).toHaveLength(3)
      if (protocol === "openai") {
        expect(upstream.requests.map((r) => r.auth)).toEqual(keys.map((k) => `Bearer ${k}`))
      } else {
        expect(upstream.requests.map((r) => r.apiKey)).toEqual(keys)
      }

      const [childPid] = f.pids()
      await f.sessions.stop()
      expect(isProcessGone(childPid!)).toBe(true)
    },
    25_000,
  )

  it("cursor ACP reuses the exact same child PID across 3 turns with independent SessionMcp handoffs", async () => {
    const f = await createManagedFixture("cursor")
    let sessionId = ""

    for (let i = 0; i < 3; i++) {
      const runId = `reuse-cursor-${i + 1}`
      const session = await f.sessions.start(
        f.adapter,
        f.makeOptions(runId, {
          prompt: "SUBMIT",
          ...(i > 0 ? { continueSession: { runId: `reuse-cursor-${i}`, sessionId, message: "SUBMIT" } } : {}),
        }),
        f.stateDir,
      )
      if (i === 0) sessionId = session.sessionId
      expect(session.sessionId).toBe(sessionId)
      const events = await drainSession(session)
      expect(events.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded", sessionIdle: true })
      expect(existsSync(join(f.stateDir, "runs", runId, "handoff.json"))).toBe(true)
    }

    expect(f.pids()).toHaveLength(1)
    const [childPid] = f.pids()
    await f.sessions.stop()
    expect(isProcessGone(childPid!)).toBe(true)
  }, 20_000)
})

describe("Invariant 2: Mid-turn Steer across all 3 harnesses", () => {
  it.each(["codex", "claude_code", "cursor"] as const)(
    "%s delivers a live mid-turn interjection without restarting the process or duplicating output, then reuses the same PID",
    async (harness) => {
      const f = await createManagedFixture(harness)
      const releaseFile = join(f.root, "release-turn-1")
      const prompt1 =
        harness === "cursor"
          ? `STRESS_HOLD ${JSON.stringify({ releaseFile, label: "turn1" })}`
          : "WAIT initial-stream"

      const s1 = await f.sessions.start(f.adapter, f.makeOptions("steer-1", { prompt: prompt1 }), f.stateDir)
      const events1: AgentEvent[] = []
      let steered = false
      let textSoFar = ""

      for await (const event of s1.events()) {
        events1.push(event)
        if (event.type === "chunk" && event.chunk.type === "text-delta") {
          textSoFar += event.chunk.delta
          if (!steered && (textSoFar.includes("WAIT initial-stream") || textSoFar.includes("waiting for you") || textSoFar.includes("streaming:turn1"))) {
            steered = true
            if (harness === "codex") {
              await s1.send("STRESS_STEER:pivot-now", { mode: "steer" })
            } else if (harness === "claude_code") {
              await s1.send("pivot-now")
            } else {
              await s1.send("pivot-now")
              writeFileSync(releaseFile, "go\n")
            }
          }
        }
      }

      expect(steered).toBe(true)
      expect(events1.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded", sessionIdle: true })
      const fullText = extractText(events1)
      expect(fullText).toContain("pivot-now")
      // Initial streamed banner appeared exactly once (zero duplication).
      const initialMarker = harness === "codex" ? "on it: WAIT initial-stream" : harness === "claude_code" ? "waiting for you" : "streaming:turn1"
      expect(fullText.split(initialMarker).length - 1).toBe(1)
      expect(f.pids()).toHaveLength(1)

      // Follow-up turn continues on the exact same live process.
      const s2 = await f.sessions.start(
        f.adapter,
        f.makeOptions("steer-2", {
          continueSession: { runId: "steer-1", sessionId: s1.sessionId, message: "SUBMIT" },
        }),
        f.stateDir,
      )
      expect(s2.sessionId).toBe(s1.sessionId)
      const events2 = await drainSession(s2)
      expect(events2.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded", sessionIdle: true })
      expect(f.pids()).toHaveLength(1)
    },
    20_000,
  )
})

describe("Invariant 3: External Crash Recovery (SIGKILL while idle AND mid-turn) across all 3 harnesses", () => {
  it.each(["codex", "claude_code", "cursor"] as const)(
    "%s recovers from external SIGKILL while IDLE after 2 warm turns via native resume with verified history sync",
    async (harness) => {
      const f = await createManagedFixture(harness)
      // Turn 1 -> idle (PID1)
      const s1 = await f.sessions.start(f.adapter, f.makeOptions("idle-1", { prompt: "SUBMIT" }), f.stateDir)
      const e1 = await drainSession(s1)
      expect(e1.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded", sessionIdle: true })
      expect(f.pids()).toHaveLength(1)

      // Turn 2 -> reuses PID1 -> idle (history still lives in idle-1 until syncHistoryAfterDetach!)
      const s2 = await f.sessions.start(
        f.adapter,
        f.makeOptions("idle-2", {
          continueSession: { runId: "idle-1", sessionId: s1.sessionId, message: "SUBMIT" },
        }),
        f.stateDir,
      )
      const e2 = await drainSession(s2)
      expect(e2.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded", sessionIdle: true })
      expect(f.pids()).toHaveLength(1)
      const [pid1] = f.pids()

      // External SIGKILL while idle.
      process.kill(pid1!, "SIGKILL")
      await waitFor(() => isProcessGone(pid1!), 5_000)

      // Turn 3 falls back automatically to native Resume (thread/resume / --resume / session/load).
      const s3 = await f.sessions.start(
        f.adapter,
        f.makeOptions("idle-3", {
          continueSession: { runId: "idle-2", sessionId: s1.sessionId, message: "SUBMIT recovered-idle" },
        }),
        f.stateDir,
      )
      expect(s3.sessionId).toBe(s1.sessionId)
      const e3 = await drainSession(s3)
      expect(e3.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded", sessionIdle: true })
      expect(f.pids()).toHaveLength(2)
      expect(f.pids()[1]).not.toBe(pid1)

      // Verified history sync in both idle-2 (synced from idle-1) and idle-3 (carried from idle-2).
      expect(existsSync(historyFilePath(f.stateDir, harness, "idle-2", s1.sessionId))).toBe(true)
      expect(existsSync(historyFilePath(f.stateDir, harness, "idle-3", s1.sessionId))).toBe(true)
      expect(existsSync(join(f.stateDir, "runs", "idle-3", "handoff.json"))).toBe(true)
    },
    25_000,
  )

  it.each(["codex", "claude_code", "cursor"] as const)(
    "%s recovers from external SIGKILL MID-TURN on a warm reused session via native resume with verified history sync",
    async (harness) => {
      const f = await createManagedFixture(harness)
      // Turn 1 -> idle (PID1)
      const s1 = await f.sessions.start(f.adapter, f.makeOptions("mid-1", { prompt: "SUBMIT" }), f.stateDir)
      const e1 = await drainSession(s1)
      expect(e1.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded", sessionIdle: true })
      const [pid1] = f.pids()

      // Turn 2 -> reuses PID1 and begins actively streaming, then gets SIGKILLed mid-turn.
      const releaseFile = join(f.root, "never-released")
      const midPrompt =
        harness === "cursor"
          ? `STRESS_HOLD ${JSON.stringify({ releaseFile, label: "mid-turn-kill" })}`
          : "WAIT mid-turn-kill"
      const s2 = await f.sessions.start(
        f.adapter,
        f.makeOptions("mid-2", {
          continueSession: { runId: "mid-1", sessionId: s1.sessionId, message: midPrompt },
        }),
        f.stateDir,
      )
      expect(f.pids()).toHaveLength(1)

      const e2: AgentEvent[] = []
      let killed = false
      for await (const event of s2.events()) {
        e2.push(event)
        if (!killed && event.type === "chunk" && event.chunk.type === "text-delta") {
          killed = true
          process.kill(pid1!, "SIGKILL")
        }
      }
      expect(killed).toBe(true)
      expect(e2.at(-1)).toMatchObject({ type: "exit", outcome: "failed" })
      expect((e2.at(-1) as { sessionIdle?: boolean }).sessionIdle).toBeUndefined()
      await waitFor(() => isProcessGone(pid1!), 5_000)

      // History was synced from mid-1 -> mid-2 immediately after mid-turn crash.
      expect(existsSync(historyFilePath(f.stateDir, harness, "mid-2", s1.sessionId))).toBe(true)

      // Turn 3 recovers cleanly via native Resume on fresh PID2.
      const s3 = await f.sessions.start(
        f.adapter,
        f.makeOptions("mid-3", {
          continueSession: { runId: "mid-2", sessionId: s1.sessionId, message: "SUBMIT recovered-midturn" },
        }),
        f.stateDir,
      )
      expect(s3.sessionId).toBe(s1.sessionId)
      const e3 = await drainSession(s3)
      expect(e3.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded", sessionIdle: true })
      expect(f.pids()).toHaveLength(2)
      expect(f.pids()[1]).not.toBe(pid1)
      expect(existsSync(historyFilePath(f.stateDir, harness, "mid-3", s1.sessionId))).toBe(true)
      expect(existsSync(join(f.stateDir, "runs", "mid-3", "handoff.json"))).toBe(true)
    },
    25_000,
  )

  it("rolls back LocalTurns lastRunId when warm session.send throws so history syncs into the prior completed turn before native resume", async () => {
    const f = await createManagedFixture("codex")
    const s1 = await f.sessions.start(f.adapter, f.makeOptions("race-1", { prompt: "SUBMIT" }), f.stateDir)
    expect((await drainSession(s1)).at(-1)).toMatchObject({ type: "exit", outcome: "succeeded", sessionIdle: true })

    const s2 = await f.sessions.start(
      f.adapter,
      f.makeOptions("race-2", { continueSession: { runId: "race-1", sessionId: s1.sessionId, message: "SUBMIT" } }),
      f.stateDir,
    )
    expect((await drainSession(s2)).at(-1)).toMatchObject({ type: "exit", outcome: "succeeded", sessionIdle: true })

    // Simulate a dead-pipe race where the idle process is killed and next() tries to send before exit settles.
    const [pid1] = f.pids()
    const idleMap = (f.sessions as unknown as { idle: Map<string, { session: AgentSession }> }).idle
    const warmSession = idleMap.get("race-2")!.session
    vi.spyOn(warmSession, "send").mockRejectedValueOnce(new Error("EPIPE: warm process died mid-send"))

    const s3 = await f.sessions.start(
      f.adapter,
      f.makeOptions("race-3", { continueSession: { runId: "race-2", sessionId: s1.sessionId, message: "SUBMIT after-race" } }),
      f.stateDir,
    )
    expect(s3.sessionId).toBe(s1.sessionId)
    expect((await drainSession(s3)).at(-1)).toMatchObject({ type: "exit", outcome: "succeeded", sessionIdle: true })
    expect(f.pids()).toHaveLength(2)
    expect(f.pids()[1]).not.toBe(pid1)
    // History MUST have been synced into race-2 (the last completed turn) AND carried into race-3.
    expect(existsSync(historyFilePath(f.stateDir, "codex", "race-2", s1.sessionId))).toBe(true)
    expect(existsSync(historyFilePath(f.stateDir, "codex", "race-3", s1.sessionId))).toBe(true)
  }, 20_000)

  it("marks an idle Cursor ACP session closed immediately when its child process is SIGKILLed", async () => {
    const f = await createManagedFixture("cursor")
    const s1 = await f.sessions.start(f.adapter, f.makeOptions("acp-dead-1", { prompt: "SUBMIT" }), f.stateDir)
    expect((await drainSession(s1)).at(-1)).toMatchObject({ type: "exit", outcome: "succeeded", sessionIdle: true })
    const [pid1] = f.pids()
    process.kill(pid1!, "SIGKILL")
    await waitFor(() => isProcessGone(pid1!), 5_000)
    await expect(s1.send("late-after-sigkill")).rejects.toThrow(/already ended/)
  }, 15_000)
})

describe("Invariant 4: Daemon Restart Recovery (RunJournal + Outbox idempotency)", () => {
  it.each(["codex", "claude_code", "cursor"] as const)(
    "%s survives daemon crash/restart with lagging journal, torn outbox tail, and idempotent seq/completion replay",
    async (harness) => {
      const repo = await makeRepo()
      const dataDir = tempDir(`restart-${harness}-`)
      const deviceId = `dev-restart-${harness}`
      const server = new MemoryServer(deviceId)
      server.addRepo(deviceId, { repoId: "repo-1", name: "sandbox", path: repo })

      const batchSeqs: number[] = []
      let completionDeliveries = 0
      const makeLink = () => {
        const base = server.link()
        return {
          ...base,
          prepareRunToolApproval: async (claim: { runId: string }) =>
            new ToolApprovalGate(claim.runId, { isLive: () => true }),
          appendRunChunks: async (runId: string, batch: { fromSeq: number; chunks: RunChunk[] }) => {
            const res = await base.appendRunChunks(runId, batch)
            batchSeqs.push(batch.fromSeq)
            return res
          },
          completeRun: async (runId: string, completion: Parameters<typeof base.completeRun>[1]) => {
            await base.completeRun(runId, completion)
            completionDeliveries++
          },
        }
      }

      const binDir = tempDir(`restart-bin-${harness}-`)
      const { binary, pids } = makeTrackedBinary(
        binDir,
        harness,
        harness === "claude_code" ? { FAKE_CLAUDE_ENFORCE_HISTORY: "1" } : {},
      )
      const releaseFile = join(binDir, "hold-never-release")

      // Boot Daemon #1 with server initially online so it claims and starts the run.
      const daemon1 = await new Daemon({
        dataDir,
        flavor: "dev",
        link: makeLink(),
        credential: "cred-restart",
        harnesses: [{ harness, installed: true, version: "fake" }],
        harnessBinaries: { [harness]: binary },
        quotaSource: null,
        log: createLogger({ level: "silent" }),
      }).start()
      cleanups.push(() => daemon1.stop())
      await waitFor(() => daemon1.status().session === "open")

      const threadId = randomUUID()
      const hasGatewayCred = harness === "codex" || harness === "claude_code"
      const modelCredential = hasGatewayCred
        ? gatewayCredential(harness === "codex" ? "openai" : "anthropic")
        : undefined
      const runId = server.queueRun(deviceId, {
        issueId: null,
        threadId,
        blueprint: blueprintGrant(),
        ...(modelCredential ? { model: "stress-model", modelCredential } : {}),
        repoId: "repo-1",
        remoteUrl: pathToFileURL(repo).href,
        baseBranch: "main",
        harness,
        prompt:
          harness === "cursor"
            ? `STRESS_HOLD ${JSON.stringify({ releaseFile, label: "before-restart" })}`
            : "WAIT before-restart",
      })
      await daemon1.syncWithServer()
      await waitFor(() => {
        const summary = daemon1.supervisor.list().find((r) => r.runId === runId)
        const streamed = server.chunksFor(runId).some((c) => c.type === "text-delta")
        return summary?.state === "running" && summary.sessionId && streamed ? summary : false
      })
      const beforeSessionId = daemon1.supervisor.get(runId).sessionId!

      // Simulate network drop before crash so new outbox lines remain unacked on disk.
      server.online = false
      await daemon1.stop()
      cleanups.pop()

      // Simulate a torn crash window: journal lags 1 chunk behind outbox, plus a torn JSONL tail line.
      const paths = daemonPaths(dataDir)
      const outboxFile = join(paths.outbox, `${runId}.jsonl`)
      const rawJournal = readFileSync(paths.journal, "utf8")
      if (modelCredential) expect(rawJournal).not.toContain(modelCredential.key)
      const journalBefore = JSON.parse(rawJournal) as {
        runs: Record<string, { lastSeq: number; sessionId: string; credentialWithheld?: true }>
      }
      const persistedSeq = journalBefore.runs[runId]!.lastSeq
      if (hasGatewayCred) expect(journalBefore.runs[runId]!.credentialWithheld).toBe(true)
      // Ensure outbox has one extra valid chunk ahead of runs.json AND a torn trailing line.
      appendFileSync(
        outboxFile,
        `${JSON.stringify({ kind: "chunk", seq: persistedSeq + 1, chunk: { type: "data-system-event", data: { kind: "status", status: "idle" } } })}\n{"kind":"chunk","seq":9999,"chunk":{"type":`,
      )

      // Bring server back online and start Daemon #2 reading RunJournal + Outbox from disk.
      server.online = true
      const daemon2 = await new Daemon({
        dataDir,
        flavor: "dev",
        link: makeLink(),
        credential: "cred-restart",
        harnesses: [{ harness, installed: true, version: "fake" }],
        harnessBinaries: { [harness]: binary },
        quotaSource: null,
        log: createLogger({ level: "silent" }),
      }).start()
      cleanups.push(() => daemon2.stop())

      await daemon2.supervisor.idle()
      await daemon2.syncWithServer()
      await waitFor(() => daemon2.status().pendingUploads === 0 && server.runs.get(runId)?.completion)

      expect(daemon2.supervisor.get(runId).sessionId).toBe(beforeSessionId)
      expect(completionDeliveries).toBe(1)
      expect(server.runs.get(runId)?.completion).toBeDefined()

      // Sequence numbers delivered to server never regressed or skipped across the crash boundary,
      // and the reconciled outbox-ahead chunk arrived intact right after persistedSeq.
      const deliveredChunks = server.chunksFor(runId)
      expect(deliveredChunks.length).toBe(daemon2.supervisor.get(runId).chunks)
      expect(deliveredChunks.length).toBeGreaterThan(persistedSeq + 1)
      expect(deliveredChunks[persistedSeq]).toEqual({
        type: "data-system-event",
        data: { kind: "status", status: "idle" },
      })
      expect(batchSeqs[0]).toBe(1)

      if (hasGatewayCred) {
        // ADR 4e3: withheld-credential runs fail closed on restart and resume natively once a fresh credential arrives.
        expect(server.runs.get(runId)?.completion?.stopReason).toBe("error")
        const followUpId = server.queueRun(deviceId, {
          issueId: null,
          threadId,
          blueprint: blueprintGrant(),
          model: "stress-model",
          modelCredential: gatewayCredential(harness === "codex" ? "openai" : "anthropic"),
          repoId: "repo-1",
          remoteUrl: pathToFileURL(repo).href,
          baseBranch: "main",
          harness,
          continuesRunId: runId,
          resumeSessionId: beforeSessionId,
          followUp: "SUBMIT after-daemon-restart",
          prompt: "must not replay full prompt",
        })
        await daemon2.syncWithServer()
        await waitFor(() => daemon2.supervisor.list().find((r) => r.runId === followUpId))
        await daemon2.supervisor.idle()
        await waitFor(() => daemon2.status().pendingUploads === 0 && server.runs.get(followUpId)?.completion)
        expect(daemon2.supervisor.get(followUpId).sessionId).toBe(beforeSessionId)
        expect(server.runs.get(followUpId)?.completion?.stopReason).toBe("submitted")
        expect(pids()).toHaveLength(2)
      } else {
        expect(pids()).toHaveLength(2)
      }
    },
    30_000,
  )

  it("flushes a completed run's pending Outbox completion exactly once after daemon restart without re-running it", async () => {
    const repo = await makeRepo()
    const dataDir = tempDir("restart-complete-")
    const deviceId = "dev-restart-complete"
    const server = new MemoryServer(deviceId)
    server.addRepo(deviceId, { repoId: "repo-1", name: "sandbox", path: repo })
    let completions = 0
    const makeLink = () => {
      const base = server.link()
      return {
        ...base,
        prepareRunToolApproval: async (claim: { runId: string }) =>
          new ToolApprovalGate(claim.runId, { isLive: () => true }),
        completeRun: async (runId: string, completion: Parameters<typeof base.completeRun>[1]) => {
          await base.completeRun(runId, completion)
          completions++
        },
      }
    }
    const binDir = tempDir("restart-complete-bin-")
    const { binary, pids } = makeTrackedBinary(binDir, "codex")

    const daemon1 = await new Daemon({
      dataDir,
      flavor: "dev",
      link: makeLink(),
      credential: "cred-1",
      harnesses: [{ harness: "codex", installed: true, version: "fake" }],
      harnessBinaries: { codex: binary },
      quotaSource: null,
      log: createLogger({ level: "silent" }),
    }).start()
    cleanups.push(() => daemon1.stop())
    await waitFor(() => daemon1.status().session === "open")

    const runId = server.queueRun(deviceId, {
      issueId: "issue-offline-done",
      blueprint: blueprintGrant(),
      modelCredential: gatewayCredential("openai"),
      repoId: "repo-1",
      baseBranch: "main",
      harness: "codex",
      prompt: "WAIT finish-offline",
    })
    await daemon1.syncWithServer()
    await waitFor(() => daemon1.supervisor.list().find((r) => r.runId === runId)?.state === "running")

    // Cut server link, steer run to finish while offline -> completion sits in Outbox on disk.
    server.online = false
    await daemon1.supervisor.send(runId, "SUBMIT", { mode: "steer" })
    await daemon1.supervisor.idle()
    expect(daemon1.status().pendingUploads).toBeGreaterThan(0)
    expect(completions).toBe(0)
    await daemon1.stop()
    cleanups.pop()

    // Reconnect and boot Daemon #2: flushes Outbox completion once without respawning CLI.
    server.online = true
    const daemon2 = await new Daemon({
      dataDir,
      flavor: "dev",
      link: makeLink(),
      credential: "cred-1",
      harnesses: [{ harness: "codex", installed: true, version: "fake" }],
      harnessBinaries: { codex: binary },
      quotaSource: null,
      log: createLogger({ level: "silent" }),
    }).start()
    cleanups.push(() => daemon2.stop())
    await waitFor(() => daemon2.status().pendingUploads === 0 && completions === 1)

    expect(completions).toBe(1)
    expect(pids()).toHaveLength(1)
    expect(server.runs.get(runId)?.completion?.stopReason).toBe("submitted")
  }, 25_000)
})

describe("Invariant 5: Disconnect / Reconnect & Multi-Session Isolation + Strict Teardown", () => {
  it("isolates concurrent Codex + Claude sessions across separate repos/threads through a link drop & reconnect with zero cross-binding or dropped messages", async () => {
    const repoA = await makeRepo()
    const repoB = await makeRepo()
    const dataDir = tempDir("multi-iso-")
    const binDir = tempDir("multi-iso-bin-")
    const codexBin = makeTrackedBinary(binDir, "codex")
    const claudeBin = makeTrackedBinary(binDir, "claude_code")
    const deviceId = "dev-multi-iso"
    const server = new MemoryServer(deviceId)
    server.addRepo(deviceId, { repoId: "repo-a", name: "alpha", path: repoA })
    server.addRepo(deviceId, { repoId: "repo-b", name: "beta", path: repoB })
    const link = {
      ...server.link(),
      prepareRunToolApproval: async (claim: { runId: string }) =>
        new ToolApprovalGate(claim.runId, { isLive: () => true }),
    }

    const daemon = await new Daemon({
      dataDir,
      flavor: "dev",
      link,
      credential: "cred-iso",
      harnesses: [
        { harness: "codex", installed: true, version: "fake" },
        { harness: "claude_code", installed: true, version: "fake" },
      ],
      harnessBinaries: { codex: codexBin.binary, claude_code: claudeBin.binary },
      quotaSource: null,
      log: createLogger({ level: "silent" }),
    }).start()
    cleanups.push(() => daemon.stop())
    await waitFor(() => daemon.status().session === "open")

    const threadA = randomUUID()
    const threadB = randomUUID()
    const runA = server.queueRun(deviceId, {
      issueId: "issue-a",
      threadId: threadA,
      blueprint: blueprintGrant(),
      modelCredential: gatewayCredential("openai"),
      repoId: "repo-a",
      baseBranch: "main",
      harness: "codex",
      prompt: "WAIT thread-alpha-marker",
    })
    const runB = server.queueRun(deviceId, {
      issueId: "issue-b",
      threadId: threadB,
      blueprint: blueprintGrant(),
      modelCredential: gatewayCredential("anthropic"),
      repoId: "repo-b",
      baseBranch: "main",
      harness: "claude_code",
      prompt: "WAIT thread-beta-marker",
    })
    await daemon.syncWithServer()
    await waitFor(
      () =>
        daemon.supervisor.list().find((r) => r.runId === runA)?.state === "running" &&
        daemon.supervisor.list().find((r) => r.runId === runB)?.state === "running",
    )

    // Simulate link drop & gateway socket close while both concurrent sessions are live.
    server.online = false
    server.closeSessions()
    await waitFor(() => daemon.status().session !== "open")

    // Queue distinct steer/follow-up inputs for each thread while disconnected.
    server.sendInput(runA, "STRESS_STEER:alpha-only-payload SUBMIT")
    server.sendInput(runB, "beta-only-payload SUBMIT")

    // Restore server link; daemon redials, flushes outbox, and delivers each message strictly to its own session.
    server.online = true
    await waitFor(() => daemon.status().session === "open")
    await daemon.syncWithServer()
    await daemon.supervisor.idle()
    await waitFor(() => daemon.status().pendingUploads === 0)

    const streamA = JSON.stringify(server.chunksFor(runA))
    const streamB = JSON.stringify(server.chunksFor(runB))
    expect(streamA).toContain("alpha-only-payload")
    expect(streamA).not.toContain("beta-only-payload")
    expect(streamA).not.toContain("thread-beta-marker")
    expect(streamB).toContain("beta-only-payload")
    expect(streamB).not.toContain("alpha-only-payload")
    expect(streamB).not.toContain("thread-alpha-marker")

    expect(server.runs.get(runA)?.completion?.stopReason).toBe("submitted")
    expect(server.runs.get(runB)?.completion?.stopReason).toBe("submitted")
    expect(codexBin.pids()).toHaveLength(1)
    expect(claudeBin.pids()).toHaveLength(1)
  }, 30_000)

  it("enforces strict SessionGateway & SessionMcp teardown on detach and toolApproval revoke without disrupting concurrent sessions", async () => {
    const fCodex = await createManagedFixture("codex")
    const fClaude = await createManagedFixture("claude_code")
    const upstream = await startUpstreamProbe()
    const keyA = "mkg_" + "a".repeat(43)
    const keyB = "mkg_" + "b".repeat(43)

    // Start Session A (Codex) with SessionGateway + SessionMcp, observe both endpoints, then detach.
    let gatewayUrlA = ""
    let secretA = ""
    const sA1 = await fCodex.sessions.start(
      fCodex.adapter,
      fCodex.makeOptions("teardown-a1", {
        prompt: "STRESS_GATEWAY SUBMIT",
        modelCredential: { kind: "provider", protocol: "openai", baseUrl: upstream.baseUrl("openai"), key: keyA },
        onCredential: (name, value) => {
          if (name === "SESSION_GATEWAY_KEY") secretA = value
        },
      }),
      fCodex.stateDir,
    )
    const eA1 = await drainSession(sA1)
    gatewayUrlA = (JSON.parse(extractText(eA1)) as { baseUrl: string }).baseUrl
    const [pidA] = fCodex.pids()
    const idleCodex = (fCodex.sessions as unknown as { idle: Map<string, { turns: { mcp: { spec: { args: string[] } } } }> }).idle
    const mcpPipeA = idleCodex.get("teardown-a1")!.turns.mcp.spec.args.at(-1)!
    expect(existsSync(mcpPipeA)).toBe(true)

    // Start concurrent Session B (Claude) while Session A is idle; revoking/detaching A must not touch B.
    let mcpPipeB = ""
    const rawClaudeStart = fClaude.adapter.start.bind(fClaude.adapter)
    vi.spyOn(fClaude.adapter, "start").mockImplementationOnce((opts) => {
      mcpPipeB = opts.localTurns!.mcp.spec.args.at(-1)!
      return rawClaudeStart(opts)
    })
    const gateB = new ToolApprovalGate("teardown-b1", { isLive: () => true })
    const sB1 = await fClaude.sessions.start(
      fClaude.adapter,
      fClaude.makeOptions("teardown-b1", {
        prompt: "WAIT concurrent-b",
        toolApproval: gateB,
        modelCredential: { kind: "provider", protocol: "anthropic", baseUrl: upstream.baseUrl("anthropic"), key: keyB },
      }),
      fClaude.stateDir,
    )
    expect(existsSync(mcpPipeB)).toBe(true)

    // Detach Session A -> child dies, SessionMcp pipe is removed, AND SessionGateway port closes completely.
    await sA1.detach?.()
    await waitFor(() => isProcessGone(pidA!), 5_000)
    expect(existsSync(mcpPipeA)).toBe(false)
    await expect(
      fetch(`${gatewayUrlA}/responses`, {
        method: "POST",
        headers: { authorization: `Bearer ${secretA}` },
        body: "{}",
      }),
    ).rejects.toThrow()

    // Session B is still completely unaffected; revoking Session B's gate terminates B and tears down its SessionMcp too.
    const [pidB] = fClaude.pids()
    expect(isProcessGone(pidB!)).toBe(false)
    expect(existsSync(mcpPipeB)).toBe(true)
    const eventsBPromise = drainSession(sB1)
    gateB.revoke()
    const eventsB = await eventsBPromise
    expect(eventsB.at(-1)).toMatchObject({ type: "exit", outcome: "failed" })
    await waitFor(() => isProcessGone(pidB!) && !existsSync(mcpPipeB), 5_000)
  }, 25_000)
})
