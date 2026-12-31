// Grok Build / Cursor adapter (ADR 0003): the user's own signed-in Grok Build
// (`grok agent stdio`) or legacy Cursor CLI (`agent --sandbox disabled acp`)
// as an ACP agent, one process per session, with an
// isolated `CURSOR_CONFIG_DIR` (its login stays in the Keychain).
// Chats live in the run's `CURSOR_DATA_DIR`, so a follow-up run copies the
// earlier run's chats into its own before `session/load`.
import { statSync } from "node:fs"
import { delimiter, isAbsolute, join } from "node:path"

import { claimRunDir, endedSession, spawnCli } from "../agents/child"
import { carryHistory, prepareCursorHome } from "../agents/harness-home"
import {
  RunContext,
  runPaths,
  type ComputerSpecProvider,
} from "../agents/run-context"
import { acpMcpServers, startCursorSession, type CursorStart } from "./acp"
import {
  sessionRunContext,
  type AgentAdapter,
  type AgentSession,
  type SessionOptions,
  type StartOptions,
} from "./types"

interface CursorAdapterOptions {
  /** The daemon's adapter state dir (per-run dirs and homes live under it). */
  stateDir: string
  /** `cursor-agent` (or `agent` / `grok`) on PATH by default. */
  binary?: string
  computerProvider?: ComputerSpecProvider
}

/** What a follow-up run copies from the earlier run's `CURSOR_DATA_DIR`. */
const CURSOR_HISTORY = ["chats", "projects"]

const CURSOR_CLI_NAMES = ["cursor-agent", "agent", "grok"] as const

/** Locate an installed local Cursor / Grok Build CLI binary on PATH (or explicit override). */
export function installedCursorBinary(override?: string): string | undefined {
  const candidates = override
    ? [override]
    : (process.env.PATH ?? "")
        .split(delimiter)
        .filter(isAbsolute)
        .flatMap((dir) =>
          CURSOR_CLI_NAMES.map((name) =>
            join(dir, process.platform === "win32" ? `${name}.exe` : name)
          )
        )
  return candidates.find((file) => {
    if (!isAbsolute(file)) return false
    const info = statSync(file, { throwIfNoEntry: false })
    return info?.isFile() && (process.platform === "win32" || Boolean(info.mode & 0o111))
  })
}

/**
 * Builds the ACP launch argv for Grok Build (formerly Cursor).
 * - New Grok Build CLI (`grok`): `grok agent stdio`
 * - Legacy Cursor CLI (`agent` / `cursor-agent`): `agent --sandbox disabled acp`
 */
export function cursorAcpArgv(binary = "agent", model?: string): string[] {
  const base = binary.split(/[/\\]/).pop() ?? binary
  if (base === "grok" || base === "grok.exe") {
    return [binary, "agent", "stdio", ...(model ? ["--model", model] : [])]
  }
  return [
    binary,
    // Runs use no sandbox (decision 2026-11-01-2335).
    "--sandbox",
    "disabled",
    ...(model ? ["--model", model] : []),
    "acp",
  ]
}

export class CursorAdapter implements AgentAdapter {
  readonly harness = "cursor" as const
  readonly capabilities = { supportsInterject: true, supportsResume: true }
  readonly envAllow: readonly string[] = []

  constructor(private readonly options: CursorAdapterOptions) {}

  start(options: StartOptions): Promise<AgentSession> {
    return this.open(options)
  }

  resume(sessionId: string, options: SessionOptions): Promise<AgentSession> {
    return this.open({ ...options, restartId: sessionId })
  }

  private async open(options: CursorStart): Promise<AgentSession> {
    const log = options.log.child({ harness: "cursor" })
    const paths = runPaths(this.options.stateDir, options.runId)
    const runDir = await claimRunDir(paths)
    const home = join(paths.runDir, "cursor-home")
    const previous = "restartId" in options ? undefined : options.continueSession
    if (previous) {
      try {
        const earlier = runPaths(this.options.stateDir, previous.runId)
        carryHistory(join(earlier.runDir, "cursor-home"), home, CURSOR_HISTORY)
      } catch (error) {
        log.info({ err: error }, "could not copy the earlier cursor chats")
      }
    }
    // Inside the run dir (writable): one run's home is never another run's,
    // and `session/load` finds the session again on resume.
    // The path as given, not its real path: with `/private/tmp/...` Cursor
    // 2026.09 stopped using CURSOR_DATA_DIR and wrote to `/tmp/.cursor`.
    const configDir = prepareCursorHome(
      home,
      (options.apps?.servers ?? []).flatMap((server) =>
        (server.disabledTools ?? []).map((name) => `Mcp(${server.name}:${name})`)
      )
    )
    const ctx = new RunContext({
      ...sessionRunContext(options, this.harness),
      runDir,
      privateDir: paths.privateDir,
    })
    // A hand-in the last daemon never got to act on ends the session now.
    if ("restartId" in options) {
      const handoff = ctx.readHandoff(log)
      if (handoff) return endedSession(options.restartId, handoff)
    }
    ctx.clearHandoff()
    const computerMcp = options.localTurns ? options.localTurns.computer?.spec
      : this.options.computerProvider?.(options.runId, options.policy)
    const binary = options.localCli
      ? installedCursorBinary(this.options.binary)
      : this.options.binary ?? installedCursorBinary() ?? "agent"
    if (!binary) throw new Error("The selected local Cursor CLI is no longer installed")
    const argv = cursorAcpArgv(binary, options.model)
    ctx.assertLaunchInputs()
    const local = options.localTurns?.bind(ctx)
    const servers = acpMcpServers(local ? { mcpServer: () => local } : ctx, options.apps, computerMcp)
    const child = await spawnCli(argv, {
      cwd: ctx.worktree,
      env: {
        ...options.env,
        ...ctx.tempEnv(),
        CURSOR_CONFIG_DIR: configDir,
        // Its per-project store (MCP approvals, chats) lives here, not in ~/.cursor.
        CURSOR_DATA_DIR: configDir,
      },
      pidFile: paths.pidFile,
      marker: ctx.runDir,
    })

    return startCursorSession(child, ctx, servers, options, log)
  }
}
