import { userTexts } from '../agents/run-input'
import { codexInput } from './native-input'
import { readCodexGoal, type CodexGoalProgress } from './codex-goal'
import { codexGoalExecutionSchema } from '@mikka/protocol/run'
import type { RunFailure } from "@mikka/protocol/run-failure"
import { codexFailureInfo, codexFailureMessage, codexTurnFailure, type CodexFailureInfo, type CodexFailurePhase } from "./codex-failure"
import { codexQuotaSignal, mergeQuota, type CodexRateLimits, type QuotaSignal } from "../runs/quota-exhausted"
// Codex adapter (ADR 0003): the user's own signed-in `codex app-server`,
// one process per session, run directly (no sandbox; approvals "never" and
// sandbox "danger-full-access", decision 2026-11-01-2335), with an isolated
// `CODEX_HOME` (see `agents/harness-home.ts`). Thread = session: `thread/start`
// or `thread/resume`, then `turn/start`; a message during a turn is a
// `turn/steer`, one between turns starts the next turn. Threads live in the
// run's `CODEX_HOME`, so a follow-up run copies the earlier run's
// `sessions` into its own before `thread/resume`.
import { delimiter, dirname, isAbsolute, join, relative } from "node:path"
import { mkdirSync } from "node:fs"
import { daemonTracer, runIdHash } from "../tracing"
import { CodexGenerationMetrics } from './generation-metrics'
import { codexGenerationReceiptAttributes, codexTraceEnvironment, startCodexGenerationCollector } from '../codex-generation-telemetry'
import type { GenerationMetrics } from '../tracing-ai'
import { runRuntimeTimings } from '../run-runtime-timing'

import { claimRunDir, endedSession, EventQueue, errorMessage, type spawnCli, untilReady } from "../agents/child"
import { carryHistory, prepareCodexHome, wipeRunCredentials } from "../agents/harness-home"
import { installedBinary, localCliEnvironment } from "../model-probe"
import { codexCredential, credentialSource } from "../agents/run-credential"
import { jsonlConnection } from "../agents/jsonl-rpc"
import {
  MCP_SERVER_NAME, COMPUTER_MCP_SERVER_NAME, RESUME_MESSAGE, RESUME_PLAN_MESSAGE,
  RunContext, runMcpProfile, runPaths, type McpServerSpec, type ComputerSpecProvider,
} from "../agents/run-context"
import { mikkaMcpToolCatalogue } from "../agents/mikka-mcp-backend.mjs"
import { requireRunToolApproval } from "../agents/tool-approval"
import { codexMcpServer, nativeMcpProcess, registeredRunAppServer, type RunApps } from "../agents/run-apps"
import { taskMcpSecretValues } from '@mikka/protocol'
import { codexNativeCallbacks } from './native-callbacks'
import { rawCliShellAvailable, runPolicy } from "../permissions"
import { toolOutputTail, type RunChunk } from "../chunks"
import { DAEMON_VERSION } from "../paths"
import { mailboxToolResult } from '../run-mailbox'
import { codexMailboxCatalogue, codexMailboxResumeVersion, recordCodexMailboxSession, verifyCodexMailboxResume } from './codex-mailbox'
import { ProviderFailureError, providerFailureMessage, type ProviderFailure } from "@mikka/protocol/provider-failure"
import { normalizeCodexCommands, normalizeCommandName } from "@mikka/protocol/slash-commands"
import { adapterToolOutputSecrets, ToolOutputStream } from "./tool-output-stream"
import type {
  DeltaNotification, ErrorNotification, ItemNotification, RateLimitsNotification,
  SkillsListResponse, ThreadItem, ThreadResponse, ThreadResumeParams,
  TokenUsageNotification, TurnNotification, TurnPlanUpdatedNotification, TurnStartParams,
} from "./codex-protocol"
import {
  sessionRunContext, type AgentAdapter, type AgentSession,
  type SendOptions, type SessionOptions, type StartOptions,
} from "./types"

interface CodexAdapterOptions {
  /** The daemon's adapter state dir (per-run dirs and homes live under it). */
  stateDir: string
  binary?: string
  /** The daemon's pinned Codex, installed on first need. */
  ensureBinary?: () => Promise<string>
  /** The host supplies its own process transport for every session. */
  spawnCli: typeof spawnCli
  /** Trusted acceptance-only logs configuration, applied before native traces. */
  cliTiming?: { env: Record<string, string>; args: string[] }
  /** Supplied only by trusted hosted infrastructure for this run. */
  computerMcp?: McpServerSpec
  computerProvider?: ComputerSpecProvider
}

const SUBSCRIPTION_AUTH_ERROR = "Codex subscription authentication unavailable"

/** What a follow-up run copies from the earlier run's `CODEX_HOME`. */
const CODEX_HISTORY = ["sessions", "archived_sessions", "session_index.jsonl"]

/** One streamable-HTTP MCP entry per connected app, each pointing at the Mikka server. */
export function codexAppArgs(apps?: RunApps): string[] {
  return [...(apps?.apps ?? []).flatMap(app => [
    "-c", `mcp_servers.${app.name}.url=${toml(app.url)}`,
    "-c", `mcp_servers.${app.name}.http_headers={ Authorization = ${toml(`Bearer ${apps!.token}`)} }`,
  ]), ...(apps?.servers ?? []).map(codexMcpServer).flatMap(server => {
    const prefix = `mcp_servers.${server.name}`
    const filters = server.disabledTools?.length ? ['-c', `${prefix}.disabled_tools=${toml(server.disabledTools)}`] : []
    if (server.transport !== 'stdio') return [...filters, '-c', `${prefix}.url=${toml(server.url)}`, '-c', `${prefix}.http_headers=${tomlTable(server.headers)}`]
    const process = nativeMcpProcess(server)
    return [...filters, '-c', `${prefix}.command=${toml(process.command)}`, '-c', `${prefix}.args=${toml(process.args)}`, '-c', `${prefix}.env=${tomlTable(process.env)}`]
  })]
}

function tomlTable(value: Record<string,string>): string {
  return `{ ${Object.entries(value).map(([key,entry]) => `${JSON.stringify(key)} = ${JSON.stringify(entry)}`).join(', ')} }`
}

/** TOML value for a `-c key=value` override (JSON strings are TOML strings). */
function toml(value: string | string[]): string {
  return JSON.stringify(value)
}

