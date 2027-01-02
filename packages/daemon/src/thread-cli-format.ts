import { z } from 'zod'
import type { CliIO } from './cli'

const threadSummarySchema = z.object({
  runId: z.string(),
  rootRunId: z.string(),
  threadId: z.string().optional(),
  issueId: z.string().nullable(),
  status: z.string(),
  title: z.string().nullable(),
  updatedAt: z.string(),
})

export const threadListResponseSchema = z.object({
  threads: z.array(threadSummarySchema),
})

const threadAttemptSchema = z.object({
  runId: z.string(),
  attempt: z.number().int(),
  status: z.string(),
  summary: z.string().nullable(),
  agentText: z.string(),
  messages: z.array(z.object({ text: z.string(), createdAt: z.string() })),
})

export const threadMessagesResponseSchema = z.object({
  threadId: z.string().optional(),
  rootRunId: z.string(),
  latestRunId: z.string(),
  attempts: z.array(threadAttemptSchema),
})

export const sendResponseSchema = z.object({
  threadId: z.string().optional(),
  runId: z.string(),
  continued: z.boolean(),
})

export const botListResponseSchema = z.object({
  bots: z.array(z.object({
    id: z.string(),
    name: z.string(),
    publicRole: z.string(),
    ownedByOwner: z.boolean(),
  })),
})

export const createThreadResponseSchema = z.object({
  threadId: z.string(),
  eventId: z.string(),
  duplicate: z.boolean(),
  botId: z.string(),
  workspaceId: z.string(),
  requestId: z.string(),
  status: z.string(),
})

export const stopThreadResponseSchema = z.object({
  threadId: z.string(),
  stopped: z.boolean(),
  alreadyIdle: z.boolean(),
  stoppedRunIds: z.array(z.string()),
  stoppedTurnId: z.string().nullable(),
})

const sseDeltaSchema = z.object({ runId: z.string(), delta: z.string() })
const sseMessageSchema = z.object({ runId: z.string(), text: z.string(), createdAt: z.string() })
const sseStatusSchema = z.object({ runId: z.string(), status: z.string(), summary: z.string().nullable().optional() })
const sseDoneSchema = z.object({ status: z.string().optional() })

interface SseFrame {
  event: string
  data: string
}

/** Incrementally parses SSE frames across arbitrary TCP/UTF-8 chunk boundaries. */
export function createSseParser(onFrame: (frame: SseFrame) => void) {
  let buffer = ''
  let eventName = 'message'
  let dataLines: string[] = []

  const flush = () => {
    if (!dataLines.length) {
      eventName = 'message'
      return
    }
    onFrame({ event: eventName, data: dataLines.join('\n') })
    eventName = 'message'
    dataLines = []
  }

  const processLine = (line: string) => {
    const clean = line.endsWith('\r') ? line.slice(0, -1) : line
    if (clean === '') { flush(); return }
    if (clean.startsWith(':')) return
    const colon = clean.indexOf(':')
    const field = colon === -1 ? clean : clean.slice(0, colon)
    const rawValue = colon === -1 ? '' : clean.slice(colon + 1)
    const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue
    if (field === 'event') eventName = value || 'message'
    else if (field === 'data') dataLines.push(value)
  }

  return {
    push(chunk: string) {
      buffer += chunk
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        processLine(buffer.slice(0, newline))
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
      }
    },
    end() {
      if (buffer.length > 0) {
        processLine(buffer)
        buffer = ''
      }
      flush()
    },
  }
}

export function renderThreadSnapshot(data: z.infer<typeof threadMessagesResponseSchema>, io: CliIO): void {
  const id = data.threadId ?? data.rootRunId
  io.out(`Thread ${id} (latest run ${data.latestRunId})`)
  for (const attempt of data.attempts) {
    io.out(`--- Attempt #${attempt.attempt} [${attempt.status}] (${attempt.runId}) ---`)
    for (const message of attempt.messages) {
      io.out(`[user ${message.createdAt}] ${message.text}`)
    }
    if (attempt.agentText) io.out(attempt.agentText)
    if (attempt.summary) io.out(`[summary] ${attempt.summary}`)
  }
}

export function renderSseFrame(frame: SseFrame, json: boolean, io: CliIO): boolean {
  let payload: unknown
  try {
    payload = JSON.parse(frame.data)
  } catch (error) {
    io.err(`Malformed SSE ${frame.event} frame: ${error instanceof Error ? error.message : 'invalid JSON'}`)
    return false
  }
  if (json) {
    io.out(JSON.stringify({ event: frame.event, data: payload }))
    return frame.event !== 'error'
  }
  if (frame.event === 'snapshot') {
    const parsed = threadMessagesResponseSchema.safeParse(payload)
    if (!parsed.success) { io.err('Malformed SSE snapshot payload.'); return false }
    renderThreadSnapshot(parsed.data, io)
  } else if (frame.event === 'delta') {
    const parsed = sseDeltaSchema.safeParse(payload)
    if (!parsed.success) { io.err('Malformed SSE delta payload.'); return false }
    io.out(parsed.data.delta)
  } else if (frame.event === 'message') {
    const parsed = sseMessageSchema.safeParse(payload)
    if (!parsed.success) { io.err('Malformed SSE message payload.'); return false }
    io.out(`[user ${parsed.data.createdAt}] ${parsed.data.text}`)
  } else if (frame.event === 'status') {
    const parsed = sseStatusSchema.safeParse(payload)
    if (!parsed.success) { io.err('Malformed SSE status payload.'); return false }
    io.out(`[status] ${parsed.data.status}${parsed.data.summary ? ` — ${parsed.data.summary}` : ''}`)
  } else if (frame.event === 'done') {
    const parsed = sseDoneSchema.safeParse(payload)
    if (parsed.success && parsed.data.status) io.out(`[done] ${parsed.data.status}`)
  } else if (frame.event === 'error') {
    io.err(`Stream error: ${frame.data}`)
    return false
  }
  return true
}
