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
  status: "clean" | "torn-tail" | "corrupt" | "unreadable"
}

export class Outbox {
  private deliveries = new Map<string, { queued: boolean; done: Promise<void> }>()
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
      return { items: [], validBytes: 0, status: "unreadable" }
    }
    const items: OutboxItem[] = []
    let start = 0
    while (start < data.length) {
      const end = data.indexOf(0x0a, start)
      // No newline: the last append was cut short.
      if (end === -1) {
        return { items, validBytes: start, status: "torn-tail" }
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
            status: rest.trim() === "" ? "torn-tail" : "corrupt",
          }
        }
      }
      start = end + 1
    }
    return { items, validBytes: start, status: "clean" }
  }

  private items(runId: string): OutboxItem[] {
    return this.parse(runId).items
  }

  /**
   * Cuts a torn last line (crash mid-append) so the next append starts on a
   * line of its own. Corruption before the tail is left for a human: it is
   * logged and the outbox is never compacted. A delivery can reuse this
   * snapshot only until the next append.
   */
  private repair(runId: string) {
    if (this.repaired.has(runId)) return
    const parsed = this.parse(runId)
    if (parsed.status === "torn-tail") {
      this.log.warn(
        { run_id: runId, valid_bytes: parsed.validBytes },
        "outbox had a torn last line; truncating it"
      )
      truncateSync(this.file(runId), parsed.validBytes)
      parsed.status = "clean"
    } else if (parsed.status === "corrupt") {
      this.log.error(
        { run_id: runId, valid_bytes: parsed.validBytes },
        "outbox has an unreadable line; delivery stops before it"
      )
    }
    this.repaired.add(runId)
    if (parsed.status !== "unreadable") return parsed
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

  /** A queued delivery reads every append made before it starts. Once it
   * takes its snapshot, later appends share the next delivery for this run. */
  flush(runId: string): Promise<void> {
    const previous = this.deliveries.get(runId)
    if (previous?.queued) return previous.done
    const active = daemonTracer.capture()
    const carrier = active?.runId === runId ? active : this.traceContext(runId)
    const next = {
      queued: true,
      done: (previous?.done ?? Promise.resolve()).then(() => {
        next.queued = false
        return daemonTracer.withContext(carrier, () => this.deliver(runId))
      }).finally(() => {
        if (this.deliveries.get(runId) === next) this.deliveries.delete(runId)
      }),
    }
    this.deliveries.set(runId, next)
    return next.done
  }

  private acknowledge(runId: string, ack: Ack, count: number) {
    ack.lines += count
    writeJsonAtomic(this.ackFile(runId), ack)
  }

  private async deliver(runId: string) {
    if (this.closed) return
    const { items, status } = this.repair(runId) ?? this.parse(runId)
    const ack = this.ack(runId)
    try {
      while (ack.lines < items.length) {
        if (this.closed) return
        const item = items[ack.lines]
        if (item.kind === "chunk") {
          const batch = [item]
          while (batch.length < RUN_EVENT_BATCH_MAX_CHUNKS) {
            const next = items[ack.lines + batch.length]
            if (next?.kind !== "chunk") break
            batch.push(next)
          }
          await this.deliverChunkBatch(runId, batch, ack)
          continue
        }
        try {
          if (item.kind === "run") await this.link.updateRun(runId, item.patch)
          else await this.link.completeRun(runId, item.completion)
        } catch (error) {
          if (!isNonRetryable(error)) throw error
          // The server refused it; resending the same request cannot help.
          this.log.error(
            {
              run_id: runId,
              kind: item.kind,
              items: 1,
              err: error,
            },
            "server refused outbox items; dropping them"
          )
          if (item.kind === "complete") this.onUndeliverable(runId, item, error)
        }
        this.acknowledge(runId, ack, 1)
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
    if (!this.retainResources && status === "clean" && items.at(-1)?.kind === "complete") {
      rmSync(this.file(runId), { force: true })
      rmSync(this.ackFile(runId), { force: true })
      this.repaired.delete(runId)
    }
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
    ack: Ack,
  ): Promise<void> {
    try {
      const { offset } = await this.link.appendRunChunks(runId, {
        fromSeq: batch[0].seq,
        chunks: batch.map((item) => item.chunk),
      })
      ack.offset = offset
    } catch (error) {
      if (!isNonRetryable(error)) throw error
      if (error instanceof DaemonError && error.code === 400 && batch.length > 1) {
        // A transport-valid shard can still contain one poison record. Isolate it
        // instead of dropping every legal event that happened to share the shard.
        const middle = Math.ceil(batch.length / 2)
        await this.deliverChunkBatch(runId, batch.slice(0, middle), ack)
        return this.deliverChunkBatch(runId, batch.slice(middle), ack)
      }
      this.log.error(
        { run_id: runId, kind: "chunk", items: batch.length, seqs: [batch[0].seq, batch.at(-1)!.seq], err: error },
        "server refused outbox chunks; quarantining them",
      )
      this.quarantine(runId, batch, error)
    }
    this.acknowledge(runId, ack, batch.length)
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

  async close() {
    this.closed = true
    if (this.retryTimer) clearTimeout(this.retryTimer)
    await Promise.all(Array.from(this.deliveries.values(), delivery => delivery.done))
  }
}