/** Codex thread items as UI message chunks, at item start and completion. */
export function codexItemChunks(phase: "started" | "completed", item: ThreadItem, streamed: Set<string>, worktree: string, maskText?: (value: string) => string): RunChunk[] {
  switch (item.type) {
    case "plan":
    case "agentMessage": {
      const message = item as Extract<ThreadItem, { type: "agentMessage" | "plan" }>
      if (phase === "started") return []
      if (streamed.has(item.id)) return [{ type: "text-end", id: item.id }]
      return message.text
        ? [
            { type: "text-start", id: item.id },
            { type: "text-delta", id: item.id, delta: message.text },
            { type: "text-end", id: item.id },
          ]
        : item.type === "plan" ? [{ type: "text-start", id: item.id }, { type: "text-end", id: item.id }] : []
    }
    case "reasoning":
      return phase === "completed" && streamed.has(item.id)
        ? [{ type: "reasoning-end", id: item.id }]
        : []
    case "commandExecution": {
      const command = item as Extract<ThreadItem, { type: "commandExecution" }>
      const tail = toolOutputTail(maskText ? maskText(command.aggregatedOutput ?? "") : (command.aggregatedOutput ?? ""))
      return phase === "started"
        ? [{ type: "tool-input-available", toolCallId: item.id, toolName: "bash", input: { command: command.command } }]
        : [{ type: "tool-output-available", toolCallId: item.id, output: { exitCode: command.exitCode, output: tail.text }, ...(tail.truncated ? { outputTruncated: true as const } : {}) }]
    }
    case "fileChange": {
      const change = item as Extract<ThreadItem, { type: "fileChange" }>
      if (phase === "started") {
        return [
          {
            type: "tool-input-available",
            toolCallId: item.id,
            toolName: "apply_patch",
            input: { files: change.changes.map((c) => c.path) },
          },
        ]
      }
      return [
        {
          type: "tool-output-available",
          toolCallId: item.id,
          output: { status: change.status },
        },
        ...change.changes.map((c): RunChunk => ({
          type: "data-file-change",
          data: {
            // Codex reports absolute paths; runs report worktree-relative ones.
            path: isAbsolute(c.path) ? relative(worktree, c.path) : c.path,
            change:
              c.kind.type === "add"
                ? "added"
                : c.kind.type === "delete"
                  ? "deleted"
                  : "modified",
          },
        })),
      ]
    }
    case "mcpToolCall": {
      const call = item as Extract<ThreadItem, { type: "mcpToolCall" }>
      if (phase === "started") {
        return [
          {
            type: "tool-input-available",
            toolCallId: item.id,
            toolName: `mcp__${call.server}__${call.tool}`,
            input: call.arguments ?? {},
          },
        ]
      }
      return [
        // MCP isError results carry a failed status with a null error.
        call.error || call.status === "failed"
          ? {
              type: "tool-output-error",
              toolCallId: item.id,
              errorText: call.error?.message ?? "MCP tool call failed",
            }
          : {
              type: "tool-output-available",
              toolCallId: item.id,
              output: call.result?.content ?? [],
            },
      ]
    }
    case "contextCompaction":
      return phase === "started"
        ? [{ type: "data-system-event", data: { kind: "status", status: "compacting" } }]
        : [{ type: "data-system-event", data: { kind: "compact_boundary", harness: "codex", trigger: "manual" } }]
    case "exitedReviewMode": {
      const review = (item as Extract<ThreadItem, { type: "exitedReviewMode" }>).review
      return phase === "completed" && typeof review === "string" && review.trim()
        ? [{ type: "data-system-event", data: { kind: "local_command_output", command: "review", text: review } }]
        : []
    }
    default:
      return []
  }
}

const CODEX_INIT_PROMPT =
  "Create or update AGENTS.md in the repository root with concise guidance on project structure, build/test commands, and conventions."

function extractCodexSkills(response: SkillsListResponse): { name: string; description?: string }[] {
  const entries = [
    ...(response.skills ?? []),
    ...(response.data ?? []).flatMap(group => group.skills ?? []),
  ]
  const seen = new Set<string>()
  const skills: { name: string; description?: string }[] = []
  for (const entry of entries) {
    if (!entry || entry.enabled === false || typeof entry.name !== "string") continue
    const name = entry.name.trim()
    if (!name) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const description = (entry.shortDescription ?? entry.description ?? "").trim()
    skills.push({ name, ...(description ? { description } : {}) })
  }
  return skills
}

/**
 * Rewrite a runtime-discovered Codex skill invoked via `/<skill> [args]` into `$<skill> [args]`
 * so Codex resolves it as a native skill rather than literal slash text (#3333).
 */
export function rewriteCodexSkillSlash(
  message: string,
  slash: { name: string; args?: string } | undefined,
  discoveredSkills: ReadonlyMap<string, string> | ReadonlySet<string>,
): string {
  if (!slash) return message
  const cleaned = normalizeCommandName(slash.name)
  const key = cleaned.toLowerCase()
  if (!key || key === "compact" || key === "review" || key === "init") return message
  const canonical = discoveredSkills instanceof Map
    ? discoveredSkills.get(key)
    : discoveredSkills.has(key) ? cleaned : undefined
  if (!canonical) return message
  const args = slash.args?.trim()
  return args ? `$${canonical} ${args}` : `$${canonical}`
}

/**
 * Codex's plan, sent as `turn/plan/updated` rather than as a thread item, as the `update_plan` call it is: its input
 * in the tool's own shape (`plan: { step, status }[]`, `in_progress`), answered at once with the tool's own reply, so
 * the thread reads each revision like Claude Code's TodoWrite. `seq` keeps each revision's call id apart.
 */
function codexPlanChunks(update: TurnPlanUpdatedNotification, seq: number): RunChunk[] {
  const toolCallId = `plan-${update.turnId}-${seq}`
  const plan = update.plan.map(({ step, status }) => ({ step, status: status === "inProgress" ? "in_progress" : status }))
  return [
    { type: "tool-input-available", toolCallId, toolName: "update_plan", input: { ...(update.explanation ? { explanation: update.explanation } : {}), plan } },
    { type: "tool-output-available", toolCallId, output: "Plan updated" },
  ]
}

function handleCodexItemNotification(
  method: string,
  params: unknown,
  context: {
    sessionId: string | null
    activeTurn: string | null
    worktree: string
    streamed: Set<string>
    activeCommands: Set<string>
    queue: EventQueue
    toolOutput: ToolOutputStream
    observe: (phase: "started" | "completed", event: ItemNotification) => void
  },
): boolean {
  switch (method) {
    case "item/commandExecution/outputDelta": {
      const progress = params as { threadId?: string; turnId?: string; itemId?: string; delta?: string }
      if (progress.threadId === context.sessionId && progress.turnId === context.activeTurn && typeof progress.delta === "string" && progress.delta.length > 0) {
        context.queue.progress()
        if (typeof progress.itemId === "string" && context.activeCommands.has(progress.itemId))
          context.toolOutput.append(progress.itemId, progress.delta)
      }
      return true
    }
    // Codex may revise a proposed plan on completion. Its draft must
    // never enter the answer, exports or the next turn's input.
    case "item/plan/delta": {
      const { threadId, itemId, delta } = params as DeltaNotification
      if (threadId === context.sessionId && typeof delta === "string" && delta)
        context.queue.chunk({ type: "data-plan-delta", id: itemId, data: delta, transient: true })
      return true
    }
    case "item/agentMessage/delta": {
      const { itemId, delta } = params as DeltaNotification
      // An empty delta must not hide the completed item's full message.
      if (typeof delta !== "string" || delta.length === 0) return true
      if (!context.streamed.has(itemId)) {
        context.streamed.add(itemId)
        context.queue.chunk({ type: "text-start", id: itemId })
      }
      context.queue.chunk({ type: "text-delta", id: itemId, delta })
      return true
    }
    case "item/reasoning/summaryTextDelta": {
      const { itemId, delta } = params as DeltaNotification
      if (!context.streamed.has(itemId)) {
        context.streamed.add(itemId)
        context.queue.chunk({ type: "reasoning-start", id: itemId })
      }
      context.queue.chunk({ type: "reasoning-delta", id: itemId, delta })
      return true
    }
    case "item/started":
    case "item/completed": {
      const phase = method === "item/started" ? "started" : "completed"
      const event = params as ItemNotification
      if (event.item.type === "commandExecution") {
        if (phase === "started") context.activeCommands.add(event.item.id)
        else { context.activeCommands.delete(event.item.id); context.toolOutput.finish(event.item.id) }
      }
      context.observe(phase, event)
      for (const chunk of codexItemChunks(phase, event.item, context.streamed, context.worktree, text => context.toolOutput.maskText(text)))
        context.queue.chunk(chunk)
      return true
    }
    default:
      return false
  }
}

