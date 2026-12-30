import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { DaemonError, ServerUnreachableError } from "./errors"
import { createLogger } from "./log"
import { Outbox, type OutboxItem } from "./outbox"
import type { ServerLink } from "./server-link"
import { MemoryServer } from "../test/memory-server"
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base'
import { InMemoryLogRecordExporter } from '@opentelemetry/sdk-logs'
import { daemonTracer } from './tracing'
import type { RunTraceContext } from '@mikka/protocol/trace-context'

const dirs: string[] = []
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "orvo-"))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

const log = createLogger()

function chunk(seq: number): Extract<OutboxItem, { kind: "chunk" }> {
  return {
    kind: "chunk",
    seq,
    chunk: { type: "text-delta", id: "t", delta: `step ${seq}` },
  }
}

const COMPLETE: OutboxItem = {
  kind: "complete",
  completion: {
    stopReason: "cancelled",
    report: {
      summary: "",
      filesChanged: [],
      verify: { status: "not_run" },
      openQuestions: [],
      nextStep: null,
    },
  },
}

it('restores each queued run trace after restart without inheriting another run during flushAll', async () => {
  const directory = tempDir(), observed = new Map<string, Record<string, string>>()
  const carriers: Record<string, RunTraceContext> = {
    'run-a': { traceparent: '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-aaaaaaaaaaaaaaaa-01', runId: 'run-a', sessionId: 'session-a' },
    'run-b': { traceparent: '00-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-bbbbbbbbbbbbbbbb-01', runId: 'run-b', sessionId: 'session-b' },
  }
  for (const id of Object.keys(carriers)) writeFileSync(join(directory, `${id}.jsonl`), `${JSON.stringify(chunk(1))}\n`, { mode: 0o600 })
  const link = { ...new MemoryServer('d').link(), appendRunChunks: async (runId: string) => {
    observed.set(runId, daemonTracer.headers()); return { offset: '1' }
  } } as ServerLink
  const outbox = new Outbox(directory, link, log, 60_000, undefined, false, runId => carriers[runId])
  daemonTracer.configure({ endpoint: 'https://us.i.posthog.com/i/v1/traces', projectToken: 'phc_fixture12345', sampleRate: 1 },
    { exporter: new InMemorySpanExporter(), logExporter: new InMemoryLogRecordExporter(), aiSink: null, env: {} })
  try {
    await daemonTracer.span('daemon.run', { 'mikka.run_id': 'run-c' }, () => outbox.flushAll(), { root: true,
      traceContext: { traceparent: '00-cccccccccccccccccccccccccccccccc-cccccccccccccccc-01', runId: 'run-c' } })
    for (const [id, carrier] of Object.entries(carriers)) {
      expect(observed.get(id)?.traceparent).toBe(carrier.traceparent)
      expect(observed.get(id)?.['x-mikka-trace-sessionid']).toBe(carrier.sessionId)
    }
  } finally { await outbox.close(); await daemonTracer.shutdown() }
})

describe("outbox torn lines", () => {
  it("keeps the good prefix, truncates the torn tail before appending", async () => {
    const dir = tempDir()
    const server = new MemoryServer("d")
    server.online = false
    const file = join(dir, "run-1.jsonl")
    writeFileSync(file, `${JSON.stringify(chunk(1))}\n{"kind":"chu`)
    const outbox = new Outbox(dir, server.link(), log, 10_000)
    // The torn line does not hide what is before it.
    expect(outbox.pending()).toBe(1)

    outbox.push("run-1", chunk(2))
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean)
    expect(lines.map((line) => JSON.parse(line).seq)).toEqual([1, 2])

    server.online = true
    await outbox.flush("run-1")
    expect(server.chunksFor("run-1").map((c) => c.type)).toEqual([
      "text-delta",
      "text-delta",
    ])
    await outbox.close()
  })

  it("never compacts an outbox that did not parse", async () => {
    const dir = tempDir()
    const server = new MemoryServer("d")
    const file = join(dir, "run-1.jsonl")
    // Corruption before the tail: delivery stops before it, nothing is deleted.
    writeFileSync(
      file,
      `${JSON.stringify(chunk(1))}\nnot json\n${JSON.stringify(COMPLETE)}\n`
    )
    const outbox = new Outbox(dir, server.link(), log, 10_000)
    await outbox.flush("run-1")
    expect(existsSync(file)).toBe(true)
    expect(server.chunksFor("run-1")).toHaveLength(1)
    await outbox.close()
  })
})

