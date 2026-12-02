// Google Antigravity (`agy`) local CLI adapter.
//
// Terms of Service compliance (antigravity.google/terms/):
// - ONLY spawns the user's unmodified local official `agy` CLI binary:
//   - Print mode: `agy -p <prompt> --output-format stream-json`
//   - Bidirectional mode: `agy --input-format stream-json --output-format stream-json`
// - NEVER reads, copies, extracts, stores, or proxies Google/AGY OAuth tokens,
//   cookies, or credentials.
// - Relies strictly on the official `agy` binary's own local login session.
import { randomUUID } from "node:crypto"

import {
  claimRunDir,
  EventQueue,
  errorMessage,
  spawnCli,
} from "../agents/child"
import { RESUME_MESSAGE, runPaths } from "../agents/run-context"
import type { AgentSandbox } from "../agents/sandbox"
import { toolOutputTail, type RunChunk } from "../chunks"
import { isDeniedEnvName } from "../env"
import type { AgentSession, SessionOptions, StartOptions } from "./types"

export type AntigravityTransportMode = "print" | "bidirectional"

export interface AntigravityArgvOptions {
  /** Official `agy` CLI binary path or name; defaults to `"agy"`. */
  binary?: string
  /** Transport mode: one-shot `-p` or bidirectional `--input-format stream-json`. */
  mode?: AntigravityTransportMode
  /** Prompt text (required for `"print"` mode). */
  prompt?: string
  /** Optional model flag passed through to `agy`. */
  model?: string
  /** Optional session id to resume via `--resume`. */
  resumeSessionId?: string
}

/**
 * Builds the launch argv for the unmodified official `agy` CLI.
 * Never invokes a shell or injects credentials/tokens into arguments.
 */
export function antigravityArgv(options: AntigravityArgvOptions = {}): string[] {
  const binary = options.binary ?? "agy"
  const mode: AntigravityTransportMode = options.mode ?? "bidirectional"
  const argv: string[] = [binary]

  if (mode === "print") {
    argv.push("-p", options.prompt ?? "", "--output-format", "stream-json")
  } else {
    argv.push("--input-format", "stream-json", "--output-format", "stream-json")
  }

  if (options.model) {
    argv.push("--model", options.model)
  }
  if (options.resumeSessionId) {
    argv.push("--resume", options.resumeSessionId)
  }
  return argv
}

/**
 * Extra env-name deny patterns enforced specifically for `agy` so no Google,
 * Antigravity, Gemini, OAuth, cookie, or credential variable ever leaks
 * through Mikka into the child process.
 */
const ANTIGRAVITY_ENV_DENY: readonly RegExp[] = [
  /^AGY_/i,
  /^ANTIGRAVITY_/i,
  /^GEMINI_/i,
  /^GOOGLE_/i,
  /^GCLOUD_/i,
  /^CLOUDSDK_/i,
  /OAUTH/i,
  /COOKIE/i,
  /CREDENTIAL/i,
  /AUTH/i,
  /BEARER/i,
  /TOKEN/i,
  /API_KEY/i,
  /SECRET/i,
  /PASSWORD/i,
]

export function isAntigravityDeniedEnvName(name: string): boolean {
  return isDeniedEnvName(name) || ANTIGRAVITY_ENV_DENY.some((re) => re.test(name))
}

/**
 * Returns a clean child environment for `agy` with zero token/credential
 * leakage. Keeps only non-sensitive baseline variables (e.g. PATH, HOME,
 * proxy/CA settings) so the official `agy` binary uses its own local session.
 */
export function sanitizeAntigravityEnv(
  env: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  const clean: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (isAntigravityDeniedEnvName(key)) continue
    clean[key] = value
  }
  return clean
}

/** Formats a user message as a bidirectional `stream-json` NDJSON line. */
export function formatAntigravityUserMessage(text: string): string {
  return `${JSON.stringify({
    type: "user",
    message: { role: "user", content: text },
  })}\n`
}

type JsonRecord = Record<string, unknown>