export class CodexAdapter implements AgentAdapter {
  readonly harness = "codex" as const
  readonly capabilities = { supportsInterject: true, supportsResume: true }
  readonly envAllow: readonly string[] = []

  constructor(private readonly options: CodexAdapterOptions) {}

  start(options: StartOptions): Promise<AgentSession> {
    const continued = options.continueSession
    if (options.requireSessionResume && !continued)
      return Promise.reject(
        new Error("Original Codex question session is required"),
      )
    return continued
      ? this.open(continued.sessionId, "continue", continued.message, options)
      : this.open(null, "new", options.prompt, options)
  }

  resume(sessionId: string, options: SessionOptions): Promise<AgentSession> {
    return this.open(sessionId, "restart", options.planTask ? RESUME_PLAN_MESSAGE : RESUME_MESSAGE, options)
  }

  /**
   * `restart`: this run's own thread after a daemon restart. `continue`:
   * an earlier run's thread, for a follow-up run. Both require the original thread.
   */
  private async open(
    threadId: string | null,
    mode: "new" | "restart" | "continue",
    firstMessage: string,
    options: SessionOptions &
      Partial<Pick<StartOptions, "prompt" | "inputContext" | "continueSession">>,
  ): Promise<AgentSession> {
    const goal = options.codexGoal ? codexGoalExecutionSchema.parse(options.codexGoal) : undefined
    if (goal && mode === 'restart') throw new Error('Codex goal recovery requires restored usage and authorization')
    const priorUsage = goal?.priorUsage
    if (goal && priorUsage && (mode !== 'continue' || !threadId || (goal.tokenBudget !== null && priorUsage.tokensUsed >= goal.tokenBudget)))
      throw new Error('Codex goal recovery requires the original thread and remaining budget')
    const goalBudget = goal?.tokenBudget == null ? null : goal.tokenBudget - (priorUsage?.tokensUsed ?? 0)
    const directive = options.continueSession?.followUpControl
    const planTask = options.planTask ?? (directive?.kind === 'plan' ? directive.task : undefined)
    if (goal && planTask) throw new Error('Select one Codex execution mode')
    const approval = requireRunToolApproval(options.runId, options.toolApproval)
    if (!await approval.checkLive()) { approval.revoke(); throw new Error('Run tool approval unavailable') }
    const log = options.log.child({ harness: "codex" })
    const mailboxCatalogue = options.mailbox ? codexMailboxCatalogue(options.mailbox) : undefined
    const paths = runPaths(this.options.stateDir, options.runId)
    const runDir = await claimRunDir(paths)
    if (options.localCli) options = { ...options, env: localCliEnvironment("codex", options.env) }
    const nativeHome = options.localCli || options.machineEnvironment
    if (!nativeHome && mode === "continue" && options.continueSession) {
      try {
        const earlier = runPaths(
          this.options.stateDir,
          options.continueSession.runId,
        ).runDir
        carryHistory(
          join(earlier, "codex-home"),
          join(runDir, "codex-home"),
          CODEX_HISTORY,
        )
      } catch (error) {
        approval.revoke()
        throw new Error(goal ? 'Original Codex Goal thread history is unavailable' : "Original Codex thread history is unavailable", {
          cause: error,
        })
      }
    }
    // Only a managed, run-owned home may be prepared, copied or wiped.
    const codexHome = nativeHome
      ? { home: options.env.CODEX_HOME ?? join(options.env.HOME, '.codex') }
      : prepareCodexHome(join(runDir, "codex-home"), log)
    if (options.machineEnvironment) mkdirSync(codexHome.home, { recursive: true, mode: 0o700 })
    const mailboxResumeVersion = mailboxCatalogue && threadId ? verifyCodexMailboxResume(
      this.options.stateDir,
      mode === 'continue' ? options.continueSession!.runId : options.runId,
      codexHome.home, threadId, mailboxCatalogue,
    ) : null
    const computerMcp = planTask ? undefined : options.localTurns ? options.localTurns.computer?.spec
      : this.options.computerMcp ?? this.options.computerProvider?.(options.runId, options.policy)
    const binary = options.localCli ? installedBinary("codex", this.options.binary)
      : this.options.binary ?? await this.options.ensureBinary?.() ?? "codex"
    if (!binary) throw new Error("The selected local Codex CLI is no longer installed")
    // The official platform package includes code-mode helpers beside Codex.
    // Only an absolute host-selected CLI directory enters the filtered PATH.
    const childPath = isAbsolute(binary) ? dirname(binary) + delimiter + (options.env.PATH ?? '') : options.env.PATH
    const credential = codexCredential(options.modelCredential)
    const context = {
      ...sessionRunContext(options, this.harness),
      childPath,
      runDir,
      privateDir: paths.privateDir,
    }
    const ctx = new RunContext(context)
    // Ask the same catalogue as tools/list, independent of the stdio transport.
    const handInTools = new Set(mikkaMcpToolCatalogue(runMcpProfile(context)).map(tool => tool.name))
    // A hand-in the last daemon never got to act on ends the session now.
    const earlier = mode === "restart" ? ctx.readHandoff(log) : null
    if (threadId && earlier) return endedSession(threadId, earlier)
    ctx.clearHandoff()
    const mcp = options.localTurns?.bind(ctx, handInTools) ?? ctx.mcpServer()
    const traceContext = options.traceContext ?? daemonTracer.capture()
    const currentContext = () => options.localTurns?.context ?? ctx
    const currentLog = () => options.localTurns?.log ?? log
    const currentMailbox = () => options.localTurns ? options.localTurns.mailbox : options.mailbox
    const currentTraceContext = () => options.localTurns?.traceContext ?? traceContext
    const currentHandInTools = () => options.localTurns?.handInTools ?? handInTools
    let nativeGenerations: Awaited<ReturnType<typeof startCodexGenerationCollector>> | undefined
    let nativeUnavailableReason: GenerationMetrics['nativeUnavailableReason']
    const closeNativeGenerations = (cliExitObserved: boolean) => {
      if (!nativeGenerations) return
      const drain = nativeGenerations.close(cliExitObserved).then(receipt =>
        daemonTracer.span('daemon.ai.collection', { 'mikka.harness': 'codex', ...codexGenerationReceiptAttributes(receipt) }, async () => {}, { traceContext: currentTraceContext() }))
      daemonTracer.registerGenerationDrain(drain)
      void drain.then(() => daemonTracer.flush()).catch(() => {})
    }
    const argv = [
      binary,
      "app-server",
      ...(goal ? ["--enable", "goals"] : []),
      ...(options.nativeInput && !planTask ? ['-c', 'features.default_mode_request_user_input=true'] : []),
      "-c", `features.shell_tool=${rawCliShellAvailable(runPolicy(options.policy))}`,
      ...(planTask ? [] : [
        "-c", `mcp_servers.${MCP_SERVER_NAME}.command=${toml(mcp.command)}`,
        // Hand-in tools must be ready before the first turn, including native resume.
        "-c", `mcp_servers.${MCP_SERVER_NAME}.required=true`,
        "-c",
        `mcp_servers.${MCP_SERVER_NAME}.args=${toml(mcp.args)}`,
        ...(options.mcp && !options.localTurns ? ["-c", `mcp_servers.${MCP_SERVER_NAME}.env_vars=${toml(Object.keys(ctx.decisionMcpEnv()))}`] : []),
        ...Object.entries(mcp.env).filter(([key]) => !key.startsWith("MIKKA_DECISION_MCP_")).flatMap(([key, value]) => [
          "-c",
          `mcp_servers.${MCP_SERVER_NAME}.env.${key}=${toml(value)}`,
        ]),
      ]),
      ...(computerMcp ? [
        "-c", `mcp_servers.${COMPUTER_MCP_SERVER_NAME}.command=${toml(computerMcp.command)}`,
        "-c", `mcp_servers.${COMPUTER_MCP_SERVER_NAME}.args=${toml(computerMcp.args)}`,
        ...Object.entries(computerMcp.env).flatMap(([key, value]) => ["-c", `mcp_servers.${COMPUTER_MCP_SERVER_NAME}.env.${key}=${toml(value)}`]),
      ] : []),
      ...codexAppArgs(planTask ? undefined : options.apps),
      ...credential.args,
      // Custom API-key and hosted-broker providers own their retry settings.
      // The reserved built-in OpenAI provider rejects overrides and keeps its
      // native finite retry loop; never replace official subscription auth.
      ...(credential.args.length ? [
        "-c", "model_providers.mikka.request_max_retries=2",
        "-c", "model_providers.mikka.stream_max_retries=2",
      ] : []),
      ...(options.machineEnvironment ? ["-c", 'shell_environment_policy.inherit="all"', "-c", 'shell_environment_policy.ignore_default_excludes=true'] : []),
      // Personal devices retain their own run temp paths.
      ...Object.entries(ctx.tempEnv()).flatMap(([key, value]) => [
        "-c",
        `shell_environment_policy.set.${key}=${toml(value)}`,
      ]),
      ...(this.options.cliTiming?.args ?? []),
    ]
    ctx.assertLaunchInputs()
    const spawnOptions = {
      cwd: ctx.worktree,
      env: { ...options.env, ...(childPath ? { PATH: childPath } : {}), ...ctx.tempEnv(), ...(!options.localTurns && ctx.decisionMcpEnv()), ...credential.env, CODEX_HOME: codexHome.home,
        ...this.options.cliTiming?.env },
      pidFile: paths.pidFile,
      marker: ctx.runDir,
    }
    if (daemonTracer.generationsEnabled && traceContext) {
      const bypass = codexTraceEnvironment(spawnOptions.env)
      if (!bypass) {
        nativeUnavailableReason = 'platform_proxy_unverified'
        void daemonTracer.span('daemon.ai.collection', { 'mikka.harness': 'codex', 'mikka.ai.native_unavailable_reason': nativeUnavailableReason },
          async () => {}, { traceContext }).catch(() => {})
      } else {
        try {
          nativeGenerations = await startCodexGenerationCollector(metrics => daemonTracer.generation(metrics, currentTraceContext()))
          argv.push(...nativeGenerations.args)
          Object.assign(spawnOptions.env, nativeGenerations.env, bypass)
        } catch (error) {
          nativeUnavailableReason = 'receiver_start_failed'
          void daemonTracer.span('daemon.ai.collection', { 'mikka.harness': 'codex', 'mikka.ai.rejected_batches': 1, 'mikka.ai.native_flush_confirmed': false,
            'mikka.ai.native_unavailable_reason': nativeUnavailableReason }, async span => { span.fail(error) }, { traceContext }).catch(() => {})
        }
      }
    }
    let child: Awaited<ReturnType<typeof spawnCli>>
    try { child = await this.options.spawnCli(argv, spawnOptions) }
    catch (error) { closeNativeGenerations(false); throw error }
    // Existing owned-child shutdown determines the deadline. The receiver
    // stays live through native exporter shutdown and drains in the background.
    void child.exited.then(() => closeNativeGenerations(true))
    // A revoked run gate stops the CLI (no sandbox launcher owns it any more).
    const queue = new EventQueue()
    const off = options.toolApproval!.onRevoke(() => {
      queue.cancelInputs()
      void child.kill().catch(() => undefined)
    })
    void child.exited.finally(off)
    // After the whole group is gone (`exited` kills it first).
    void child.exited.then(() => { wipeRunCredentials(runDir) })
    const { rpc, requestIds } = jsonlConnection(child.process.stdout, child.process.stdin)
    const streamed = new Set<string>(), activeCommands = new Set<string>()
    const toolOutput = new ToolOutputStream({ emit: chunk => queue.chunk(chunk), getMasker: () => options.localTurns ? options.localTurns.masker : options.masker?.(), secrets: adapterToolOutputSecrets(options) })
    let plans = 0
    let activeTurn: string | null = null
    let pendingTurnStart: Promise<void> | undefined
    let goalStarted = false
    let goalRestoredPaused = false
    let goalProgress: CodexGoalProgress | null = null
    let pendingGoalInterrupt: { turnId: string; settle: () => void } | undefined
    let pendingControlTurn = false
    let ending = false
    let cancelling = false
    const sensitiveText = [...userTexts(options.prompt ?? firstMessage, options.inputContext),
      ...userTexts(options.continueSession?.message ?? "", options.continueSession?.inputContext),
      options.modelCredential?.key ?? "", options.apps?.token ?? "", ...taskMcpSecretValues(options.apps?.servers)]
    const capture = (error: unknown) => codexTurnFailure(error, { runId: options.localTurns?.runId ?? options.runId, appVersion: DAEMON_VERSION, provider: "codex", credential: credentialSource(options), sensitiveText })
    let failureDetails: RunFailure | undefined
    let lastError: string | undefined
    let lastFailure: CodexFailureInfo = { category: 'unknown' }
    let providerFailure: ProviderFailure | undefined
    let turnStartFailure: string | undefined
    const subscriptionFailure = (phase: CodexFailurePhase, info: CodexFailureInfo) => {
      try { currentLog().warn({ event: 'codex_subscription_turn_failed', phase, ...info }, 'Codex subscription turn failed') }
      catch { /* Diagnostics never replace the original terminal outcome. */ }
      return codexFailureMessage(phase, info)
    }
    /** The CLI's quota or rate-limit failure seen this turn, and the plan's latest windows. */
    let quota: QuotaSignal | undefined
    let rateLimits: CodexRateLimits | undefined
    let usage = { inputTokens: 0, outputTokens: 0 }
    let turnUsage: typeof usage | undefined
    const generations = new CodexGenerationMetrics(metrics => {
      turnUsage = {
        inputTokens: (turnUsage?.inputTokens ?? 0) + (metrics.inputTokens ?? 0),
        outputTokens: (turnUsage?.outputTokens ?? 0) + (metrics.outputTokens ?? 0),
      }
      if (nativeGenerations) nativeGenerations.collector.observeFallback(metrics, sessionId)
      else daemonTracer.generation({ ...metrics, nativeUnavailableReason }, currentTraceContext())
    })
    const registeredMcpTool = (server: string, tool: string) =>
      (server === MCP_SERVER_NAME && currentHandInTools().has(tool)) ||
      (Boolean(computerMcp) && server === COMPUTER_MCP_SERVER_NAME && ['get_desktop_state','click','type_text','press_key','scroll'].includes(tool)) ||
      registeredRunAppServer(options.apps,server)

    const callbacks = codexNativeCallbacks({
      queue, approval, sensitiveText, requestIds, registeredMcpTool,
      current: () => ({ sessionId, activeTurn, pendingTurnStart, ending, cancelling }),
    })

    /** A native local turn may finish while its App Server stays subscribed. */
    let ended: Promise<void> | undefined
    const finish = (event: Parameters<EventQueue["exit"]>[0] | null) => {
      if (ended !== undefined) return ended
      if (event && !ending && !cancelling && options.localTurns?.idle(queue, event)) return Promise.resolve()
      ending = true
      // Publish before close revokes the gate: an owner revocation listener
      // can synchronously re-enter cancel(), which must join this outcome.
      ended = Promise.resolve().then(() => close(event))
      return ended
    }
    const close = async (event: Parameters<EventQueue["exit"]>[0] | null) => {
      ending = true
      callbacks.close(); activeCommands.clear(); toolOutput.dispose()
      options.toolApproval?.revoke()
      rpc.dispose()
      await child.kill()
      if (event) {
        const { failureDetails: supplied, ...terminal } = event
        queue.exit({ ...terminal, ...(event.outcome === "failed" && (supplied ?? failureDetails) ? { failureDetails: supplied ?? failureDetails } : {}) })
      }
    }

    rpc.onRequest(async (method, params, token) => {
      if (method === 'item/tool/requestUserInput')
        return options.nativeInput ? callbacks.requestInput(params, token) : { answers: {} }
      if (method === 'mcpServer/elicitation/request')
        return planTask ? { action: 'decline' } : callbacks.elicit(params)
      if (method === 'item/tool/call') {
        if (pendingTurnStart !== undefined) await pendingTurnStart
        const call = params as { threadId?: unknown; turnId?: unknown; namespace?: unknown; tool?: unknown; arguments?: unknown }
        const mailbox = currentMailbox()
        const valid = mailbox && !planTask && !ending && call.threadId === sessionId && call.turnId === activeTurn && activeTurn !== null && call.namespace === null && typeof call.tool === 'string'
        const result = valid ? mailboxToolResult(await mailbox.request({ operation: 'call', name: call.tool, arguments: call.arguments })) : { isError: true, content: [{ type: 'text' as const, text: 'Run mailbox scope unavailable' }] }
        return { contentItems: result.content.map(part => ({ type: 'inputText', text: part.text })), success: !result.isError }
      }
      if (method === "account/chatgptAuthTokens/refresh") {
        void finish({ outcome: "failed", error: SUBSCRIPTION_AUTH_ERROR })
        throw new Error(SUBSCRIPTION_AUTH_ERROR)
      }
      if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
        if (!options.toolApproval) return { decision: "decline" }
        if (pendingTurnStart !== undefined) await pendingTurnStart
        const call = params as { threadId?: unknown; turnId?: unknown; itemId?: unknown; approvalId?: unknown; grantRoot?: unknown; availableDecisions?: unknown } | null
        if (!call || ending || call.threadId !== sessionId || call.turnId !== activeTurn || typeof call.itemId !== 'string' || !activeTurn) return { decision: "decline" }
        // A grantRoot can widen writes for a session; this bridge grants only
        // one exact operation. Never convert it into a session-wide grant.
        if (method === 'item/fileChange/requestApproval' && call.grantRoot != null) return { decision: 'cancel' }
        if (call.availableDecisions != null && (!Array.isArray(call.availableDecisions) || !call.availableDecisions.includes('accept'))) return { decision: 'cancel' }
        if (call.approvalId != null && (typeof call.approvalId !== 'string' || !call.approvalId)) return { decision: 'decline' }
        // Approvals are "never"; a request that still arrives goes ahead while the run is live.
        // Do not grant a session or policy amendment in place of one action.
        return { decision: !planTask && await options.toolApproval.checkLive() && !options.toolApproval.revoked && !ending && call.turnId === activeTurn ? 'accept' : 'decline' }
      }
      if (method === "item/permissions/requestApproval") return { permissions: {}, scope: "turn" }
      currentLog().warn({ method }, "unhandled codex request; declining")
      return { decision: "decline" }
    })
    let pauseRequested = false
    const observeGoal = (value: unknown) => {
      if (!goal || !goalStarted || ending) return
      const progress = readCodexGoal(value, sessionId, goal.objective)
      if (!progress || (priorUsage && !pauseRequested && progress.status === 'paused')) return
      if (goalProgress && (
        (goalProgress.status !== 'active' && progress.status !== goalProgress.status) ||
        progress.tokensUsed < goalProgress.tokensUsed ||
        progress.timeUsedSeconds < goalProgress.timeUsedSeconds ||
        (progress.status === goalProgress.status &&
          progress.tokensUsed === goalProgress.tokensUsed && progress.timeUsedSeconds === goalProgress.timeUsedSeconds)
      )) return
      goalProgress = progress
      queue.chunk({ type: 'data-codex-goal', id: 'codex-goal', data: { goalId: goal.id, sessionId, status: progress.status,
        tokensUsed: progress.tokensUsed + (priorUsage?.tokensUsed ?? 0), timeUsedSeconds: progress.timeUsedSeconds + (priorUsage?.timeUsedSeconds ?? 0) } })
    }
    const finishGoal = () => {
      if (!goalProgress || goalProgress.status === 'active') return
      if (goalProgress.status === 'complete') return finish({ outcome: 'succeeded', stopReason: 'goal_finished' })
      return finish({ outcome: 'succeeded', stopReason: 'goal_stopped' })
    }
    rpc.onNotification((method: string, params: unknown) => {
      // A subagent/late foreign thread cannot rewrite the authority of this
      // host-bound run. Turn authority comes from our turn/start response.
      if (currentMailbox() && (method.startsWith('item/') || method.startsWith('turn/') || method === 'thread/tokenUsage/updated') && (params as { threadId?: unknown } | null)?.threadId !== sessionId) return
      if (goal && (method.startsWith('item/') || method.startsWith('turn/')) &&
          (!goalStarted || (params as { threadId?: unknown } | null)?.threadId !== sessionId)) return
      if (handleCodexItemNotification(method, params, {
        sessionId, activeTurn, worktree: ctx.worktree, streamed, activeCommands, queue, toolOutput, observe: callbacks.observe,
      })) return
      switch (method) {
        case 'serverRequest/resolved':
          return callbacks.resolved(params)
        case 'thread/goal/updated': {
          const update = params as { threadId?: unknown; goal?: unknown } | null
          if (update?.threadId !== sessionId) return
          observeGoal(update.goal)
          if (goalStarted && !activeTurn) void finishGoal()
          return
        }
        case "turn/plan/updated": {
          const update = params as TurnPlanUpdatedNotification
          if (update.threadId !== sessionId || !Array.isArray(update.plan)) return
          for (const chunk of codexPlanChunks(update, ++plans)) queue.chunk(chunk)
          return
        }
        case "turn/started": {
          if ((params as TurnNotification).threadId !== sessionId) return
          const startedId = (params as TurnNotification).turn.id
          if (options.nativeInput && activeTurn && startedId !== activeTurn) return
          if (goal) {
            if (ending || activeTurn) return
            activeTurn = startedId
            generations.startTurn()
          } else if (!currentMailbox()) activeTurn = startedId
          else if (pendingControlTurn && !activeTurn) {
            activeTurn = startedId
            pendingControlTurn = false
          }
          return
        }
        case "thread/tokenUsage/updated": {
          const notification = params as TokenUsageNotification
          if (notification.threadId !== sessionId) return
          const { total } = notification.tokenUsage
          generations.observe(notification.tokenUsage, runtimeModel)
          usage = {
            inputTokens: total.inputTokens,
            outputTokens: total.outputTokens,
          }
          return
        }
        case "account/rateLimits/updated":
          rateLimits = (params as RateLimitsNotification).rateLimits
          return
        case "error": {
          const { error, willRetry, threadId: errorThread } = params as ErrorNotification
          if (willRetry || (errorThread && errorThread !== sessionId)) return
          quota = mergeQuota(quota, codexQuotaSignal(error, rateLimits))
          const failure = capture(error)
          failureDetails = failure.failureDetails
          lastFailure = failure.info
          providerFailure = failure.providerFailure
          lastError = options.subscriptionBinding
            ? subscriptionFailure('error_notification', lastFailure)
            : providerFailure ? providerFailureMessage(providerFailure) : `Codex: ${error.message}`
          return
        }
        case "turn/completed":
          if ((params as TurnNotification).threadId !== sessionId) return
          if ((goal || (options.nativeInput && activeTurn)) && (params as TurnNotification).turn.id !== activeTurn) return
          if (currentMailbox() && pendingTurnStart !== undefined) {
            const completed = (params as TurnNotification).turn
            void pendingTurnStart.then(() => {
              if (!ending && (completed.id === activeTurn || pendingControlTurn)) {
                activeTurn = null
                pendingControlTurn = false
                return turnCompleted(completed)
              }
            }).catch(() => undefined)
            return
          }
          if (currentMailbox() && (params as TurnNotification).turn.id !== activeTurn && !pendingControlTurn) return
          activeTurn = null
          pendingControlTurn = false
          void turnCompleted((params as TurnNotification).turn)
          return
        default:
          return
      }
    })
    rpc.listen()

