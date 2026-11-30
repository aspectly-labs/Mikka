// Disk-backed, ordered outbox per run (R13). Every chunk and run update is
// appended to `outbox/<runId>.jsonl` before it is sent; `<runId>.ack.json`
// records how many lines the server accepted and the run stream's last
// acknowledged offset. A network cut only delays delivery: the run keeps
// going, and on reconnect (or daemon restart) the outbox replays from the
// last acknowledged position, in order.
//
// A crash mid-append can leave a torn last line. Reading stops at the first
// line that does not parse; a torn tail is truncated before the next append,
// and an outbox that did not parse cleanly is never compacted.
//
// An item the server refuses (4xx) is never retried: a refused completion is
// handed to `onUndeliverable` so the daemon can show it. Refused chunks are
// isolated down to the single bad record where possible, recorded in a local
// quarantine file with their sequence gap, and delivery moves on. Once the
// completion is delivered (or refused) the run's outbox is removed.
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  truncateSync,
} from "node:fs"
import { join } from "node:path"

import type { RunCompletion } from "@mikka/protocol"
import { RUN_EVENT_BATCH_MAX_CHUNKS } from "@mikka/protocol/device"

import type { RunChunk } from "./chunks"
import { DaemonError, DaemonUpgradeRequiredError, isNonRetryable, ServerUnreachableError } from "./errors"
import { readJson, writeJsonAtomic } from "./fs-util"
import { assertSafeId, isSafeId } from "./ids"

/** The longest wait between delivery retries while the server cannot be reached. */
const RETRY_MAX_MS = 30_000
import type { Logger } from "./log"
import type { RunPatch, ServerLink } from "./server-link"
import type { RunTraceContext } from "@mikka/protocol/trace-context"
import { daemonTracer } from "./tracing"

export type OutboxItem =
  | { kind: "chunk"; seq: number; chunk: RunChunk }
  | { kind: "run"; patch: RunPatch }
  | { kind: "complete"; completion: RunCompletion }

interface Ack {
  /** Lines of the outbox file accepted (or refused for good) by the server. */
  lines: number
  /** Tail offset of the run's durable stream after the last append. */
  offset: string | null
}

interface Parsed {
  items: OutboxItem[]
  /** Bytes of the file covered by `items` (complete, parsed lines). */
  validBytes: number
  /** Some bytes after `validBytes` did not parse. */
  torn: boolean
  /** The unparsable bytes are the file's last line (a torn append). */
  tornTail: boolean
}

export class Outbox {
  private chains = new Map<string, Promise<void>>()
  private retryTimer: NodeJS.Timeout | null = null
  /** Failed deliveries in a row: each retry waits twice as long, up to RETRY_MAX_MS. */
  private failures = 0
  private closed = false
  /** Runs whose file was checked for a torn tail since this process started. */
  private repaired = new Set<string>()

  constructor(
    private readonly dir: string,
    private readonly link: ServerLink,
    private readonly log: Logger,
    private readonly retryMs = 1_000,
    /** A completion the server refused for good (4xx). */
    private readonly onUndeliverable: (
      runId: string,
      item: OutboxItem,
      error: unknown
    ) => void = () => undefined,
    private readonly retainResources = false,
    /** Existing journal metadata restores the run after a retry or process restart. */
    private readonly traceContext: (runId: string) => RunTraceContext | undefined = () => undefined,
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }

  private file(runId: string) {
    return join(this.dir, `${assertSafeId("run id", runId)}.jsonl`)
  }
  private ackFile(runId: string) {
    return join(this.dir, `${assertSafeId("run id", runId)}.ack.json`)
  }

  private parse(runId: string): Parsed {
    let data: Buffer
    try {
      data = readFileSync(this.file(runId))
    } catch {
      return { items: [], validBytes: 0, torn: false, tornTail: false }
    }
    const items: OutboxItem[] = []
    let start = 0
    while (start < data.length) {
      const end = data.indexOf(0x0a, start)
      // No newline: the last append was cut short.
      if (end === -1) {
        return { items, validBytes: start, torn: true, tornTail: true }
      }
      const line = data.subarray(start, end).toString("utf8")
      if (line.trim()) {
        try {
          items.push(JSON.parse(line) as OutboxItem)
        } catch {
          const rest = data.subarray(end + 1).toString("utf8")
          return {
            items,
            validBytes: start,
            torn: true,
            tornTail: rest.trim() === "",
          }
        }
      }
      start = end + 1
    }
    return { items, validBytes: start, torn: false, tornTail: false }
  }

