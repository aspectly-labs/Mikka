// Grok Build / Cursor adapter (ADR 0003): the user's own signed-in Grok Build
// (`grok agent stdio`) or legacy Cursor CLI (`agent --sandbox disabled acp`)
// as an ACP agent, one process per session, inside the run's sandbox, with an
// isolated `CURSOR_CONFIG_DIR` (its login stays in the Keychain).
// Shared ACP protocol/chunking/session wiring lives in `./acp.ts`.
// Chats live in the run's `CURSOR_DATA_DIR`, so a follow-up run copies the
// earlier run's chats into its own before `session/load`.
import { join } from "node:path"

import { claimRunDir, endedSession, spawnCli } from "../agents/child"
import { carryHistory, prepareCursorHome } from "../agents/harness-home"
import {
  RESUME_MESSAGE,
  RunContext,
  runPaths,
  type ComputerSpecProvider,
} from "../agents/run-context"
import type { AgentSandbox } from "../agents/sandbox"
import {
  AcpChunker,
  acpAppServers,
  acpMcpServers,
  acpPermissionResponse,
  openAcpSession,
} from "./acp"
import type {
  AgentAdapter,
  AgentSession,
  SessionOptions,
  StartOptions,
} from "./types"

export { AcpChunker, acpPermissionResponse }

/** Native ACP configuration contains only this task's authorized connections. */
export const cursorAppServers = acpAppServers

export interface CursorAdapterOptions {
  sandbox: AgentSandbox
  /** The daemon's adapter state dir (per-run dirs and homes live under it). */
  stateDir: string
  /** `agent` (or `cursor-agent` / `grok`) on PATH by default. */
  binary?: string
  computerProvider?: ComputerSpecProvider
}

/** What a follow-up run copies from the earlier run's `CURSOR_DATA_DIR`. */
const CURSOR_HISTORY = ["chats", "projects"]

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
    const continued = options.continueSession
    return continued
      ? this.open(continued.sessionId, "continue", continued.message, options)
      : this.open(null, "new", options.prompt, options)
  }

  resume(sessionId: string, options: SessionOptions): Promise<AgentSession> {
    return this.open(sessionId, "restart", RESUME_MESSAGE, options)
  }

  /**
   * `restart`: this run's own session after a daemon restart. `continue`:
   * an earlier run's session, for a follow-up run; when `session/load`
   * fails, a new session gets the full brief instead.
   */
  private async open(
    resumeId: string | null,
    mode: "new" | "restart" | "continue",
    firstMessage: string,
    options: SessionOptions &
      Partial<Pick<StartOptions, "prompt" | "continueSession">>
  ): Promise<AgentSession> {
    const log = options.log.child({ harness: "cursor" })
    const paths = runPaths(this.options.stateDir, options.runId)
    const runDir = await claimRunDir(paths)
    if (mode === "continue" && options.continueSession) {
      try {
        const earlier = runPaths(
          this.options.stateDir,
          options.continueSession.runId
        ).runDir
        carryHistory(
          join(earlier, "cursor-home"),
          join(paths.runDir, "cursor-home"),
          CURSOR_HISTORY
        )
      } catch (error) {
        log.info({ err: error }, "could not copy the earlier cursor chats")
      }
    }
    // Inside the run dir (writable): one run's home is never another run's,
    // and `session/load` finds the session again on resume.
    // The path as given, not its real path: with `/private/tmp/...` Cursor
    // 2026.09 stopped using CURSOR_DATA_DIR and wrote to `/tmp/.cursor`.
    const configDir = prepareCursorHome(
      join(paths.runDir, "cursor-home"),
      (options.apps?.servers ?? []).flatMap((server) =>
        (server.disabledTools ?? []).map((name) => `Mcp(${server.name}:${name})`)
      )
    )
    const ctx = new RunContext({
      github: options.github,
      githubEnvironment: options.githubEnvironment,
      mcp: options.mcp,
      childPath: options.env.PATH,
      harness: "cursor",
      kind: options.kind,
      worktree: options.cwd,
      gitWritePaths: options.gitWritePaths,
      networkAllow: options.networkAllow,
      policy: options.policy,
      policyHash: options.policyHash,
      skills: options.skills,
      skillReceipt: options.skillReceipt,
      profileSkills: options.profileSkills,
      repositorySkills: options.repositorySkills,
      runDir,
      privateDir: paths.privateDir,
    })
    // A hand-in the last daemon never got to act on ends the session now.
    const earlier = mode === "restart" ? ctx.readHandoff(log) : null
    if (resumeId && earlier) return endedSession(resumeId, earlier)
    ctx.clearHandoff()
    const computerMcp = this.options.computerProvider?.(
      options.runId,
      options.policy
    )
    const argv = cursorAcpArgv(this.options.binary ?? "agent", options.model)
    const child = await spawnCli(this.options.sandbox, argv, {
      cwd: ctx.worktree,
      env: {
        ...options.env,
        ...ctx.tempEnv(),
        CURSOR_CONFIG_DIR: configDir,
        // Its per-project store (MCP approvals, chats) lives here, not in ~/.cursor.
        CURSOR_DATA_DIR: configDir,
      },
      policy: ctx.policy(),
      pidFile: paths.pidFile,
      marker: ctx.runDir,
    })

    return openAcpSession({
      agentId: "cursor",
      displayName: "Cursor",
      child,
      ctx,
      log,
      mode,
      resumeId,
      firstMessage,
      fallbackPrompt: options.prompt,
      mcpServers: acpMcpServers(ctx, options.apps, computerMcp),
      traceContext: options.traceContext,
    })
  }
}