    const turnCompleted = async (turn: TurnNotification["turn"]) => {
      callbacks.endTurn(turn.id); activeCommands.clear(); toolOutput.reset(); streamed.clear()
      if (pendingGoalInterrupt?.turnId === turn.id) pendingGoalInterrupt.settle()
      generations.endTurn()
      queue.chunk({
        type: "data-usage",
        data: {
          ...usage,
          turnUsage,
          model: runtimeModel ?? undefined,
          // Priced later with the LiteLLM table (ADR 0003).
          costUsd: null,
          source: "codex app-server thread/tokenUsage",
        },
      })
      turnUsage = undefined
      if (ending) return
      if (cancelling) return finish({ outcome: "cancelled" })
      const handoff = currentContext().readHandoff(currentLog())
      if (handoff && (!goal || handoff.stopReason !== 'submitted')) return finish(handoff)
      if (turn.status === "failed" || lastError) {
        const failure = turn.error ? capture(turn.error) : undefined
        if (failure) failureDetails = failure.failureDetails
        providerFailure = failure?.providerFailure ?? providerFailure
        quota = mergeQuota(quota, codexQuotaSignal(turn.error, rateLimits))
        return finish({
          outcome: "failed",
          ...(providerFailure ? { providerFailure } : {}),
          ...(quota ? { quota } : {}),
          error: options.subscriptionBinding
            ? subscriptionFailure('turn_completed', failure && failure.info.category !== 'unknown' ? failure.info : lastFailure)
            : providerFailure ? providerFailureMessage(providerFailure)
              : turn.error?.message ? `Codex: ${turn.error.message}` : lastError,
        })
      }
      if (goal && turn.status === 'completed') return finishGoal()
      if (goal) return finishGoal() ?? finish({ outcome: 'failed', error: 'Codex goal turn was interrupted' })
      if (planTask && turn.status === 'completed') return finish({ outcome: 'succeeded', stopReason: 'plan_finished' })
      return finish({ outcome: "succeeded" })
    }