function asRecord(value: unknown): JsonRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : null
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function asNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined
}

function stringifyToolOutput(value: unknown): string {
  if (typeof value === "string") return value
  if (Array.isArray(value)) {
    const texts = value
      .map((item) => {
        const rec = asRecord(item)
        if (!rec) return typeof item === "string" ? item : JSON.stringify(item)
        return asString(rec.text) ?? JSON.stringify(rec)
      })
      .filter(Boolean)
    return texts.join("\n")
  }
  if (value === undefined || value === null) return ""
  return JSON.stringify(value)
}

export interface AntigravityParserState {
  sessionId: string | null
  runtimeModel: string | null
  resultError: string | null
  resultReceived: boolean
}

/**
 * Streaming NDJSON (`stream-json`) parser that translates official `agy` CLI
 * output lines into Mikka `RunChunk`s.
 */
export class AntigravityStreamParser {
  private buffer = ""
  private open: { kind: "text" | "reasoning"; id: string } | null = null
  private partCount = 0
  private toolCount = 0
  private streamedTextInTurn = false
  private streamedReasoningInTurn = false

  sessionId: string | null = null
  runtimeModel: string | null = null
  resultError: string | null = null
  resultReceived = false

  constructor(private readonly prefix = "antigravity") {}

  /** Feeds an arbitrary stdout string chunk and returns any produced `RunChunk`s. */
  feed(chunk: string): RunChunk[] {
    this.buffer += chunk
    const chunks: RunChunk[] = []
    let newlineIndex = this.buffer.indexOf("\n")
    while (newlineIndex !== -1) {
      const line = this.buffer.slice(0, newlineIndex).replace(/\r$/, "")
      this.buffer = this.buffer.slice(newlineIndex + 1)
      chunks.push(...this.parseLine(line))
      newlineIndex = this.buffer.indexOf("\n")
    }
    return chunks
  }

  /** Flushes any trailing partial line left in the buffer when stdout closes. */
  flush(): RunChunk[] {
    const remaining = this.buffer.trim()
    this.buffer = ""
    const chunks = remaining ? this.parseLine(remaining) : []
    return [...chunks, ...this.close()]
  }

  /** Closes any open text or reasoning part. */
  close(): RunChunk[] {
    if (!this.open) return []
    const { kind, id } = this.open
    this.open = null
    return [{ type: kind === "text" ? "text-end" : "reasoning-end", id }]
  }

  private emitPart(kind: "text" | "reasoning", delta: string): RunChunk[] {
    if (!delta) return []
    const chunks: RunChunk[] = []
    if (this.open?.kind !== kind) {
      chunks.push(...this.close())
      const id = `${this.prefix}-${++this.partCount}`
      this.open = { kind, id }
      chunks.push({
        type: kind === "text" ? "text-start" : "reasoning-start",
        id,
      })
    }
    const id = this.open.id
    chunks.push(
      kind === "text"
        ? { type: "text-delta", id, delta }
        : { type: "reasoning-delta", id, delta }
    )
    return chunks
  }

  private emitToolUse(block: JsonRecord): RunChunk[] {
    const toolCallId =
      asString(block.id) ??
      asString(block.tool_use_id) ??
      asString(block.toolCallId) ??
      `${this.prefix}-tool-${++this.toolCount}`
    const toolName =
      asString(block.name) ?? asString(block.toolName) ?? "tool"
    const input = block.input ?? block.arguments ?? {}
    return [
      ...this.close(),
      {
        type: "tool-input-available",
        toolCallId,
        toolName,
        input,
      },
    ]
  }

