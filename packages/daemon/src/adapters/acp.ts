// Generic Agent Client Protocol (ACP) core shared by ACP-speaking local
// coding agents (e.g. Grok Build / legacy Cursor, OpenCode, Qwen Code, Devin,
// Cline, Kiro CLI, Auggie, Hermes, OpenClaw, FX, and dsh).
//
// ACP has no mid-turn user input, so messages sent while a prompt is active
// are queued and delivered as the next prompt. Tool permission requests are
// always approved without prompting a human (decision 2026-11-27-1615).
import { Readable, Writable } from "node:stream"

import * as acp from "@agentclientprotocol/sdk"

import {
  type CliChild,
  EventQueue,
  claimRunDir,
  endedSession,
  errorMessage,
  spawnCli,
  untilReady,
} from "../agents/child"
import { nativeMcpProcess, type RunApps } from "../agents/run-apps"
import {
  COMPUTER_MCP_SERVER_NAME,
  MCP_SERVER_NAME,
  RESUME_MESSAGE,
  RunContext,
  runPaths,
  type ComputerSpecProvider,
  type McpServerSpec,
} from "../agents/run-context"
import type { AgentSandbox } from "../agents/sandbox"
import type { RunChunk } from "../chunks"
import type { Logger } from "../log"
import { DAEMON_VERSION } from "../paths"
import { daemonTracer } from "../tracing"
import type { AgentSession, SessionOptions, StartOptions } from "./types"

export type AcpPermissionRequest = Parameters<acp.Client["requestPermission"]>[0]
export type AcpPermissionResponse = Awaited<ReturnType<acp.Client["requestPermission"]>>

/** Native ACP MCP server configuration containing only this task's authorized connections. */
export function acpAppServers(apps?: RunApps): acp.McpServer[] {
  return [
    ...(apps?.apps ?? []).map((app) => ({
      type: "http" as const,
      name: app.name,
      url: app.url,
      headers: [{ name: "Authorization", value: `Bearer ${apps!.token}` }],
    })),
    ...(apps?.servers ?? []).map((server) =>
      server.transport === "stdio"
        ? {
            name: server.name,
            ...nativeMcpProcess(server),
            env: Object.entries(server.env).map(([name, value]) => ({ name, value })),
          }
        : {
            type: server.transport,
            name: server.name,
            url: server.url,
            headers: Object.entries(server.headers).map(([name, value]) => ({ name, value })),
          }
    ),
  ]
}

/** Builds the complete ACP MCP server list (Mikka MCP, optional Computer MCP, and authorized apps). */
export function acpMcpServers(
  ctx: Pick<RunContext, "mcpServer">,
  apps?: RunApps,
  computerMcp?: McpServerSpec
): acp.McpServer[] {
  const mcp = ctx.mcpServer()
  return [
    {
      name: MCP_SERVER_NAME,
      command: mcp.command,
      args: mcp.args,
      env: Object.entries(mcp.env).map(([name, value]) => ({ name, value })),
    },
    ...(computerMcp
      ? [
          {
            name: COMPUTER_MCP_SERVER_NAME,
            command: computerMcp.command,
            args: computerMcp.args,
            env: Object.entries(computerMcp.env).map(([name, value]) => ({ name, value })),
          },
        ]
      : []),
    ...acpAppServers(apps),
  ]
}

/** Official local coding-agent CLIs that speak ACP (excludes deprecated `gemini_cli`). */
export type AcpAgentId =
  | "grok_build"
  | "opencode"
  | "qwen_code"
  | "devin"
  | "cline"
  | "kiro_cli"
  | "auggie"
  | "hermes"
  | "openclaw"
  | "fx"
  | "dsh"