describe("outbox delivery", () => {
  it.each([false, true])("resumes after the ACK in one pass on restart (torn tail: %s)", async torn => {
    const dir = tempDir()
    const file = join(dir, "run-1.jsonl")
    const ack = join(dir, "run-1.ack.json")
    const lines = [chunk(1), chunk(2), COMPLETE].map(item => JSON.stringify(item))
    writeFileSync(file, `${lines.join("\n")}\n${torn ? '{"kind":"chu' : ""}`)
    writeFileSync(ack, JSON.stringify({ lines: 1, offset: "1" }))
    const link = new MemoryServer("d").link()
    const append = vi.spyOn(link, "appendRunChunks")
    const complete = vi.spyOn(link, "completeRun")
    const outbox = new Outbox(dir, link, log)
    const parse = vi.spyOn(JSON, "parse")
    try {
      await outbox.flushAll()
      const parsed = parse.mock.calls.map(([line]) => line)
      expect(parsed.filter(line => lines.includes(line))).toEqual(lines)
    } finally {
      parse.mockRestore()
      await outbox.close()
    }
    expect(append).toHaveBeenCalledExactlyOnceWith("run-1", { fromSeq: 2, chunks: [chunk(2).chunk] })
    expect(complete).toHaveBeenCalledExactlyOnceWith("run-1", COMPLETE.completion)
    expect(append).toHaveBeenCalledBefore(complete)
    expect(existsSync(file)).toBe(false)
    expect(existsSync(ack)).toBe(false)
  })

  it("drops refused chunk batches, surfaces a refused completion, and finishes", async () => {
    const dir = tempDir()
    const refused: string[] = []
    const calls: string[] = []
    const link: ServerLink = {
      ...new MemoryServer("d").link(),
      appendRunChunks: async () => {
        calls.push("chunks")
        throw new DaemonError(400, "bad batch")
      },
      completeRun: async () => {
        calls.push("complete")
        throw new DaemonError(409, "conflict")
      },
    }
    const outbox = new Outbox(dir, link, log, 10, (runId, item) => {
      refused.push(`${runId}:${item.kind}`)
    })
    outbox.push("run-1", chunk(1))
    outbox.push("run-1", COMPLETE)
    await outbox.flush("run-1")
    // Wait past a retry interval: refused items are never resent.
    await new Promise((resolve) => setTimeout(resolve, 50))
    await outbox.flushAll()
    expect(calls.filter((c) => c === "complete")).toHaveLength(1)
    expect(refused).toEqual(["run-1:complete"])
    expect(outbox.pending()).toBe(0)
    expect(existsSync(join(dir, "run-1.jsonl"))).toBe(false)
    await outbox.close()
  })

  it("removes a finished run's outbox once it is delivered after a cut", async () => {
    const dir = tempDir()
    const server = new MemoryServer("d")
    server.online = false
    const outbox = new Outbox(dir, server.link(), log, 10)
    outbox.push("run-1", chunk(1))
    outbox.push("run-1", COMPLETE)
    await outbox.flush("run-1")
    expect(existsSync(join(dir, "run-1.jsonl"))).toBe(true)
    server.online = true
    await outbox.flushAll()
    expect(existsSync(join(dir, "run-1.jsonl"))).toBe(false)
    expect(server.chunksFor("run-1")).toHaveLength(1)
    await outbox.close()
  })

  it("retries a failed completion on its timer without a further append or explicit retry", async () => {
    const dir = tempDir()
    const calls: string[] = []
    const outbox = new Outbox(dir, {
      ...new MemoryServer("d").link(),
      appendRunChunks: async () => {
        calls.push("chunks")
        return { offset: "1" }
      },
      completeRun: async () => {
        calls.push("complete")
        if (calls.length === 2) throw new ServerUnreachableError()
      },
    }, log, 10)
    outbox.push("run-1", chunk(1))
    outbox.push("run-1", COMPLETE)
    await outbox.flush("run-1")
    expect(outbox.ack("run-1")).toEqual({ lines: 1, offset: "1" })
    await expect.poll(() => outbox.pending()).toBe(0)
    expect(calls).toEqual(["chunks", "complete", "complete"])
    expect(existsSync(join(dir, "run-1.jsonl"))).toBe(false)
    await outbox.close()
  })

  it.each([false, true])("keeps appends made in flight ordered through the next delivery (restart: %s)", async restart => {
    const dir = tempDir()
    const calls: string[] = []
    let release!: () => void
    let started!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const entered = new Promise<void>(resolve => { started = resolve })
    const link: ServerLink = {
      ...new MemoryServer("d").link(),
      appendRunChunks: async (_, batch) => {
        calls.push(`chunks ${batch.fromSeq}+${batch.chunks.length}`)
        if (batch.fromSeq === 1) {
          started()
          await held
        }
        return { offset: String(batch.fromSeq + batch.chunks.length - 1) }
      },
      updateRun: async () => { calls.push("patch") },
      completeRun: async () => { calls.push("complete") },
    }
    let outbox = new Outbox(dir, link, log)
    outbox.push("run-1", chunk(1))
    await entered
    outbox.push("run-1", chunk(2))
    outbox.push("run-1", chunk(3))
    outbox.push("run-1", { kind: "run", patch: { state: "cancelled" } })
    outbox.push("run-1", COMPLETE)
    expect(outbox.pending()).toBe(5)
    const pending = restart ? outbox.close() : outbox.flush("run-1")
    release()
    await pending
    if (restart) {
      expect(calls).toEqual(["chunks 1+1"])
      outbox = new Outbox(dir, link, log)
      expect(outbox.pending()).toBe(4)
      await outbox.flushAll()
    }
    expect(calls).toEqual(["chunks 1+1", "chunks 2+2", "patch", "complete"])
    expect(outbox.pending()).toBe(0)
    await outbox.close()
  })

  it("reports the highest chunk seq for resume reconciliation", () => {
    const dir = tempDir()
    const outbox = new Outbox(dir, new MemoryServer("d").link(), log)
    appendFileSync(join(dir, "run-1.jsonl"), "")
    outbox.push("run-1", chunk(4))
    expect(outbox.lastChunkSeq("run-1")).toBe(4)
    expect(outbox.lastChunkSeq("run-2")).toBe(0)
  })
})