    let sessionId = threadId ?? ""
    let runtimeModel: string | null = null
    let supportsPlan = false
    let resumedInPlanMode = false
    const startTurn = async (message: string, inputContext?: SendOptions['inputContext']) => {
      const planning = Boolean(planTask)
      if (planning && (!supportsPlan || !runtimeModel)) throw new Error('Codex Plan Mode is unavailable')
      sensitiveText.push(message)
      failureDetails = undefined
      lastError = undefined
      lastFailure = { category: 'unknown' }
      providerFailure = undefined
      turnStartFailure = undefined
      quota = undefined
      if (options.subscriptionBinding && !await approval.checkLive()) throw new Error('Run tool approval unavailable')
      turnUsage = undefined
      generations.startTurn()
      const result = rpc.sendRequest<{ turn: { id: string } }>("turn/start", {
        threadId: sessionId,
        input: codexInput(message, inputContext),
        ...(options.effort ? { effort: options.effort } : {}),
        ...(options.serviceTier ? { serviceTier: options.serviceTier } : {}),
        ...(planning ? { sandboxPolicy: { type: 'readOnly', networkAccess: false } } : {}),
        ...(runtimeModel && (planning || resumedInPlanMode) ? {
          collaborationMode: {
            mode: planning ? 'plan' : 'default',
            settings: {
              model: runtimeModel,
              reasoning_effort: options.effort ?? null,
              developer_instructions: planning ? null : currentContext().instructions(),
            },
          },
        } : {}),
      } satisfies TurnStartParams)
      const response = result.catch((error: unknown) => {
        const failure = capture(error)
        failureDetails = failure.failureDetails
        providerFailure = failure.providerFailure
        if (options.subscriptionBinding) turnStartFailure = subscriptionFailure('turn_start', failure.info)
        if (providerFailure) throw Object.assign(new ProviderFailureError(providerFailure), { failureDetails, cause: error })
        if (options.subscriptionBinding) throw Object.assign(new Error(turnStartFailure, { cause: error }), { failureDetails })
        throw Object.assign(error instanceof Error ? error : new Error(errorMessage(error), { cause: error }), { failureDetails })
      })
      if (currentMailbox() || options.nativeInput) {
        pendingTurnStart = response.then(({ turn }) => { if (!ending) activeTurn = turn.id })
        try { await pendingTurnStart } finally { pendingTurnStart = undefined }
      } else { const { turn } = await response; activeTurn ??= turn.id }
      runRuntimeTimings.agentAccepted(options.localTurns?.runId ?? options.runId, 'codex_turn_start_ack')
    }

