// Cursor uses one ACP connection per session. Bind callbacks only once the
// session opens, so history replay and other sessions cannot affect this run.
import { Readable, Writable } from "node:stream"

import * as acp from "@agentclientprotocol/sdk"

import {
  type CliChild,
  EventQueue,
  errorMessage,
  untilReady,
} from "../agents/child"
import { nativeMcpProcess, type RunApps } from "../agents/run-apps"
import {
  COMPUTER_MCP_SERVER_NAME,
  MCP_SERVER_NAME,
  RESUME_MESSAGE,
  type RunContext,
  type McpServerSpec,
} from "../agents/run-context"
import type { Logger } from "../log"
import { DAEMON_VERSION } from "../paths"
import { daemonTracer } from "../tracing"
import { userTexts } from '../agents/run-input'
import { coerceAcpElicitationContent, toAcpNativeQuestion } from "./acp-elicitation"
import { adapterToolOutputSecrets, ToolOutputStream } from "./tool-output-stream"
import type { AgentSession, ExitEvent, SendOptions, SessionOptions, StartOptions } from "./types"

/** ACP represents both STDIO environment variables and HTTP headers as name/value pairs. */
const entries = (values: Record<string, string>) =>
  Object.entries(values).map(([name, value]) => ({ name, value }))

/** This task's Mikka MCP, optional Computer MCP and authorized apps. */
export function acpMcpServers(
  ctx: Pick<RunContext, "mcpServer">,
  apps?: RunApps,
  computerMcp?: McpServerSpec
): acp.McpServer[] {
  const stdio = (name: string, { command, args, env }: McpServerSpec) =>
    ({ name, command, args, env: entries(env) })
  const servers: acp.McpServer[] = [stdio(MCP_SERVER_NAME, ctx.mcpServer())]
  if (computerMcp) servers.push(stdio(COMPUTER_MCP_SERVER_NAME, computerMcp))
  if (!apps) return servers
  for (const { name, url } of apps.apps) {
    servers.push({
      type: "http", name, url,
      headers: [{ name: "Authorization", value: `Bearer ${apps.token}` }],
    })
  }
  for (const server of apps.servers ?? []) {
    servers.push(server.transport === "stdio"
      ? stdio(server.name, nativeMcpProcess(server))
      : { type: server.transport, name: server.name, url: server.url, headers: entries(server.headers) })
  }
  return servers
}

function toolProgressText(update: acp.ToolCallUpdate): string {
  if (typeof update.rawOutput === "string") return update.rawOutput
  if (update.rawOutput && typeof update.rawOutput === "object" && !Array.isArray(update.rawOutput)) {
    const out = (update.rawOutput as { output?: unknown }).output
    if (typeof out === "string") return out
  }
  return rawToolText(update.content)
}

class CursorEvents extends EventQueue {
  private part?: { kind: "text" | "reasoning"; id: string }
  private parts = 0
  private plans = 0
  turnSeq = 0
  turnAbort?: AbortController
  private readonly activeTools = new Set<string>()
  private readonly toolOutput: ToolOutputStream

  constructor(readonly sessionId: string, options: CursorStart) {
    super()
    this.toolOutput = new ToolOutputStream({
      emit: (chunk) => this.chunk(chunk),
      getMasker: () => (options.localTurns ? options.localTurns.masker : options.masker?.()),
      secrets: adapterToolOutputSecrets(options),
    })
  }

  startTurn() {
    this.turnSeq++
    this.turnAbort?.abort()
    this.turnAbort = new AbortController()
  }

  abortTurn() {
    this.turnAbort?.abort()
    this.turnAbort = undefined
  }

  resetTurn() {
    this.abortTurn()
    this.cancelInputs()
    this.toolOutput.reset()
    this.activeTools.clear()
  }

  endTurn(usage: acp.PromptResponse["usage"]) {
    this.resetTurn()
    this.endPart()
    if (usage) {
      // ACP reports turn totals, not individual provider generations.
      const { inputTokens, outputTokens } = usage
      this.chunk({
        type: "data-usage",
        data: { inputTokens, outputTokens, costUsd: null, source: "cursor acp prompt usage" },
      })
    }
  }

