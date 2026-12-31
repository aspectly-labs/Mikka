// Throttled live shell/tool output streamer shared by native adapters.
// Emits preliminary `tool-output-available` snapshots (500ms / 2KB flush,
// 4KB tail-capped, secret-masked via ../secret-mask without splitting partial
// or capability tokens across buffer trims) and cancels pending timers cleanly
// when a tool completes, a turn ends, or a session closes.
import { createHash } from "node:crypto"
import { taskMcpSecretValues } from "@mikka/protocol"

import type { RunChunk } from "../chunks"
import { createRunMasker, type RunMasker } from "../secret-mask"
import type { SessionOptions } from "./types"

const TOOL_OUTPUT_FLUSH_MS = 500
const TOOL_OUTPUT_FLUSH_BYTES = 2048
const TOOL_OUTPUT_STREAM_TAIL_CHARS = 4096

interface ToolOutputStreamOptions {
  emit: (chunk: RunChunk) => void
  /** Live turn masker supplied by RunSupervisor (covers all workspace secrets and rotated tokens in one pass). */
  getMasker?: () => RunMasker | null | undefined
  /** Adapter-visible credentials masked when an adapter runs outside RunSupervisor. */
  secrets?: ReadonlyArray<{ name: string; value: string }>
  flushMs?: number
  flushBytes?: number
  maxTailChars?: number
}

interface StreamEntry {
  /** Already-masked output head, trimmed only after secrets have been committed. */
  committed: string
  /** Raw uncommitted holdback suffix (never trimmed so split/capability tokens complete intact). */
  tail: string
  trimmed: boolean
  pendingBytes: number
  lastEmitted: string
  rawLength: number
  rawHash: string
  timer?: NodeJS.Timeout
}

/** Collect credentials visible on SessionOptions for adapter-local masking. */
export function adapterToolOutputSecrets(
  options: Pick<SessionOptions, "modelCredential" | "apps" | "github" | "mcp">,
): Array<{ name: string; value: string }> {
  return [
    ...(options.modelCredential?.key ? [{ name: "MODEL_API_KEY", value: options.modelCredential.key }] : []),
    ...(options.apps?.token ? [{ name: "APPS_TOKEN", value: options.apps.token }] : []),
    ...taskMcpSecretValues(options.apps?.servers).map((value) => ({ name: "MCP_CREDENTIAL", value })),
    ...(options.github?.token ? [{ name: "GITHUB_TOKEN", value: options.github.token }] : []),
    ...(options.github?.runToken ? [{ name: "RUN_TOKEN", value: options.github.runToken }] : []),
    ...(options.mcp?.token ? [{ name: "MCP_TOKEN", value: options.mcp.token }] : []),
  ]
}

export class ToolOutputStream {
  private readonly entries = new Map<string, StreamEntry>()
  private readonly ownMasker: RunMasker | null
  private readonly flushMs: number
  private readonly flushBytes: number
  private readonly maxTailChars: number
  private readonly maxBufferChars: number
  private disposed = false

  constructor(private readonly options: ToolOutputStreamOptions) {
    this.ownMasker = options.secrets?.length ? createRunMasker(options.secrets) : null
    this.flushMs = options.flushMs ?? TOOL_OUTPUT_FLUSH_MS
    this.flushBytes = options.flushBytes ?? TOOL_OUTPUT_FLUSH_BYTES
    this.maxTailChars = options.maxTailChars ?? TOOL_OUTPUT_STREAM_TAIL_CHARS
    this.maxBufferChars = this.maxTailChars * 2
  }

  /** Mask a complete string before any final tail truncation. */
  maskText(value: string): string {
    const masker = this.activeMasker()
    return masker ? masker.text(value) : value
  }

  /** Mask a complete structured output value before emitting it. */
  maskDeep<T>(value: T): T {
    const masker = this.activeMasker()
    return masker ? masker.deep(value) : value
  }