  private items(runId: string): OutboxItem[] {
    return this.parse(runId).items
  }

  /**
   * Cuts a torn last line (crash mid-append) so the next append starts on a
   * line of its own. Corruption before the tail is left for a human: it is
   * logged and the outbox is never compacted.
   */
  private repair(runId: string) {
    if (this.repaired.has(runId)) return
    const parsed = this.parse(runId)
    if (parsed.torn && parsed.tornTail) {
      this.log.warn(
        { run_id: runId, valid_bytes: parsed.validBytes },
        "outbox had a torn last line; truncating it"
      )
      truncateSync(this.file(runId), parsed.validBytes)
    } else if (parsed.torn) {
      this.log.error(
        { run_id: runId, valid_bytes: parsed.validBytes },
        "outbox has an unreadable line; delivery stops before it"
      )
    }
    this.repaired.add(runId)
  }

  /** Highest chunk seq in the run's outbox (0 when none). */
  lastChunkSeq(runId: string): number {
    return this.items(runId).reduce(
      (max, item) => (item.kind === "chunk" ? Math.max(max, item.seq) : max),
      0
    )
  }

  ack(runId: string): Ack {
    return (
      (readJson(this.ackFile(runId)) as Ack | undefined) ?? {
        lines: 0,
        offset: null,
      }
    )
  }

  /** Persist first, then try to deliver. Never throws on network errors. */
  push(runId: string, item: OutboxItem) {
    this.repair(runId)
    appendFileSync(this.file(runId), `${JSON.stringify(item)}\n`, {
      mode: 0o600,
    })
    void this.flush(runId)
  }

  /** Items not yet accepted by the server, across all runs. */
  pending(): number {
    return this.runIds().reduce(
      (sum, runId) =>
        sum + Math.max(0, this.items(runId).length - this.ack(runId).lines),
      0
    )
  }

  runIds(): string[] {
    try {
      return readdirSync(this.dir)
        .filter((name) => name.endsWith(".jsonl"))
        .map((name) => name.slice(0, -".jsonl".length))
        .filter((runId) => isSafeId(runId))
    } catch {
      return []
    }
  }

  async flushAll(): Promise<void> {
    await Promise.all(this.runIds().map((id) => this.flush(id)))
  }

  /** Serialized per run so items always leave in append order. */
  flush(runId: string): Promise<void> {
    const previous = this.chains.get(runId) ?? Promise.resolve()
    const active = daemonTracer.capture()
    const carrier = active?.runId === runId ? active : this.traceContext(runId)
    const next = previous.then(() => daemonTracer.withContext(carrier, () => this.deliver(runId)))
    this.chains.set(runId, next)
    return next
  }

  private async deliver(runId: string) {
    if (this.closed) return
    this.repair(runId)
    const parsed = this.parse(runId)
    const { items } = parsed
    const ack = this.ack(runId)
    try {
      while (ack.lines < items.length) {
        if (this.closed) return
        const item = items[ack.lines]
        let end = ack.lines + 1
        try {
          if (item.kind === "chunk") {
            end = ack.lines
            while (end < items.length && items[end].kind === "chunk") end++
            const groupEnd = end
            while (ack.lines < groupEnd) {
              const shardEnd = Math.min(ack.lines + RUN_EVENT_BATCH_MAX_CHUNKS, groupEnd)
              const batch = items.slice(ack.lines, shardEnd) as Extract<
                OutboxItem,
                { kind: "chunk" }
              >[]
              await this.deliverChunkBatch(runId, batch, (count) => {
                ack.lines += count
                writeJsonAtomic(this.ackFile(runId), ack)
              }, ack)
            }
          } else if (item.kind === "run") {
            await this.link.updateRun(runId, item.patch)
          } else {
            await this.link.completeRun(runId, item.completion)
          }
        } catch (error) {
          if (!isNonRetryable(error)) throw error
          // The server refused it; resending the same request cannot help.
          this.log.error(
            {
              run_id: runId,
              kind: item.kind,
              items: end - ack.lines,
              err: error,
            },
            "server refused outbox items; dropping them"
          )
          if (item.kind === "complete") this.onUndeliverable(runId, item, error)
        }
        ack.lines = end
        writeJsonAtomic(this.ackFile(runId), ack)
      }
    } catch (error) {
      // Kept for the updated daemon; this one may not send it (decision 2026-11-17-2215).
      if (error instanceof DaemonUpgradeRequiredError) return
      if (!(error instanceof ServerUnreachableError)) {
        this.log.error({ run_id: runId, err: error }, "outbox delivery failed")
      }
      this.scheduleRetry()
      return
    }
    this.failures = 0
    // The completion is the run's last item: once it is through, the run's
    // outbox is done, even if it was delivered after a network cut.
    if (!parsed.torn && items.at(-1)?.kind === "complete") this.remove(runId)
  }