describe("outbox batch sharding", () => {
  const chunks = (count: number) => Array.from({ length: count }, (_, index) => chunk(index + 1))

  it("the memory server applies the shared batch contract instead of accepting unbounded batches", async () => {
    const server = new MemoryServer("d")
    await expect(server.link().appendRunChunks("run-1", {
      fromSeq: 1,
      chunks: chunks(1001).map(item => item.chunk),
    })).rejects.toThrow()
  })

  it.each([
    [1001, [[1, 1000], [1001, 1]]],
    [2501, [[1, 1000], [1001, 1000], [2001, 501]]],
  ] as const)("attempts one offline delivery then sends all %i chunks in order", async (count, batches) => {
    const dir = tempDir()
    const server = new MemoryServer("d"), link = server.link()
    const calls: [number, number][] = []
    const outbox = new Outbox(dir, {
      ...link,
      appendRunChunks: async (id, batch) => {
        calls.push([batch.fromSeq, batch.chunks.length])
        return link.appendRunChunks(id, batch)
      },
    }, log, 10_000)
    server.online = false
    const items = chunks(count)
    for (const item of items) outbox.push("run-1", item)
    outbox.push("run-1", COMPLETE)
    await outbox.flush("run-1")
    expect(calls).toEqual([[1, 1000]])
    server.online = true
    await outbox.flush("run-1")
    expect(calls.slice(1)).toEqual(batches)
    expect(server.chunksFor("run-1")).toEqual(items.map(item => item.chunk))
    expect(existsSync(join(dir, "run-1.jsonl"))).toBe(false)
    await outbox.close()
  })

  it.each([503, 429, "response lost"])("restarts at the second shard after %s without duplicating output", async failure => {
    const dir = tempDir()
    const server = new MemoryServer("d"), memory = server.link()
    const calls: number[] = []
    const link: ServerLink = {
      ...memory,
      appendRunChunks: async (id, batch) => {
        calls.push(batch.fromSeq)
        if (calls.length === 2) {
          if (failure === "response lost") await memory.appendRunChunks(id, batch)
          throw new ServerUnreachableError(failure)
        }
        return memory.appendRunChunks(id, batch)
      },
    }
    const outbox = new Outbox(dir, link, log, 10_000)
    const items = chunks(1001)
    for (const item of items) outbox.push("run-1", item)
    await outbox.flush("run-1")
    expect(outbox.ack("run-1")).toEqual({ lines: 1000, offset: "1000" })
    expect(server.chunksFor("run-1")).toHaveLength(failure === "response lost" ? 1001 : 1000)
    await outbox.close()

    const restarted = new Outbox(dir, link, log)
    await restarted.flushAll()
    expect(calls).toEqual([1, 1001, 1001])
    expect(server.chunksFor("run-1")).toEqual(items.map(item => item.chunk))
    await restarted.close()
  })

  it("quarantines only an illegal single chunk and preserves the valid remainder", async () => {
    const dir = tempDir()
    const server = new MemoryServer("d")
    const memory = server.link()
    const link: ServerLink = {
      ...memory,
      appendRunChunks: async (runId, batch) => {
        if (!server.online) throw new ServerUnreachableError()
        if (batch.chunks.some((entry) => (entry as { type: string }).type === "invalid-for-test")) throw new DaemonError(400, "bad chunk")
        return memory.appendRunChunks(runId, batch)
      },
    }
    server.online = false
    const outbox = new Outbox(dir, link, log, 10_000)
    outbox.push("run-1", chunk(1))
    outbox.push("run-1", { kind: "chunk", seq: 2, chunk: { type: "invalid-for-test" } as never })
    outbox.push("run-1", chunk(3))
    outbox.push("run-1", COMPLETE)
    await outbox.flush("run-1")
    server.online = true
    await outbox.flush("run-1")
    expect(server.chunksFor("run-1").map((entry) => (entry as { delta?: string }).delta)).toEqual(["step 1", "step 3"])
    const quarantine = readFileSync(join(dir, "run-1.quarantine"), "utf8").trim().split("\n").map((line) => JSON.parse(line))
    expect(quarantine).toHaveLength(1)
    expect(quarantine[0].seq).toBe(2)
    expect(quarantine[0].error.status).toBe(400)
    expect(existsSync(join(dir, "run-1.jsonl"))).toBe(false)
    await outbox.close()
  })

  it("keeps metadata-only quarantine evidence when authorization is permanently revoked", async () => {
    const dir = tempDir()
    const memory = new MemoryServer("d").link()
    const undeliverable: string[] = []
    const link: ServerLink = {
      ...memory,
      appendRunChunks: async () => {
        throw new DaemonError(403, "device authorization revoked")
      },
      completeRun: async () => {
        throw new DaemonError(403, "device authorization revoked")
      },
    }
    const outbox = new Outbox(dir, link, log, 10_000, (_runId, item) => undeliverable.push(item.kind))
    outbox.push("run-1", { kind: "chunk", seq: 7, chunk: { type: "text-delta", id: "t", delta: "revoked-secret-payload" } as never })
    outbox.push("run-1", COMPLETE)
    await outbox.flush("run-1")
    expect(undeliverable).toEqual(["complete"])
    expect(existsSync(join(dir, "run-1.jsonl"))).toBe(false)
    const quarantineText = readFileSync(join(dir, "run-1.quarantine"), "utf8")
    const rows = quarantineText.trim().split("\n").map((line) => JSON.parse(line))
    expect(rows).toHaveLength(1)
    expect(Object.keys(rows[0]).sort()).toEqual(["at", "bytes", "chunkType", "error", "seq"])
    expect(rows[0].seq).toBe(7)
    expect(rows[0].chunkType).toBe("text-delta")
    expect(rows[0].bytes).toBeGreaterThan(0)
    expect(rows[0].error.status).toBe(403)
    expect(rows[0].error.message).toContain("revoked")
    expect(quarantineText).not.toContain("revoked-secret-payload")
    await outbox.close()
  })
})