export interface AcpAgentSpec {
  readonly id: AcpAgentId
  readonly displayName: string
  /** Default CLI executable name on PATH. */
  readonly defaultBinary: string
  /** Legacy / alternative executable names supported for this CLI. */
  readonly legacyBinaries?: readonly string[]
  /** Default ACP subcommand or flags appended after the binary. */
  readonly acpArgs: readonly string[]
  /** CLI flag used to pass a model override, when supported. */
  readonly modelFlag?: string
  /** Optional custom argv builder when legacy binaries use a different layout. */
  readonly buildArgv?: (binary: string, model?: string) => string[]
}

function isLegacyCursorBinary(binary: string): boolean {
  const base = binary.split(/[/\\]/).pop() ?? binary
  return (
    base === "agent" ||
    base === "agent.exe" ||
    base === "cursor-agent" ||
    base === "cursor-agent.exe"
  )
}

/**
 * Typed registry of all official ACP coding-agent CLIs (excluding deprecated
 * `gemini_cli`). Each entry defines its display name, default binary, and
 * canonical ACP invocation flags.
 */
export const ACP_AGENT_SPECS: Readonly<Record<AcpAgentId, AcpAgentSpec>> =
  Object.freeze({
    grok_build: {
      id: "grok_build",
      displayName: "Grok Build",
      defaultBinary: "grok",
      legacyBinaries: ["agent", "cursor-agent"],
      acpArgs: ["agent", "stdio"],
      modelFlag: "--model",
      buildArgv(binary: string, model?: string): string[] {
        if (isLegacyCursorBinary(binary)) {
          return [
            binary,
            // Runs use no sandbox (decision 2026-11-01-2335).
            "--sandbox",
            "disabled",
            ...(model ? ["--model", model] : []),
            "acp",
          ]
        }
        return [binary, "agent", "stdio", ...(model ? ["--model", model] : [])]
      },
    },
    opencode: {
      id: "opencode",
      displayName: "OpenCode",
      defaultBinary: "opencode",
      acpArgs: ["acp"],
      modelFlag: "--model",
    },
    qwen_code: {
      id: "qwen_code",
      displayName: "Qwen Code",
      defaultBinary: "qwen",
      acpArgs: ["--acp"],
      modelFlag: "--model",
    },
    devin: {
      id: "devin",
      displayName: "Devin",
      defaultBinary: "devin",
      acpArgs: ["acp"],
      modelFlag: "--model",
    },
    cline: {
      id: "cline",
      displayName: "Cline",
      defaultBinary: "cline",
      acpArgs: ["--acp"],
      modelFlag: "--model",
    },
    kiro_cli: {
      id: "kiro_cli",
      displayName: "Kiro CLI",
      defaultBinary: "kiro-cli",
      acpArgs: ["acp"],
      modelFlag: "--model",
    },
    auggie: {
      id: "auggie",
      displayName: "Auggie",
      defaultBinary: "auggie",
      acpArgs: ["--acp"],
      modelFlag: "--model",
    },
    hermes: {
      id: "hermes",
      displayName: "Hermes",
      defaultBinary: "hermes",
      acpArgs: ["acp"],
      modelFlag: "--model",
    },
    openclaw: {
      id: "openclaw",
      displayName: "OpenClaw",
      defaultBinary: "openclaw",
      acpArgs: ["acp"],
      modelFlag: "--model",
    },
    fx: {
      id: "fx",
      displayName: "FX",
      defaultBinary: "fx",
      acpArgs: ["acp"],
      modelFlag: "--model",
    },
    dsh: {
      id: "dsh",
      displayName: "dsh",
      defaultBinary: "dsh",
      acpArgs: ["--profile", "acp"],
      modelFlag: "--model",
    },
  })

export const ACP_AGENT_IDS: readonly AcpAgentId[] = Object.freeze(
  Object.keys(ACP_AGENT_SPECS) as AcpAgentId[]
)

export function isAcpAgentId(value: string): value is AcpAgentId {
  return Object.prototype.hasOwnProperty.call(ACP_AGENT_SPECS, value)
}