  private quarantineFile(runId: string) {
    return join(this.dir, `${assertSafeId("run id", runId)}.quarantine`)
  }

  /** Durable local evidence for a record the server permanently refused.
   * The payload itself stays out of this long-lived file; the sequence number,
   * type, size and closed error are the explicit stream gap. */
  private quarantine(runId: string, batch: Extract<OutboxItem, { kind: "chunk" }>[], error: unknown) {
    const file = this.quarantineFile(runId)
    const seen = new Set<number>()
    try {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line.trim()) continue
        try {
          const row = JSON.parse(line) as { seq?: unknown }
          if (typeof row.seq === "number") seen.add(row.seq)
        } catch {
          // A corrupted quarantine line must not erase evidence written after it.
        }
      }
    } catch {
      // No quarantine yet.
    }
    const status = error instanceof DaemonError ? error.code : null
    const message = error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500)
    const rows = batch.filter((item) => !seen.has(item.seq)).map((item) => ({
      at: new Date().toISOString(),
      seq: item.seq,
      chunkType: typeof item.chunk.type === "string" ? item.chunk.type : null,
      bytes: Buffer.byteLength(JSON.stringify(item.chunk)),
      error: { status, message },
    }))
    if (rows.length) appendFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`, { mode: 0o600 })
  }

  private async deliverChunkBatch(
    runId: string,
    batch: Extract<OutboxItem, { kind: "chunk" }>[],
    advance: (count: number) => void,
    ack: Ack,
  ): Promise<void> {
    try {
      const { offset } = await this.link.appendRunChunks(runId, {
        fromSeq: batch[0].seq,
        chunks: batch.map((item) => item.chunk),
      })
      ack.offset = offset
      advance(batch.length)
    } catch (error) {
      if (!isNonRetryable(error)) throw error
      if (error instanceof DaemonError && error.code === 400 && batch.length > 1) {
        // A transport-valid shard can still contain one poison record. Isolate it
        // instead of dropping every legal event that happened to share the shard.
        const middle = Math.ceil(batch.length / 2)
        await this.deliverChunkBatch(runId, batch.slice(0, middle), advance, ack)
        await this.deliverChunkBatch(runId, batch.slice(middle), advance, ack)
        return
      }
      this.log.error(
        { run_id: runId, kind: "chunk", items: batch.length, seqs: batch.length ? [batch[0].seq, batch.at(-1)?.seq] : [], err: error },
        "server refused outbox chunks; quarantining them",
      )
      this.quarantine(runId, batch, error)
      advance(batch.length)
    }
  }

  private remove(runId: string) {
    if (this.retainResources) return
    rmSync(this.file(runId), { force: true })
    rmSync(this.ackFile(runId), { force: true })
  }

  /** A failed delivery retries after `retryMs`, doubling up to RETRY_MAX_MS while it keeps failing. */
  private scheduleRetry() {
    if (this.retryTimer || this.closed) return
    const delay = Math.min(RETRY_MAX_MS, this.retryMs * 2 ** this.failures)
    this.failures = Math.min(this.failures + 1, 16)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.flushAll()
    }, delay)
    this.retryTimer.unref()
  }

  /** Drop a run's outbox once everything is delivered and the run is over. */
  async compact(runId: string) {
    await this.flush(runId)
    const parsed = this.parse(runId)
    if (parsed.torn) return
    if (this.ack(runId).lines >= parsed.items.length) this.remove(runId)
  }

  async close() {
    this.closed = true
    if (this.retryTimer) clearTimeout(this.retryTimer)
    await Promise.all(this.chains.values())
  }
}