  /** Append an incremental stdout/stderr delta (e.g. Codex `item/commandExecution/outputDelta`). */
  append(toolCallId: string, delta: string) {
    if (this.disposed || !toolCallId || !delta) return
    const entry = this.entry(toolCallId)
    const masker = this.activeMasker()
    const combined = entry.tail + delta
    const [head, nextTail] = masker ? masker.split(combined) : [combined, ""]
    entry.tail = nextTail
    this.appendCommitted(entry, head)
    entry.pendingBytes += Buffer.byteLength(delta, "utf8")
    this.schedule(toolCallId, entry)
  }

  /** Replace with an in-progress snapshot (e.g. ACP `tool_call_update` with `status: "in_progress"`). */
  replace(toolCallId: string, snapshot: string) {
    if (this.disposed || !toolCallId || !snapshot) return
    const entry = this.entry(toolCallId)
    const rawHash = createHash("sha1").update(snapshot).digest("hex")
    if (snapshot.length === entry.rawLength && rawHash === entry.rawHash) return
    const addedBytes = snapshot.length > entry.rawLength
      ? Buffer.byteLength(snapshot.slice(entry.rawLength), "utf8")
      : Buffer.byteLength(snapshot, "utf8")
    entry.rawLength = snapshot.length
    entry.rawHash = rawHash
    const masker = this.activeMasker()
    const [head, nextTail] = masker ? masker.split(snapshot) : [snapshot, ""]
    entry.tail = nextTail
    entry.trimmed = head.length > this.maxBufferChars
    entry.committed = entry.trimmed ? head.slice(-this.maxBufferChars) : head
    entry.pendingBytes += addedBytes
    this.schedule(toolCallId, entry)
  }

  /** Flush one tool call immediately when buffered output changed. */
  flush(toolCallId: string) {
    const entry = this.entries.get(toolCallId)
    if (!entry) return
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    entry.pendingBytes = 0
    if (this.disposed) return
    const masker = this.activeMasker()
    // Re-mask committed head in case a renewed credential was added mid-turn.
    const safe = masker ? masker.text(entry.committed) : entry.committed
    const cut = safe.length > this.maxTailChars
    const tail = cut ? safe.slice(-this.maxTailChars) : safe
    if (!tail || tail === entry.lastEmitted) return
    entry.lastEmitted = tail
    this.options.emit({
      type: "tool-output-available",
      toolCallId,
      preliminary: true,
      output: tail,
      ...(entry.trimmed || cut ? { outputTruncated: true as const } : {}),
    })
  }

  /** Drop buffered state and cancel any pending flush timer when a tool finishes. */
  finish(toolCallId: string) {
    const entry = this.entries.get(toolCallId)
    if (!entry) return
    if (entry.timer) clearTimeout(entry.timer)
    this.entries.delete(toolCallId)
  }

  /** Cancel all pending timers between turns on a persistent session. */
  reset() {
    for (const entry of this.entries.values()) {
      if (entry.timer) clearTimeout(entry.timer)
    }
    this.entries.clear()
  }

  /** Stop streaming permanently and forget adapter-local secret values. */
  dispose() {
    this.disposed = true
    this.reset()
    this.ownMasker?.dispose()
  }

  private activeMasker(): RunMasker | null {
    return this.options.getMasker?.() ?? this.ownMasker
  }

  private entry(toolCallId: string): StreamEntry {
    let entry = this.entries.get(toolCallId)
    if (!entry) {
      entry = { committed: "", tail: "", trimmed: false, pendingBytes: 0, lastEmitted: "", rawLength: 0, rawHash: "" }
      this.entries.set(toolCallId, entry)
    }
    return entry
  }

  private appendCommitted(entry: StreamEntry, head: string) {
    if (!head) return
    const next = entry.committed + head
    if (next.length > this.maxBufferChars) {
      entry.trimmed = true
      entry.committed = next.slice(-this.maxBufferChars)
      return
    }
    entry.committed = next
  }

  private schedule(toolCallId: string, entry: StreamEntry) {
    if (entry.pendingBytes >= this.flushBytes) {
      this.flush(toolCallId)
      return
    }
    if (!entry.timer) {
      entry.timer = setTimeout(() => this.flush(toolCallId), this.flushMs)
      entry.timer.unref?.()
    }
  }
}