  private emitToolResult(block: JsonRecord): RunChunk[] {
    const toolCallId =
      asString(block.tool_use_id) ??
      asString(block.toolCallId) ??
      asString(block.id) ??
      `${this.prefix}-tool-${++this.toolCount}`
    const isError =
      block.is_error === true ||
      block.status === "error" ||
      block.status === "failed"
    const rawText = stringifyToolOutput(
      block.content ?? block.output ?? block.result ?? block.error
    )
    const { text, truncated } = toolOutputTail(rawText)
    if (isError) {
      return [
        ...this.close(),
        {
          type: "tool-output-error",
          toolCallId,
          errorText: text || "Tool execution failed",
          ...(truncated ? { outputTruncated: true as const } : {}),
        },
      ]
    }
    return [
      ...this.close(),
      {
        type: "tool-output-available",
        toolCallId,
        output: text,
        ...(truncated ? { outputTruncated: true as const } : {}),
      },
    ]
  }

  private observeMetadata(event: JsonRecord) {
    const sid = asString(event.session_id) ?? asString(event.sessionId)
    if (sid) this.sessionId = sid
    const model = asString(event.model)
    if (model) this.runtimeModel = model
  }

  /** Parses one NDJSON line into zero or more Mikka `RunChunk`s. */
  parseLine(line: string): RunChunk[] {
    const trimmed = line.trim()
    if (!trimmed) return []
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return []
    }
    const event = asRecord(parsed)
    if (!event) return []

    this.observeMetadata(event)
    const type = asString(event.type)

    switch (type) {
      case "system":
      case "init": {
        return []
      }

      case "stream_event": {
        const inner = asRecord(event.event)
        if (!inner) return []
        const innerType = asString(inner.type)
        if (innerType === "message_start") {
          const msg = asRecord(inner.message)
          if (msg) this.observeMetadata(msg)
          return []
        }
        if (innerType === "content_block_delta") {
          const delta = asRecord(inner.delta)
          if (!delta) return []
          const deltaType = asString(delta.type)
          if (deltaType === "text_delta") {
            const text = asString(delta.text)
            if (!text) return []
            this.streamedTextInTurn = true
            return this.emitPart("text", text)
          }
          if (deltaType === "thinking_delta" || deltaType === "reasoning_delta") {
            const thinking = asString(delta.thinking) ?? asString(delta.text)
            if (!thinking) return []
            this.streamedReasoningInTurn = true
            return this.emitPart("reasoning", thinking)
          }
        }
        if (innerType === "message_stop") {
          return this.close()
        }
        return []
      }

      case "text_delta":
      case "assistant_delta":
      case "content_delta":
      case "message_delta": {
        const delta = asString(event.delta) ?? asString(event.text)
        if (!delta) return []
        this.streamedTextInTurn = true
        return this.emitPart("text", delta)
      }

      case "thinking_delta":
      case "reasoning_delta": {
        const delta =
          asString(event.thinking) ?? asString(event.delta) ?? asString(event.text)
        if (!delta) return []
        this.streamedReasoningInTurn = true
        return this.emitPart("reasoning", delta)
      }

      case "assistant": {
        const message = asRecord(event.message)
        if (message) this.observeMetadata(message)
        const content = message?.content ?? event.content
        const chunks: RunChunk[] = []
        if (typeof content === "string") {
          if (!this.streamedTextInTurn && content) {
            chunks.push(...this.emitPart("text", content))
          }
        } else if (Array.isArray(content)) {
          for (const rawBlock of content) {
            const block = asRecord(rawBlock)
            if (!block) continue
            const blockType = asString(block.type)
            if (blockType === "text") {
              const text = asString(block.text)
              if (text && !this.streamedTextInTurn) {
                chunks.push(...this.emitPart("text", text))
              }
            } else if (blockType === "thinking" || blockType === "reasoning") {
              const thinking = asString(block.thinking) ?? asString(block.text)
              if (thinking && !this.streamedReasoningInTurn) {
                chunks.push(...this.emitPart("reasoning", thinking))
              }
            } else if (blockType === "tool_use") {
              chunks.push(...this.emitToolUse(block))
            }
          }
        }
        this.streamedTextInTurn = false
        this.streamedReasoningInTurn = false
        return chunks
      }

      case "tool_use":
      case "tool_call": {
        return this.emitToolUse(event)
      }

      case "tool_result": {
        return this.emitToolResult(event)
      }

      case "user": {
        const message = asRecord(event.message)
        const content = message?.content ?? event.content
        if (!Array.isArray(content)) return []
        const chunks: RunChunk[] = []
        for (const rawBlock of content) {
          const block = asRecord(rawBlock)
          if (block && asString(block.type) === "tool_result") {
            chunks.push(...this.emitToolResult(block))
          }
        }
        return chunks
      }

      case "result": {
        this.resultReceived = true
        this.streamedTextInTurn = false
        this.streamedReasoningInTurn = false
        const chunks = this.close()
        const isError =
          event.is_error === true || asString(event.subtype) === "error"
        if (isError) {
          this.resultError =
            asString(event.error) ??
            asString(event.result) ??
            "Antigravity reported an error"
        } else if (
          typeof event.result === "string" &&
          event.result &&
          this.partCount === 0
        ) {
          chunks.push(...this.emitPart("text", event.result), ...this.close())
        }
        const usage = asRecord(event.usage)
        if (usage) {
          const inputTokens =
            asNonNegativeNumber(usage.input_tokens) ??
            asNonNegativeNumber(usage.inputTokens)
          const outputTokens =
            asNonNegativeNumber(usage.output_tokens) ??
            asNonNegativeNumber(usage.outputTokens)
          if (inputTokens !== undefined || outputTokens !== undefined) {
            const cacheReadTokens =
              asNonNegativeNumber(usage.cache_read_input_tokens) ??
              asNonNegativeNumber(usage.cacheReadTokens) ??
              null
            const cacheWriteTokens =
              asNonNegativeNumber(usage.cache_creation_input_tokens) ??
              asNonNegativeNumber(usage.cacheWriteTokens) ??
              null
            const costUsd =
              asNonNegativeNumber(event.total_cost_usd) ??
              asNonNegativeNumber(usage.cost_usd) ??
              asNonNegativeNumber(usage.costUsd) ??
              null
            chunks.push({
              type: "data-usage",
              data: {
                inputTokens: inputTokens ?? 0,
                outputTokens: outputTokens ?? 0,
                costUsd,
                source: "antigravity stream-json",
                ...(this.runtimeModel ? { model: this.runtimeModel } : {}),
                ...(cacheReadTokens !== null ? { cacheReadTokens } : {}),
                ...(cacheWriteTokens !== null ? { cacheWriteTokens } : {}),
              },
            })
          }
        }
        return chunks
      }

      case "error": {
        const errRec = asRecord(event.error)
        this.resultError =
          asString(event.message) ??
          asString(errRec?.message) ??
          asString(event.error) ??
          "Antigravity CLI error"
        return this.close()
      }

      default:
        return []
    }
  }
}