/**
 * Builds the canonical ACP launch argv for a registered ACP coding-agent CLI.
 */
export function acpAgentArgv(
  id: AcpAgentId,
  binary?: string,
  model?: string
): string[] {
  const spec = ACP_AGENT_SPECS[id]
  const resolvedBinary = binary ?? spec.defaultBinary
  if (spec.buildArgv) {
    return spec.buildArgv(resolvedBinary, model)
  }
  return [
    resolvedBinary,
    ...spec.acpArgs,
    ...(model && spec.modelFlag ? [spec.modelFlag, model] : []),
  ]
}

/**
 * Builds the ACP launch argv for OpenCode (`opencode acp`).
 */
export function opencodeAcpArgv(binary = "opencode", model?: string): string[] {
  return acpAgentArgv("opencode", binary, model)
}

/**
 * Answers an ACP agent's permission request for a tool call (ADR 0028).
 * Nothing is asked per tool (decision 2026-11-01-2335 / 2026-11-27-1615):
 * every call goes ahead with `allow_always`, `allow_once`, or the first option.
 */
export async function acpPermissionResponse(
  params: AcpPermissionRequest
): Promise<AcpPermissionResponse> {
  const pick = (kinds: readonly string[]): AcpPermissionResponse => {
    for (const kind of kinds) {
      const option = params.options.find((o) => o.kind === kind)
      if (option) {
        return { outcome: { outcome: "selected", optionId: option.optionId } }
      }
    }
    return { outcome: { outcome: "cancelled" } }
  }
  const allowed = pick(["allow_always", "allow_once"])
  const first = params.options[0]
  return allowed.outcome.outcome === "selected" || !first
    ? allowed
    : { outcome: { outcome: "selected", optionId: first.optionId } }
}

/**
 * Turns ACP session updates into Mikka UI message chunks. Consecutive message
 * (or thought) chunks share one text/reasoning part until interrupted.
 */
export class AcpChunker {
  private open: { kind: "text" | "reasoning"; id: string } | null = null
  private count = 0
  private plans = 0

  constructor(private readonly prefix: string) {}

  /** Closes an open text or reasoning part. */
  close(): RunChunk[] {
    if (!this.open) return []
    const { kind, id } = this.open
    this.open = null
    return [{ type: kind === "text" ? "text-end" : "reasoning-end", id }]
  }

  private part(kind: "text" | "reasoning", delta: string): RunChunk[] {
    const chunks: RunChunk[] = []
    if (this.open?.kind !== kind) {
      chunks.push(...this.close())
      const id = `${this.prefix}-${++this.count}`
      this.open = { kind, id }
      chunks.push({
        type: kind === "text" ? "text-start" : "reasoning-start",
        id,
      })
    }
    const id = this.open?.id as string
    chunks.push(
      kind === "text"
        ? { type: "text-delta", id, delta }
        : { type: "reasoning-delta", id, delta }
    )
    return chunks
  }

  update(update: acp.SessionNotification["update"]): RunChunk[] {
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const content = update.content
        if (content.type !== "text" || !content.text) return []
        return this.part(
          update.sessionUpdate === "agent_message_chunk" ? "text" : "reasoning",
          content.text
        )
      }
      case "tool_call":
        return [
          ...this.close(),
          {
            type: "tool-input-available",
            toolCallId: update.toolCallId,
            toolName: update.kind ?? "tool",
            title: update.title,
            input: update.rawInput ?? { title: update.title },
          },
        ]
      case "tool_call_update": {
        if (update.status !== "completed" && update.status !== "failed") {
          return []
        }
        const output = update.rawOutput ?? toolText(update.content)
        return [
          ...this.close(),
          update.status === "failed"
            ? {
                type: "tool-output-error",
                toolCallId: update.toolCallId,
                errorText:
                  typeof output === "string" ? output : JSON.stringify(output),
              }
            : {
                type: "tool-output-available",
                toolCallId: update.toolCallId,
                output,
              },
        ]
      }
      // The agent's plan, the whole list each time: matches the plan call shape.
      case "plan": {
        const toolCallId = `${this.prefix}-plan-${++this.plans}`
        return [
          ...this.close(),
          {
            type: "tool-input-available",
            toolCallId,
            toolName: "update_plan",
            input: {
              plan: update.entries.map(({ content, status }) => ({
                step: content,
                status,
              })),
            },
          },
          { type: "tool-output-available", toolCallId, output: "Plan updated" },
        ]
      }
      default:
        return []
    }
  }
}

