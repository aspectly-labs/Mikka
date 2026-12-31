import { afterEach, describe, expect, it, vi } from "vitest"
import { TASK_SECRET_CAPABILITY_PREFIX } from "@mikka/protocol/task-secrets"

import type { RunChunk } from "../chunks"
import { createRunMasker } from "../secret-mask"
import { ToolOutputStream } from "./tool-output-stream"

const FLUSH_MS = 500
const FLUSH_BYTES = 2048
const TAIL_CHARS = 4096

afterEach(() => {
  vi.useRealTimers()
})

describe("ToolOutputStream", () => {
  it("coalesces small deltas and emits one preliminary chunk on the 500ms throttle timer", () => {
    vi.useFakeTimers()
    const chunks: RunChunk[] = []
    const stream = new ToolOutputStream({ emit: (chunk) => chunks.push(chunk) })

    stream.append("cmd-1", "step 1\n")
    stream.append("cmd-1", "step 2\n")
    expect(chunks).toEqual([])

    vi.advanceTimersByTime(FLUSH_MS - 1)
    expect(chunks).toEqual([])

    vi.advanceTimersByTime(1)
    expect(chunks).toEqual([
      {
        type: "tool-output-available",
        toolCallId: "cmd-1",
        preliminary: true,
        output: "step 1\nstep 2\n",
      },
    ])

    // Unchanged buffer does not emit duplicate preliminary chunks.
    stream.flush("cmd-1")
    expect(chunks).toHaveLength(1)
    stream.dispose()
  })

  it("flushes immediately once 2KB of output accumulates and caps output to the 4KB tail", () => {
    vi.useFakeTimers()
    const chunks: RunChunk[] = []
    const stream = new ToolOutputStream({ emit: (chunk) => chunks.push(chunk) })

    const burst = "a".repeat(FLUSH_BYTES)
    stream.append("cmd-2", burst)
    expect(chunks).toEqual([
      {
        type: "tool-output-available",
        toolCallId: "cmd-2",
        preliminary: true,
        output: burst,
      },
    ])

    const tailMarker = "TAIL_SENTINEL"
    const overflow = "b".repeat(TAIL_CHARS) + tailMarker
    stream.append("cmd-2", overflow)
    expect(chunks).toHaveLength(2)
    expect(chunks[1]).toMatchObject({
      type: "tool-output-available",
      toolCallId: "cmd-2",
      preliminary: true,
      outputTruncated: true,
    })
    const emitted = (chunks[1] as { output: string }).output
    expect(emitted.length).toBe(TAIL_CHARS)
    expect(emitted.endsWith(tailMarker)).toBe(true)
    stream.dispose()
  })

  it("masks secrets across split flushes, base64 encodings, 4KB tail cuts, and rotated supervisor maskers", () => {
    vi.useFakeTimers()
    const secret = "sk_live_0123456789abcdef"
    const workspaceSecret = "ws_secret_9876543210fedcba"
    const chunks: RunChunk[] = []
    let activeMasker = createRunMasker([
      { name: "MODEL_API_KEY", value: secret },
      { name: "WORKSPACE_TOKEN", value: workspaceSecret },
    ])
    const stream = new ToolOutputStream({
      emit: (chunk) => chunks.push(chunk),
      getMasker: () => activeMasker,
    })

    // First flush ends mid-secret: prefix must be held back and never emitted raw.
    stream.append("cmd-3", `before ${secret.slice(0, 12)}`)
    vi.advanceTimersByTime(FLUSH_MS)
    expect(chunks).toEqual([
      {
        type: "tool-output-available",
        toolCallId: "cmd-3",
        preliminary: true,
        output: "before ",
      },
    ])

    // Second flush completes the secret and also carries a base64 + workspace secret.
    const encoded = Buffer.from(secret, "utf8").toString("base64")
    stream.append("cmd-3", `${secret.slice(12)} b64=${encoded} ws=${workspaceSecret}\n`)
    vi.advanceTimersByTime(FLUSH_MS)
    expect(chunks).toHaveLength(2)
    expect((chunks[1] as { output: string }).output).toBe(
      "before [secret:MODEL_API_KEY] b64=[secret:MODEL_API_KEY] ws=[secret:WORKSPACE_TOKEN]\n",
    )
    expect(JSON.stringify(chunks)).not.toContain(secret.slice(0, 10))
    expect(JSON.stringify(chunks)).not.toContain(workspaceSecret)

    // A secret straddling the head truncation cut is masked whole before trimming.
    stream.append("cmd-4", `${"x".repeat(4500)}${workspaceSecret}${"y".repeat(4080)}`)
    expect(JSON.stringify(chunks)).not.toContain(workspaceSecret.slice(-10))

    // Rotated turn masker replaces previous turn's secrets cleanly.
    const turn2Secret = "turn2_rotated_secret_xyz"
    activeMasker = createRunMasker([{ name: "TURN2", value: turn2Secret }])
    stream.reset()
    stream.append("cmd-5", `rotated=${turn2Secret}`)
    vi.advanceTimersByTime(FLUSH_MS)
    expect(chunks.at(-1)).toMatchObject({
      type: "tool-output-available",
      toolCallId: "cmd-5",
      preliminary: true,
      output: "rotated=[secret:TURN2]",
    })
    stream.dispose()
  })

  it("preserves split capability tokens and prefix-overlapping secrets across the 8KB trim boundary without leaking suffixes", () => {
    vi.useFakeTimers()
    const capability = `${TASK_SECRET_CAPABILITY_PREFIX}${"A".repeat(48)}${"B".repeat(48)}`
    const shortSecret = "ws_overlap_prefix_1234"
    const longSecret = `${shortSecret}_extended_tail_9876`
    const chunks: RunChunk[] = []
    const masker = createRunMasker([
      { name: "TASK_SECRET_CAPABILITY", value: capability },
      { name: "SHORT_SEC", value: shortSecret },
      { name: "LONG_SEC", value: longSecret },
    ])
    const stream = new ToolOutputStream({
      emit: (chunk) => chunks.push(chunk),
      getMasker: () => masker,
    })

    // Cross the 8KB (8192-char) buffer trim boundary right in the middle of a capability token.
    const capSplit = Math.floor(capability.length / 2)
    stream.append("cap-8k", `${"p".repeat(8180)} cap=${capability.slice(0, capSplit)}`)
    stream.append("cap-8k", `${capability.slice(capSplit)} end-cap\n`)
    vi.advanceTimersByTime(FLUSH_MS)

    const capText = JSON.stringify(chunks)
    expect(capText).not.toContain(capability)
    expect(capText).not.toContain(capability.slice(0, 24))
    expect(capText).not.toContain(capability.slice(-24))
    expect(capText).toContain("[secret:TASK_SECRET_CAPABILITY]")

    // Cross the 8KB trim boundary right at the end of the shorter overlapping secret before the longer suffix arrives.
    const beforeOverlapCount = chunks.length
    stream.append("overlap-8k", `${"q".repeat(8185)} ov=${shortSecret}`)
    stream.append("overlap-8k", `_extended_tail_9876 done-ov\n`)
    vi.advanceTimersByTime(FLUSH_MS)

    const overlapText = JSON.stringify(chunks.slice(beforeOverlapCount))
    expect(overlapText).not.toContain(shortSecret)
    expect(overlapText).not.toContain(longSecret)
    expect(overlapText).not.toContain("_extended_tail_9876")
    expect((chunks.at(-1) as { output: string }).output).toContain("ov=[secret:LONG_SEC] done-ov\n")
    stream.dispose()
  })

  it("cancels pending timers on finish(), reset(), and dispose() and throttles ACP replace() snapshots accurately above 8KB", () => {
    vi.useFakeTimers()
    const chunks: RunChunk[] = []
    const stream = new ToolOutputStream({ emit: (chunk) => chunks.push(chunk) })

    stream.append("fast-cmd", "done quickly")
    stream.finish("fast-cmd")
    vi.advanceTimersByTime(FLUSH_MS * 2)
    expect(chunks).toEqual([])

    stream.replace("acp-1", "line 1\n")
    stream.replace("acp-1", "line 1\n")
    stream.replace("acp-1", "line 1\nline 2\n")
    vi.advanceTimersByTime(FLUSH_MS)
    expect(chunks).toEqual([
      {
        type: "tool-output-available",
        toolCallId: "acp-1",
        preliminary: true,
        output: "line 1\nline 2\n",
      },
    ])

    // Above 8KB, small incremental growth must stay throttled (not immediately trigger 2KB flush).
    const base10k = "m".repeat(10_000)
    stream.replace("acp-big", base10k)
    expect(chunks).toHaveLength(2)
    stream.replace("acp-big", `${base10k}small-delta`)
    expect(chunks).toHaveLength(2)
    vi.advanceTimersByTime(FLUSH_MS)
    expect(chunks).toHaveLength(3)
    expect((chunks[2] as { output: string }).output.endsWith("small-delta")).toBe(true)

    stream.append("reset-cmd", "cancelled on turn reset")
    stream.reset()
    vi.advanceTimersByTime(FLUSH_MS * 2)
    expect(chunks).toHaveLength(3)

    stream.dispose()
    stream.append("after-dispose", "x".repeat(FLUSH_BYTES * 2))
    expect(chunks).toHaveLength(3)
  })
})