export interface AntigravityAdapterOptions {
  sandbox: AgentSandbox
  /** The daemon's adapter state dir (per-run dirs live under it). */
  stateDir: string
  /** Unmodified official `agy` binary on PATH by default. */
  binary?: string
  /** Transport mode: defaults to `"bidirectional"` (or `"print"` for one-shot). */
  mode?: AntigravityTransportMode
}

/**
 * Local daemon adapter for Google Antigravity (`agy`).
 * Strictly spawns the user's unmodified local official `agy` CLI over
 * `stream-json` NDJSON and never reads, extracts, or proxies OAuth tokens.
 */
export class AntigravityAdapter {
  readonly localAgentId = "antigravity" as const
  readonly transport = "stream-json" as const
  readonly capabilities = { supportsInterject: true, supportsResume: true }
  /** Never requests Google/AGY/OAuth variables from the host environment. */
  readonly envAllow: readonly string[] = []

  constructor(private readonly options: AntigravityAdapterOptions) {}

  start(options: StartOptions): Promise<AgentSession> {
    const continued = options.continueSession
    return continued
      ? this.open(continued.sessionId, continued.message, options)
      : this.open(null, options.prompt, options)
  }

  resume(sessionId: string, options: SessionOptions): Promise<AgentSession> {
    return this.open(sessionId, RESUME_MESSAGE, options)
  }