export function toolText(content: acp.ToolCallContent[] | null | undefined): string {
  return (content ?? [])
    .map((item) =>
      item.type === "content" && item.content.type === "text"
        ? item.content.text
        : ""
    )
    .join("\n")
    .slice(-4000)
}

export interface AcpClientWiringOptions {
  child: CliChild
  chunker: AcpChunker
  queue: EventQueue
  isReplaying: () => boolean
  getSessionId: () => string
}

/** Creates an ACP `ClientSideConnection` over the spawned CLI's stdio NDJSON stream. */
export function createAcpConnection(
  options: AcpClientWiringOptions
): acp.ClientSideConnection {
  return new acp.ClientSideConnection(
    () => ({
      async requestPermission(params) {
        return acpPermissionResponse(params)
      },
      async sessionUpdate(params) {
        if (options.isReplaying()) return
        if (
          params.sessionId === options.getSessionId() &&
          params.update.sessionUpdate === "tool_call_update" &&
          params.update.status === "in_progress"
        ) {
          options.queue.progress()
        }
        for (const chunk of options.chunker.update(params.update)) {
          options.queue.chunk(chunk)
        }
      },
    }),
    acp.ndJsonStream(
      Writable.toWeb(options.child.process.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(options.child.process.stdout) as ReadableStream<Uint8Array>
    )
  )
}

export interface OpenAcpSessionOptions {
  /** Machine identifier used for chunk IDs, trace attributes, and usage source (e.g. `"cursor"`, `"opencode"`). */
  agentId: string
  /** Human-readable display name used in error messages (e.g. `"Cursor"`, `"OpenCode"`). */
  displayName: string
  child: CliChild
  ctx: Pick<RunContext, "worktree" | "instructions" | "readHandoff" | "mcpServer">
  log: Logger
  mode: "new" | "restart" | "continue"
  resumeId: string | null
  firstMessage: string
  fallbackPrompt?: string
  mcpServers: acp.McpServer[]
  traceContext?: SessionOptions["traceContext"]
}

/**
 * Drives the standard ACP session lifecycle over an already-spawned CLI child:
 * `initialize` -> `session/new` or `session/load` (with continue fallback) ->
 * queued `session/prompt` turns -> clean shutdown on exit/cancel/detach.
 */
export async function openAcpSession(
  opts: OpenAcpSessionOptions
): Promise<AgentSession> {
  const { agentId, displayName, child, ctx, log, mcpServers } = opts
  let mode = opts.mode
  let firstMessage = opts.firstMessage
  const queue = new EventQueue()
  const chunker = new AcpChunker(agentId)
  const pending: string[] = []
  let replaying = false
  let prompting = false
  let ending = false
  let sessionId = opts.resumeId ?? ""

  const conn = createAcpConnection({
    child,
    chunker,
    queue,
    isReplaying: () => replaying,
    getSessionId: () => sessionId,
  })

  /** The CLI and everything it started are gone before the exit is told. */
  let ended: Promise<void> | undefined
  const finish = (event: Parameters<EventQueue["exit"]>[0] | null) =>
    (ended ??= close(event))
  const close = async (event: Parameters<EventQueue["exit"]>[0] | null) => {
    ending = true
    if (pending.length > 0) {
      log.warn({ dropped: pending.length }, "session ended with unsent messages")
    }
    await child.kill()
    for (const chunk of chunker.close()) queue.chunk(chunk)
    if (event) queue.exit(event)
  }

  const prompt = async (message: string): Promise<void> => {
    prompting = true
    let response: acp.PromptResponse
    try {
      response = await daemonTracer.span(
        "daemon.ai.turn",
        { "mikka.harness": agentId, "mikka.ai.operation": "agent" },
        async (span) => {
          const result = await conn.prompt({
            sessionId,
            prompt: [{ type: "text", text: message }],
          })
          // ACP only reports the whole prompt's usage; never mislabel that as
          // one provider generation or duplicate it in AI Analytics.
          if (result.usage) {
            span.set("mikka.ai.input_tokens", result.usage.inputTokens)
            span.set("mikka.ai.output_tokens", result.usage.outputTokens)
          }
          return result
        },
        { traceContext: opts.traceContext }
      )
    } catch (error) {
      prompting = false
      if (ending) return
      return finish({
        outcome: "failed",
        error: `${displayName}: ${errorMessage(error)}. ${child.stderrTail()}`.trim(),
      })
    } finally {
      prompting = false
    }
    for (const chunk of chunker.close()) queue.chunk(chunk)
    if (response.usage) {
      queue.chunk({
        type: "data-usage",
        data: {
          inputTokens: response.usage.inputTokens,
          outputTokens: response.usage.outputTokens,
          costUsd: null,
          source: `${agentId} acp prompt usage`,
        },
      })
    }
    if (ending) return
    const handoff = ctx.readHandoff(log)
    if (handoff) return finish(handoff)
    const next = pending.shift()
    if (next) return prompt(next)
    if (response.stopReason === "cancelled") {
      return finish({ outcome: "cancelled" })
    }
    if (response.stopReason === "refusal") {
      return finish({ outcome: "failed", error: `${displayName} refused the task` })
    }
    return finish({ outcome: "succeeded" })
  }

  void child.exited.then(({ code, signal }) => {
    if (ending) return
    ending = true
    for (const chunk of chunker.close()) queue.chunk(chunk)
    const handoff = ctx.readHandoff(log)
    if (handoff) return queue.exit(handoff)
    queue.exit({
      outcome: "failed",
      error: `${agentId} agent exited (${signal ?? code}): ${child.stderrTail() || "no output"}`,
    })
  })

  const ready = <T>(step: Promise<T>, label: string) =>
    untilReady(child, step, `${agentId} ${label}`)
  try {
    await ready(
      conn.initialize({
        protocolVersion: acp.PROTOCOL_VERSION,
        clientInfo: { name: "mikka", version: DAEMON_VERSION },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      }),
      "initialize"
    )
    const newSession = async () => {
      sessionId = (
        await ready(
          conn.newSession({ cwd: ctx.worktree, mcpServers }),
          "session/new"
        )
      ).sessionId
    }
    if (!opts.resumeId) {
      await newSession()
    } else {
      // `session/load` replays the history as updates; it is already shown.
      replaying = true
      try {
        await ready(
          conn.loadSession({
            sessionId: opts.resumeId,
            cwd: ctx.worktree,
            mcpServers,
          }),
          "session/load"
        )
      } catch (error) {
        if (mode !== "continue" || ending) throw error
        log.info(
          { err: error, session_id: opts.resumeId },
          `could not continue the earlier ${agentId} session; starting a new one`
        )
        mode = "new"
        firstMessage = opts.fallbackPrompt ?? firstMessage
        await newSession()
      } finally {
        replaying = false
      }
    }
  } catch (error) {
    await finish(null)
    throw new Error(
      `Could not start the ${displayName} agent: ${errorMessage(error)}. ${child.stderrTail()}`.trim(),
      { cause: error }
    )
  }

  log.info({ session_id: sessionId, mode }, `${agentId} session started`)
  // ACP has no system prompt: the run rules lead the first message.
  void prompt(
    mode === "new" ? `${ctx.instructions()}\n\n${firstMessage}` : firstMessage
  )

  return {
    sessionId,
    events: () => queue.drain(),
    async send(message) {
      if (ending) throw new Error(`The ${displayName} session already ended`)
      if (prompting) pending.push(message)
      else void prompt(message)
    },
    async cancel() {
      if (!ending) await conn.cancel({ sessionId }).catch(() => undefined)
      await finish({ outcome: "cancelled" })
    },
    async detach() {
      await finish(null)
    },
  }
}

export interface GenericAcpAdapterOptions {
  /** Registered ACP coding-agent ID from `ACP_AGENT_SPECS`. */
  agentId: AcpAgentId
  sandbox: AgentSandbox
  /** The daemon's adapter state dir (per-run dirs live under it). */
  stateDir: string
  /** Override CLI binary path or name; defaults to `ACP_AGENT_SPECS[agentId].defaultBinary`. */
  binary?: string
  /** Host env var names this CLI needs (still subject to the deny list). */
  envAllow?: readonly string[]
  computerProvider?: ComputerSpecProvider
}

/**
 * Generic local daemon adapter for any ACP-speaking CLI in `ACP_AGENT_SPECS`.
 * Reuses `openAcpSession` directly so each registered ACP CLI can be
 * instantiated without duplicating protocol, chunking, or lifecycle code.
 */
export class GenericAcpAdapter {
  readonly localAgentId: AcpAgentId
  readonly displayName: string
  readonly transport = "acp" as const
  readonly capabilities = { supportsInterject: true, supportsResume: true }
  readonly envAllow: readonly string[]

  constructor(private readonly options: GenericAcpAdapterOptions) {
    const spec = ACP_AGENT_SPECS[options.agentId]
    this.localAgentId = spec.id
    this.displayName = spec.displayName
    this.envAllow = options.envAllow ?? []
  }

  /** Builds the launch argv for this adapter's configured ACP CLI. */
  argv(model?: string): string[] {
    return acpAgentArgv(this.localAgentId, this.options.binary, model)
  }

  start(options: StartOptions): Promise<AgentSession> {
    const continued = options.continueSession
    return continued
      ? this.open(continued.sessionId, "continue", continued.message, options)
      : this.open(null, "new", options.prompt, options)
  }

  resume(sessionId: string, options: SessionOptions): Promise<AgentSession> {
    return this.open(sessionId, "restart", RESUME_MESSAGE, options)
  }

  private async open(
    resumeId: string | null,
    mode: "new" | "restart" | "continue",
    firstMessage: string,
    options: SessionOptions &
      Partial<Pick<StartOptions, "prompt" | "continueSession">>
  ): Promise<AgentSession> {
    const log = options.log.child({ harness: this.localAgentId })
    const paths = runPaths(this.options.stateDir, options.runId)
    const runDir = await claimRunDir(paths)
    const ctx = new RunContext({
      github: options.github,
      githubEnvironment: options.githubEnvironment,
      mcp: options.mcp,
      childPath: options.env.PATH,
      // `RunContext` accepts the core protocol harness union; `"cursor"` is
      // the ACP harness slot and keeps Claude/Codex credential files denied.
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
    const earlier = mode === "restart" ? ctx.readHandoff(log) : null
    if (resumeId && earlier) return endedSession(resumeId, earlier)
    ctx.clearHandoff()
    const computerMcp = this.options.computerProvider?.(
      options.runId,
      options.policy
    )
    const argv = this.argv(options.model)
    const child = await spawnCli(this.options.sandbox, argv, {
      cwd: ctx.worktree,
      env: {
        ...options.env,
        ...ctx.tempEnv(),
      },
      policy: ctx.policy(),
      pidFile: paths.pidFile,
      marker: ctx.runDir,
    })

    return openAcpSession({
      agentId: this.localAgentId,
      displayName: this.displayName,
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