  dispose() {
    this.abortTurn()
    this.cancelInputs()
    this.activeTools.clear()
    this.toolOutput.dispose()
  }

  endPart() {
    if (!this.part) return
    const { kind, id } = this.part
    this.chunk({ type: `${kind}-end`, id })
    this.part = undefined
  }

  update(update: acp.SessionUpdate) {
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const { content } = update
        if (content.type !== "text" || !content.text) return
        const kind = update.sessionUpdate === "agent_message_chunk" ? "text" : "reasoning"
        if (kind !== this.part?.kind) {
          this.endPart()
          this.part = { kind, id: `cursor-${++this.parts}` }
          this.chunk({ type: `${kind}-start`, id: this.part.id })
        }
        this.chunk({ type: `${kind}-delta`, id: this.part.id, delta: content.text })
        return
      }
      case "tool_call":
        this.endPart()
        this.activeTools.add(update.toolCallId)
        this.chunk({
          type: "tool-input-available",
          toolCallId: update.toolCallId,
          toolName: update.kind ?? "tool",
          title: update.title,
          input: update.rawInput ?? { title: update.title },
        })
        return
      case "tool_call_update": {
        const { status, toolCallId } = update
        if (status === "in_progress" || status == null) {
          this.progress()
          if (!this.activeTools.has(toolCallId)) return
          const text = toolProgressText(update)
          if (text) this.toolOutput.replace(toolCallId, text)
          return
        }
        if (status !== "completed" && status !== "failed") return
        this.activeTools.delete(toolCallId)
        this.toolOutput.finish(toolCallId)
        this.endPart()
        const output = update.rawOutput !== undefined
          ? this.toolOutput.maskDeep(update.rawOutput)
          : this.toolOutput.maskText(rawToolText(update.content)).slice(-4000)
        if (status === "completed") {
          this.chunk({ type: "tool-output-available", toolCallId, output })
        } else {
          const errorText = typeof output === "string" ? output : JSON.stringify(output)
          this.chunk({ type: "tool-output-error", toolCallId, errorText })
        }
        return
      }
      case "plan": {
        this.endPart()
        const toolCallId = `cursor-plan-${++this.plans}`
        const plan = update.entries.map(({ content, status }) => ({ step: content, status }))
        this.chunk({ type: "tool-input-available", toolCallId, toolName: "update_plan", input: { plan } })
        this.chunk({ type: "tool-output-available", toolCallId, output: "Plan updated" })
      }
    }
  }
}

function rawToolText(content: acp.ToolCallContent[] | null | undefined): string {
  return (content ?? [])
    .map((item) =>
      item.type === "content" && item.content.type === "text"
        ? item.content.text
        : ""
    )
    .join("\n")
}

export type CursorStart = StartOptions | (SessionOptions & { restartId: string })

const allowAcpElicitation = (options: CursorStart) => !options.factoryCheck && options.kind !== "acceptance"

async function openChat(
  child: CliChild,
  agent: acp.ClientContext,
  ctx: RunContext,
  mcpServers: acp.McpServer[],
  options: CursorStart,
) {
  const params = { cwd: ctx.worktree, mcpServers }
  const init = agent.request<acp.InitializeResponse, acp.InitializeRequest>("initialize", {
    protocolVersion: acp.PROTOCOL_VERSION,
    clientInfo: { name: "mikka", version: DAEMON_VERSION },
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      ...(allowAcpElicitation(options) ? { elicitation: { form: {} } } : {}),
    },
  })
  await untilReady(child, init, "cursor initialize")

  // ActiveSession only supports session/new. session/load retains the caller's ID.
  const load = (sessionId: string) => {
    const loaded = agent.request<acp.LoadSessionResponse, acp.LoadSessionRequest>("session/load", {
      ...params,
      sessionId,
    })
    return untilReady(child, loaded, "cursor session/load")
  }
  if ("restartId" in options) {
    await load(options.restartId)
    return { sessionId: options.restartId, message: [RESUME_MESSAGE], mode: "restart" }
  }
  if (options.continueSession) {
    const { sessionId, message, inputContext } = options.continueSession
    await load(sessionId)
    return { sessionId, message: userTexts(message, inputContext), mode: "continue" }
  }

  const opened = agent.request<acp.NewSessionResponse, acp.NewSessionRequest>("session/new", params)
  const { sessionId } = await untilReady(child, opened, "cursor session/new")
  return { sessionId, message: [ctx.instructions(), ...userTexts(options.prompt, options.inputContext)], mode: "new" }
}