    const startControl = async (method: "thread/compact/start" | "review/start", instructions?: string) => {
      if (ending) throw new Error("The Codex session already ended")
      const compact = method === "thread/compact/start"
      if (compact) queue.chunk({ type: "data-system-event", data: { kind: "status", status: "compacting" } })
      const trimmed = instructions?.trim()
      const request = rpc.sendRequest<{ turn?: { id?: string } } | null>(method, {
        threadId: sessionId,
        ...(!compact && { target: trimmed ? { type: "custom", instructions: trimmed } : { type: "uncommittedChanges" } }),
      })
      const tracked = request.then(result => {
        if (ending) return
        const turnId = result && typeof result === "object" && typeof result.turn?.id === "string" && result.turn.id ? result.turn.id : null
        if (turnId) {
          activeTurn = turnId
          pendingControlTurn = false
        } else if (!activeTurn) {
          pendingControlTurn = true
        }
      })
      if (currentMailbox()) {
        pendingControlTurn = true
        pendingTurnStart = tracked
      }
      try {
        await tracked
      } catch (error) {
        if (currentMailbox()) pendingControlTurn = false
        if (compact) queue.chunk({
          type: "data-system-event",
          data: { kind: "status", status: "idle", compactResult: "failed", compactError: errorMessage(error) },
        })
        throw error
      } finally {
        if (pendingTurnStart === tracked) pendingTurnStart = undefined
      }
    }