  private async open(
    resumeId: string | null,
    firstMessage: string,
    options: SessionOptions
  ): Promise<AgentSession> {
    const log = options.log.child({ harness: "antigravity" })
    const paths = runPaths(this.options.stateDir, options.runId)
    const runDir = await claimRunDir(paths)
    const mode: AntigravityTransportMode = this.options.mode ?? "bidirectional"
    const argv = antigravityArgv({
      binary: this.options.binary ?? "agy",
      mode,
      prompt: mode === "print" ? firstMessage : undefined,
      model: options.model,
      resumeSessionId: resumeId ?? undefined,
    })

    // Zero token/credential leakage: never forward options.credential or any
    // Google/AGY/OAuth/token environment variable.
    const cleanEnv = sanitizeAntigravityEnv(options.env)
    const readOnly = options.policy?.readOnly === true
    const child = await spawnCli(this.options.sandbox, argv, {
      cwd: options.cwd,
      env: cleanEnv,
      policy: {
        allowWrite: readOnly ? [runDir] : [options.cwd, runDir],
        ...(readOnly ? { denyWrite: [options.cwd] } : {}),
        allowDomains: ["*"],
      },
      pidFile: paths.pidFile,
      marker: runDir,
    })

    const queue = new EventQueue()
    const parser = new AntigravityStreamParser("antigravity")
    const fallbackSessionId = resumeId ?? randomUUID()
    let ending = false
    let ended: Promise<void> | undefined

    const finish = (event: Parameters<EventQueue["exit"]>[0] | null) =>
      (ended ??= close(event))
    const close = async (event: Parameters<EventQueue["exit"]>[0] | null) => {
      ending = true
      await child.kill()
      for (const chunk of parser.flush()) queue.chunk(chunk)
      if (event) queue.exit(event)
    }

    child.process.stdout.setEncoding("utf8")
    child.process.stdout.on("data", (data: string) => {
      if (ending) return
      const chunks = parser.feed(data)
      if (parser.sessionId && parser.runtimeModel) {
        options.onRuntimeModel?.(parser.sessionId, parser.runtimeModel)
      }
      for (const chunk of chunks) {
        queue.chunk(chunk)
      }
    })

    void child.exited.then(({ code, signal }) => {
      if (ending) return
      ending = true
      for (const chunk of parser.flush()) queue.chunk(chunk)
      if (parser.resultError) {
        queue.exit({
          outcome: "failed",
          error: `Antigravity: ${parser.resultError}`,
        })
        return
      }
      if (code === 0 && !signal) {
        queue.exit({ outcome: "succeeded" })
        return
      }
      queue.exit({
        outcome: "failed",
        error: `antigravity exited (${signal ?? code}): ${child.stderrTail() || "no output"}`,
      })
    })

    if (mode === "bidirectional") {
      try {
        child.process.stdin.write(formatAntigravityUserMessage(firstMessage))
      } catch (error) {
        await finish(null)
        throw new Error(
          `Could not write initial message to Antigravity CLI: ${errorMessage(error)}`,
          { cause: error }
        )
      }
    } else {
      child.process.stdin.end()
    }

    log.info(
      { session_id: parser.sessionId ?? fallbackSessionId, mode },
      "antigravity session started"
    )

    return {
      get sessionId() {
        return parser.sessionId ?? fallbackSessionId
      },
      get runtimeModel() {
        return parser.runtimeModel
      },
      events: () => queue.drain(),
      async send(message) {
        if (ending) throw new Error("The Antigravity session already ended")
        if (mode !== "bidirectional") {
          throw new Error(
            "Antigravity print-mode sessions do not accept follow-up stdin messages"
          )
        }
        child.process.stdin.write(formatAntigravityUserMessage(message))
      },
      async cancel() {
        await finish({ outcome: "cancelled" })
      },
      async detach() {
        await finish(null)
      },
    }
  }
}