type ElicitationHandler = (
  params: acp.CreateElicitationRequest,
  signal: AbortSignal,
) => Promise<acp.CreateElicitationResponse>

function connectCursor(
  child: CliChild,
  current: () => CursorEvents | undefined,
  onElicitation: ElicitationHandler,
) {
  return acp.client()
    .onRequest("session/request_permission", ({ params }) => {
      const choices = current()?.sessionId === params.sessionId ? params.options : []
      const selected = choices.find(option => option.kind === "allow_always")
        ?? choices.find(option => option.kind === "allow_once")
        ?? choices[0]
      return { outcome: selected
        ? { outcome: "selected", optionId: selected.optionId }
        : { outcome: "cancelled" } }
    })
    .onRequest("elicitation/create", ({ params, signal }) => onElicitation(params, signal))
    .onNotification("session/update", ({ params }) => {
      const live = current()
      if (live?.sessionId === params.sessionId) live.update(params.update)
    })
    .connect(acp.ndJsonStream(
      Writable.toWeb(child.process.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.process.stdout) as ReadableStream<Uint8Array>
    ))
}

function createCursorElicitationHandler(
  options: CursorStart,
  activeQueue: () => CursorEvents | undefined,
): ElicitationHandler {
  let elicitSeq = 0
  const approvalLive = async () =>
    !options.toolApproval || (!options.toolApproval.revoked && await options.toolApproval.checkLive())
  return async (params, requestSignal) => {
    if (requestSignal.aborted) return { action: "cancel" }
    const active = activeQueue()
    if (!allowAcpElicitation(options) || !active || !("sessionId" in params) || params.sessionId !== active.sessionId) return { action: "decline" }
    const turnSignal = active.turnAbort?.signal
    if (!turnSignal || turnSignal.aborted) return { action: "decline" }
    if (!await approvalLive()) return { action: "cancel" }
    if (!acp.CreateElicitationRequest.isForm(params)) return { action: "decline" }
    const plan = toAcpNativeQuestion(params, {
      sessionId: active.sessionId,
      turnId: `turn-${active.turnSeq}`,
      requestId: `acp-elicit-${++elicitSeq}`,
    })
    if (!plan) return { action: "decline" }
    const controller = new AbortController()
    const abort = () => controller.abort()
    const signals = [requestSignal, turnSignal]
    if (signals.some(sig => sig.aborted)) return { action: "cancel" }
    for (const sig of signals) sig.addEventListener("abort", abort, { once: true })
    const offRevoke = options.toolApproval?.onRevoke(abort)
    try {
      const answer = await active.requestInput(plan.question, controller.signal)
      if (controller.signal.aborted || activeQueue() !== active || !await approvalLive()) return { action: "cancel" }
      if (!answer) return { action: "decline" }
      const content = coerceAcpElicitationContent(plan.fields, params.requestedSchema.required ?? [], answer)
      return content ? { action: "accept", content } : { action: "decline" }
    } finally {
      offRevoke?.()
      for (const sig of signals) sig.removeEventListener("abort", abort)
    }
  }
}

function runCursorTurn(
  agent: acp.ClientContext,
  queue: CursorEvents,
  sessionId: string,
  blocks: string[],
  traceContext: CursorStart["traceContext"],
): Promise<acp.PromptResponse> {
  return daemonTracer.span(
    "daemon.ai.turn",
    { "mikka.harness": "cursor", "mikka.ai.operation": "agent" },
    async span => {
      const result = await agent.request<acp.PromptResponse, acp.PromptRequest>("session/prompt", {
        sessionId,
        prompt: blocks.map(text => ({ type: "text", text })),
      })
      if (result.usage) {
        span.set("mikka.ai.input_tokens", result.usage.inputTokens)
        span.set("mikka.ai.output_tokens", result.usage.outputTokens)
      }
      queue.endTurn(result.usage)
      return result
    },
    { traceContext },
  )
}