    void child.exited.then(({ code, signal }) => {
      if (ending) return
      ending = true
      activeCommands.clear(); toolOutput.dispose(); rpc.dispose()
      if (cancelling) return queue.exit({ outcome: "cancelled" })
      const handoff = currentContext().readHandoff(currentLog())
      if (handoff && (!goal || handoff.stopReason !== 'submitted')) return queue.exit(handoff)
      queue.exit({
        outcome: "failed",
        failureDetails: failureDetails ?? capture(new Error("codex_cli_exited_early")).failureDetails,
        ...(providerFailure ? { providerFailure } : {}),
        ...(quota ? { quota } : {}),
        error: options.subscriptionBinding
          ? subscriptionFailure('child_exit', { category: 'cli_exited_early' })
          : providerFailure ? providerFailureMessage(providerFailure) : `codex app-server exited (${signal ?? code}): ${child.stderrTail() || "no output"}`
      })
    })

    const ready = <T,>(step: Promise<T>, label: string) =>
      untilReady(child, step, `codex ${label}`)
    let startupPhase: 'initialize' | 'thread_start' | 'turn_start' = 'initialize'
    const discoveredSkills = new Map<string, string>()
    let skillsDiscovery: Promise<void> = Promise.resolve()
    const waitForSkillsDiscovery = async () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([skillsDiscovery, new Promise<void>(resolve => { timer = setTimeout(resolve, 1_500) })])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }
    const dispatch = async (message: string, { slashCommand, mode, inputContext }: SendOptions, first = false) => {
      if (slashCommand) {
        const command = normalizeCommandName(slashCommand.name).toLowerCase()
        if (command === "compact" || command === "review") {
          const method = command === "compact" ? "thread/compact/start" : "review/start"
          const started = startControl(method, slashCommand.args)
          return first ? ready(started, method) : started
        }
        if (command === "init") {
          const started = startTurn(CODEX_INIT_PROMPT)
          return first ? ready(started, "turn/start") : started
        }
        await waitForSkillsDiscovery()
        if (ending) throw new Error("The Codex session already ended")
        message = rewriteCodexSkillSlash(message, slashCommand, discoveredSkills)
      }
      if (first) return ready(startTurn(message, inputContext), "turn/start")
      if (activeTurn) {
        try {
          await rpc.sendRequest("turn/steer", {
            threadId: sessionId,
            input: codexInput(message, inputContext),
            expectedTurnId: activeTurn,
          })
          return
        } catch (error) {
          // The request was for this turn only. A refusal (or a lost reply)
          // is never permission to execute the same input on a later turn.
          const failure = codexFailureInfo(error)
          const { category, rpcCode } = failure
          const code = rpcCode === undefined ? "" : `, RPC ${rpcCode}`
          throw new Error(`Codex could not steer the active turn (${category}${code})`, { cause: failure })
        }
      }
      if (mode === "steer") throw new Error("The Codex turn is no longer active")
      await startTurn(message, inputContext)
    }
    try {
      const traceAttributes = { "mikka.harness": "codex", "mikka.run.id_hash": runIdHash(options.runId) }
      const initialized = await daemonTracer.span("daemon.adapter.cli_init", traceAttributes, () => ready(
        rpc.sendRequest<{ userAgent?: string }>("initialize", {
          clientInfo: {
            name: "mikka",
            title: "Mikka",
            version: DAEMON_VERSION,
          },
          capabilities: { experimentalApi: true },
        }),
        "initialize",
      ))
      await rpc.sendNotification("initialized")
      const mailboxNativeVersion = codexMailboxResumeVersion(initialized.userAgent)
      if (mailboxCatalogue && mode !== 'new' && (!mailboxNativeVersion || mailboxNativeVersion !== mailboxResumeVersion))
        throw new Error('Run mailbox requires a verified original Codex thread')
      const thread: Omit<ThreadResumeParams, 'threadId'> = {
        cwd: ctx.worktree,
        // Apply the same read-only boundary to the thread and the plan turn.
        approvalPolicy: "never",
        ...(planTask
          ? { sandbox: "read-only", developerInstructions: ctx.instructions('plan') }
          : { sandbox: "danger-full-access", developerInstructions: ctx.instructions(goal ? 'goal' : undefined) }),
        ...(options.model ? { model: options.model } : {}),
        ...(options.serviceTier ? { serviceTier: options.serviceTier } : {}),
      }
      const newThread = () =>
        ready(
          rpc.sendRequest<ThreadResponse>("thread/start", { ...thread, ...(mailboxCatalogue ? { dynamicTools: mailboxCatalogue } : {}) }),
          "thread/start",
        )
      let response: ThreadResponse
      startupPhase = 'thread_start'
      if (!threadId) response = await newThread()
      else {
        // Native resume can wake an existing active Goal. A new admission
        // must verify an empty slot before opening the original session.
        if (goal) {
          const prior = await ready(rpc.sendRequest<{ goal: unknown }>('thread/goal/get', { threadId }), 'thread/goal/get')
          if (prior?.goal !== null) throw new Error('The Codex thread already has a Goal')
          if (priorUsage) {
            if (!await approval.checkLive()) throw new Error('Codex goal lease ended before restoration')
            const restored = await ready(rpc.sendRequest<{ goal: unknown }>('thread/goal/set', {
              threadId, objective: goal.objective, tokenBudget: goalBudget, origin: 'user', status: 'paused',
            }), 'thread/goal/set')
            const progress = readCodexGoal(restored?.goal, threadId, goal.objective)
            if (!progress || progress.status !== 'paused' || progress.tokenBudget !== goalBudget || progress.tokensUsed !== 0 || progress.timeUsedSeconds !== 0)
              throw new Error('The restored Codex Goal did not preserve its remaining budget')
            goalRestoredPaused = true
          }
        }
        response = await ready(
          rpc.sendRequest<ThreadResponse>("thread/resume", { ...thread, threadId }),
          "thread/resume",
        )
      }
      sessionId = response.thread.id
      if (threadId && sessionId !== threadId)
        throw new Error(goal ? 'Codex resumed a different Goal thread' : "Codex resumed a different thread")
      if (mailboxCatalogue && mailboxNativeVersion) recordCodexMailboxSession(this.options.stateDir, options.runId, codexHome.home, response.thread, mailboxCatalogue, mode !== 'new', mailboxNativeVersion)
      runtimeModel = typeof response.model === "string" && response.model ? response.model : null
      resumedInPlanMode = response.collaborationMode?.mode === 'plan'
      if (resumedInPlanMode && !runtimeModel) throw new Error('Codex could not restore the run model')
      if (runtimeModel) options.onRuntimeModel?.(sessionId, runtimeModel)
      if (runtimeModel && (planTask || mailboxNativeVersion)) {
        const modes = await ready(rpc.sendRequest<{ data?: { mode?: string }[] }>('collaborationMode/list', {}), 'collaborationMode/list').catch(() => null)
        supportsPlan = modes?.data?.some(mode => mode.mode === 'plan') === true
      }

      // Emit curated Codex slash commands immediately, then enrich best-effort from `skills/list`
      // (preserving isolated CODEX_HOME for personal runs; non-blocking so fakes without skills/list stay fast).
      queue.chunk({
        type: "data-available-commands",
        id: "available-commands",
        data: { harness: "codex", commands: normalizeCodexCommands(undefined, supportsPlan) },
      })
      skillsDiscovery = rpc
        .sendRequest<SkillsListResponse>("skills/list", { cwds: [ctx.worktree] })
        .then(res => {
          if (ending || !res) return
          const skills = extractCodexSkills(res)
          for (const skill of skills) {
            const canonical = normalizeCommandName(skill.name)
            if (canonical) discoveredSkills.set(canonical.toLowerCase(), canonical)
          }
          if (skills.length) {
            queue.chunk({
              type: "data-available-commands",
              id: "available-commands",
              data: { harness: "codex", commands: normalizeCodexCommands(skills, supportsPlan) },
            })
          }
        })
        .catch(() => undefined)
      void skillsDiscovery

      startupPhase = 'turn_start'
      const continuation = mode === "continue" ? options.continueSession : undefined
      const inputContext = mode === "new" ? options.inputContext : continuation?.inputContext
      const followUpControl = continuation?.followUpControl
      if (goal) {
        if (!await approval.checkLive()) throw new Error('Codex goal lease ended before execution')
        sensitiveText.push(goal.objective)
        const input = userTexts(firstMessage, inputContext)
        if (!priorUsage && input.some(text => text.trim())) {
          await ready(rpc.sendRequest('thread/inject_items', {
            threadId: sessionId,
            items: [{ type: 'message', role: 'user', content: input.map(text => ({ type: 'input_text', text })) }],
          }), 'thread/inject_items')
        }
        if (!await approval.checkLive()) throw new Error('Codex goal lease ended before execution')
        goalStarted = true
        // Goal activation itself starts a native turn and schedules subsequent turns.
        const receipt = await ready(rpc.sendRequest<{ goal?: unknown }>('thread/goal/set', {
          threadId: sessionId,
          ...(priorUsage ? {} : { objective: goal.objective, tokenBudget: goal.tokenBudget }),
          origin: 'user',
          status: 'active',
        }), 'thread/goal/set')
        const activated = readCodexGoal(receipt?.goal, sessionId, goal.objective)
        if (!activated || (priorUsage && activated.tokenBudget !== goalBudget)) throw new Error('Codex goal receipt was invalid')
        observeGoal(receipt.goal)
      } else {
        const slashCommand = followUpControl?.kind === "compact" ? { name: "compact" }
          : followUpControl?.kind === "slash" ? followUpControl : undefined
        await dispatch(firstMessage, { inputContext, slashCommand: planTask ? undefined : slashCommand }, true)
      }
    } catch (error) {
      if (goal && priorUsage && goalRestoredPaused && !goalStarted && !ending && sessionId === threadId && await approval.checkLive()) {
        currentLog().warn({ phase: startupPhase }, 'Codex Goal resume settled before activation')
        queue.chunk({ type: 'data-codex-goal', id: 'codex-goal', data: { goalId: goal.id, sessionId, status: 'paused', ...priorUsage } })
        await finish({ outcome: 'succeeded', stopReason: 'goal_stopped' })
      } else {
        if (options.subscriptionBinding) {
          const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
          try { currentLog().warn({ event: 'codex_subscription_startup_failed', phase: startupPhase,
            reason: typeof code === 'number' ? 'rpc_refused' : 'client_startup_failed',
            ...(typeof code === 'number' && Number.isInteger(code) && code >= -32768 && code <= -32000 ? { rpcCode: code } : {}) }, 'Subscription startup failed') } catch { /* Keep the original refusal. */ }
        }
        await finish(null)
        if (error instanceof ProviderFailureError) throw error
        if (options.subscriptionBinding) throw new Error(turnStartFailure ?? SUBSCRIPTION_AUTH_ERROR, { cause: error })
        throw new Error(
          `Could not start codex app-server: ${errorMessage(error)}. ${child.stderrTail()}`.trim(),
          { cause: error },
        )
      }
    }
    log.info({ session_id: sessionId, mode }, "codex session started")

    return {
      sessionId,
      runtimeModel,
      events: () => queue.drain(),
      async send(message, sendOptions = {}) {
        if (ending) throw new Error("The Codex session already ended")
        if (goal && (sendOptions.slashCommand || !activeTurn || (goalProgress && goalProgress.status !== 'active')))
          throw new Error('Codex goal can only be steered during its active turn')
        sensitiveText.push(...userTexts(message, sendOptions.inputContext))
        await dispatch(message, sendOptions)
      },
      async compact() {
        if (goal) throw new Error('Codex goal is active')
        await startControl("thread/compact/start")
      },
      ...(goal ? { async pauseGoal(goalId: string) {
        if (goalId !== goal.id || !goalStarted || ending || cancelling || !await approval.checkLive())
          throw new Error('Codex Goal is unavailable')
        // Retry this one owner request locally. There need not be another
        // device wake while Codex is waiting for the model.
        pauseRequested = true
        for (let attempt = 0; attempt < 3; attempt++) {
          if (ending || cancelling || !await approval.checkLive()) return
          try {
            if (goalProgress?.status !== 'paused') {
              const receipt = await untilReady(child, rpc.sendRequest<{ goal?: unknown }>('thread/goal/set', {
                threadId: sessionId, origin: 'user', status: 'paused',
              }), 'codex Goal pause', 5_000)
              const progress = readCodexGoal(receipt?.goal, sessionId, goal.objective)
              if (progress?.status !== 'paused') throw new Error('Codex did not confirm the Goal pause')
              observeGoal(receipt.goal)
            }
            if (!activeTurn) { await finishGoal(); return }
            let settle!: () => void
            const settled = new Promise<void>(resolve => { settle = resolve })
            const interrupt = { turnId: activeTurn, settle }
            pendingGoalInterrupt = interrupt
            try {
              await untilReady(child, Promise.all([
                rpc.sendRequest('turn/interrupt', { threadId: sessionId, turnId: interrupt.turnId }), settled,
              ]), 'codex Goal interrupt', 5_000)
            } finally { if (pendingGoalInterrupt === interrupt) pendingGoalInterrupt = undefined }
            return
          } catch (error) {
            if (ending || cancelling || !await approval.checkLive()) return
            if (attempt === 2) {
              if (goalProgress?.status === 'paused') await finishGoal()
              else await finish({ outcome: 'failed', error: 'Codex did not confirm the Goal pause', failureDetails: capture(error).failureDetails })
              return
            }
            await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)))
          }
        }
      } } : {}),
      async cancel() {
        // Revoking the gate tears down the owned proxy/CLI immediately. Mark
        // intent first so that child exit or turn/completed cannot win the
        // race and report a successful/failed run for this cancellation.
        cancelling = true
        options.toolApproval?.revoke()
        if (activeTurn && !ending) {
          await rpc
            .sendRequest("turn/interrupt", {
              threadId: sessionId,
              turnId: activeTurn,
            })
            .catch(() => undefined)
        }
        await finish({ outcome: "cancelled" })
      },
      async detach() {
        options.toolApproval?.revoke()
        await finish(null)
      },
    }
  }
}