export async function startCursorSession(
  child: CliChild,
  ctx: RunContext,
  mcpServers: acp.McpServer[],
  options: CursorStart,
  log: Logger
): Promise<AgentSession> {
  let live: CursorEvents | undefined
  const activeQueue = () => (live?.idleTurn ? undefined : live)
  const connection = connectCursor(child, activeQueue, createCursorElicitationHandler(options, activeQueue))
  const { agent } = connection
  const pending: string[][] = []
  let idle = false
  let childExited = false
  let activePrompt: Promise<acp.PromptResponse>
  let closing: Promise<void> | undefined
  const currentLog = () => options.localTurns?.log ?? log
  const currentTraceContext = () => options.localTurns?.traceContext ?? options.traceContext
  type End = Omit<ExitEvent, "type"> | null
  const finish = (event: End, cancelId?: string) => {
    if (event && closing === undefined && !childExited && !connection.signal.aborted) {
      queue.resetTurn()
      if (options.localTurns?.idle(queue, event)) {
        idle = true
        pending.length = 0
        return Promise.resolve()
      }
    }
    return closing ??= close(event, cancelId)
  }
  async function close(event: End, cancelId?: string) {
    const queue = live
    live = undefined
    queue?.dispose()
    if (pending.length) currentLog().warn({ dropped: pending.length }, "session ended with unsent messages")
    if (cancelId) {
      try {
        // ACP acknowledges cancellation by settling the current prompt. Bound both the write and the reply.
        const sent = agent.notify<acp.CancelNotification>("session/cancel", { sessionId: cancelId })
        await untilReady(child, Promise.all([sent, activePrompt]), "cursor session/cancel", 3000)
      } catch (error) {
        currentLog().warn({ err: error }, "Cursor cancellation did not complete before shutdown")
      }
    }
    connection.close()
    await child.kill()
    queue?.endPart()
    if (event) queue?.exit(event)
  }

  const { sessionId, mode, message } = await openChat(child, agent, ctx, mcpServers, options)
    .catch(async error => {
      await finish(null)
      throw new Error(
        `Could not start the Cursor agent: ${errorMessage(error)}. ${child.stderrTail()}`.trim(),
        { cause: error }
      )
    })
  log.info({ session_id: sessionId, mode }, "cursor session started")
  const queue = new CursorEvents(sessionId, options)
  live = queue
  // Closing the SDK rejects its outstanding prompt even if a descendant holds stdout open.
  void child.exited.then(({ code, signal }) => {
    childExited = true
    queue.abortTurn()
    connection.close(new Error(`cursor agent exited (${signal ?? code})`))
    if (queue.idleTurn) void (closing ??= close({ outcome: 'failed' }))
  })

  async function run() {
    while (pending.length) {
      queue.startTurn()
      activePrompt = runCursorTurn(agent, queue, sessionId, pending.shift()!, currentTraceContext())
      const response = await activePrompt
      queue.abortTurn()
      if (closing !== undefined) return
      const handoff = (options.localTurns?.context ?? ctx).readHandoff(currentLog())
      if (handoff) return finish(handoff)
      if (response.stopReason === "cancelled") return finish({ outcome: "cancelled" })
      if (response.stopReason === "refusal") return finish({ outcome: "failed", error: "Cursor refused the task" })
    }
    return finish({ outcome: "succeeded" })
  }

  const prompt = () => void run().catch(error => {
    queue.abortTurn()
    if (closing !== undefined) return
    return finish((options.localTurns?.context ?? ctx).readHandoff(currentLog()) ?? {
      outcome: "failed",
      error: `Cursor: ${errorMessage(error)}. ${child.stderrTail()}`.trim(),
    })
  })
  pending.push(message)
  prompt()
  return {
    sessionId,
    events: () => queue.drain(),
    async send(text, { inputContext }: SendOptions = {}) {
      if (closing !== undefined || childExited) throw new Error("The Cursor session already ended")
      pending.push(userTexts(text, inputContext))
      if (idle) { idle = false; prompt() }
    },
    cancel: () => finish({ outcome: "cancelled" }, sessionId),
    detach: () => finish(null),
  }
}
