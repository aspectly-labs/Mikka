import { z } from 'zod'
import type { ForemanStreamChunk } from '@mikka/protocol/eve-foreman'
import { MAX_CARDS_PER_TURN, parseStructuredCard, type StructuredCard } from '../genui/schema'
import type { HistoryChunk } from '../thread-history-read'

const MAX_STREAM_TEXT = 32_000
const MAX_STREAM_REASONING = 16_000
const MAX_STREAM_TOOLS = 16

const foremanStreamToolSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(128),
  status: z.enum(['running', 'completed', 'error']),
  summary: z.string().max(160).optional(),
  output: z.unknown().optional(),
  errorText: z.string().max(1024).optional(),
})

export const foremanStreamStateSchema = z.object({
  seq: z.number().int().nonnegative(),
  text: z.string().max(MAX_STREAM_TEXT),
  textDone: z.boolean(),
  reasoning: z.string().max(MAX_STREAM_REASONING),
  reasoningDone: z.boolean(),
  tools: z.array(foremanStreamToolSchema).max(MAX_STREAM_TOOLS),
  cards: z.array(z.record(z.string(), z.unknown())).max(MAX_CARDS_PER_TURN),
  startedAt: z.string(),
  updatedAt: z.string(),
})

export type ForemanStreamState = z.infer<typeof foremanStreamStateSchema>

function appendBounded(current: string, delta: string, limit: number): string {
  if (current.length >= limit) return current
  return current + delta.slice(0, limit - current.length)
}

function upsertCardList(existing: Record<string, unknown>[], rawCard: Record<string, unknown>): Record<string, unknown>[] {
  const parsed = parseStructuredCard(rawCard)
  if (!parsed) return existing
  const record = parsed as unknown as Record<string, unknown>
  const index = existing.findIndex(item => typeof item.id === 'string' && item.id.trim() === parsed.id)
  if (index >= 0) return existing.with(index, record)
  if (existing.length >= MAX_CARDS_PER_TURN) return existing
  return [...existing, record]
}

/** Pure state reducer for incremental Eve Foreman stream batches stored on an active attempt. */
export function reduceForemanStream(
  previous: unknown,
  chunks: readonly ForemanStreamChunk[],
  nowIso: string = new Date().toISOString(),
): ForemanStreamState {
  const parsed = foremanStreamStateSchema.safeParse(previous)
  const state: ForemanStreamState = parsed.success
    ? { ...parsed.data, tools: [...parsed.data.tools], cards: [...parsed.data.cards] }
    : {
        seq: 0, text: '', textDone: false, reasoning: '', reasoningDone: false,
        tools: [], cards: [], startedAt: nowIso, updatedAt: nowIso,
      }
  for (const chunk of chunks) {
    state.seq += 1
    if (chunk.type === 'text-delta') {
      state.text = appendBounded(state.text, chunk.delta, MAX_STREAM_TEXT)
    } else if (chunk.type === 'text-end') {
      state.textDone = true
    } else if (chunk.type === 'reasoning-delta') {
      state.reasoning = appendBounded(state.reasoning, chunk.delta, MAX_STREAM_REASONING)
    } else if (chunk.type === 'reasoning-end') {
      state.reasoningDone = true
    } else if (chunk.type === 'tool-start') {
      const idx = state.tools.findIndex(t => t.id === chunk.toolCallId)
      const next = { id: chunk.toolCallId, name: chunk.toolName, status: 'running' as const, ...(chunk.summary ? { summary: chunk.summary } : {}) }
      if (idx >= 0) state.tools[idx] = next
      else if (state.tools.length < MAX_STREAM_TOOLS) state.tools.push(next)
    } else if (chunk.type === 'tool-finish') {
      const idx = state.tools.findIndex(t => t.id === chunk.toolCallId)
      if (idx >= 0) {
        state.tools[idx] = {
          ...state.tools[idx],
          status: chunk.status,
          ...(chunk.output !== undefined ? { output: chunk.output } : {}),
          ...(chunk.errorText ? { errorText: chunk.errorText } : {}),
        }
      }
    } else if (chunk.type === 'data-card') {
      state.cards = upsertCardList(state.cards, chunk.card)
    }
  }
  state.updatedAt = nowIso
  return state
}

function strictlyAfter(baseIso: string, candidateIso: string, offsetMs: number): Date {
  const baseMs = Date.parse(baseIso)
  const candMs = Date.parse(candidateIso)
  const start = Number.isFinite(baseMs) ? baseMs + 1 : Date.now()
  return new Date(Math.max(start, Number.isFinite(candMs) ? candMs : start) + offsetMs)
}

/**
 * Project an active (unsettled) Foreman turn's live stream into Mikka-frontend `HistoryChunk[]`.
 * Returns `[]` if nothing visible has streamed yet. Once settled, callers omit this so the
 * settled `foreman.turns[].response` is never duplicated.
 */
export function projectForemanStreamChunks(attemptId: string, turnAt: string, rawStream: unknown): HistoryChunk[] {
  const parsed = foremanStreamStateSchema.safeParse(rawStream)
  if (!parsed.success) return []
  const stream = parsed.data
  const chunks: HistoryChunk[] = []
  let offset = 0
  const nextAt = () => strictlyAfter(turnAt, stream.startedAt, offset++)

  if (stream.reasoning) {
    chunks.push({ at: nextAt(), chunk: { type: 'reasoning-delta', id: `${attemptId}:reasoning`, delta: stream.reasoning } })
    if (stream.reasoningDone) {
      chunks.push({ at: nextAt(), chunk: { type: 'reasoning-end', id: `${attemptId}:reasoning` } })
    }
  }
  for (const tool of stream.tools) {
    const toolCallId = `${attemptId}:${tool.id}`
    chunks.push({
      at: nextAt(),
      chunk: {
        type: 'tool-input-available',
        toolCallId,
        toolName: tool.name,
        ...(tool.summary ? { input: { summary: tool.summary } } : {}),
      },
    })
    if (tool.status === 'completed') {
      chunks.push({
        at: nextAt(),
        chunk: { type: 'tool-output-available', toolCallId, toolName: tool.name, ...(tool.output !== undefined ? { output: tool.output } : {}) },
      })
    } else if (tool.status === 'error') {
      chunks.push({
        at: nextAt(),
        chunk: { type: 'tool-output-error', toolCallId, toolName: tool.name, errorText: tool.errorText ?? 'Tool failed' },
      })
    }
  }
  for (const rawCard of stream.cards) {
    const card = parseStructuredCard(rawCard)
    if (!card) continue
    chunks.push({ at: nextAt(), chunk: { type: 'data-card', id: `${attemptId}:card:${card.id}`, data: card } })
  }
  if (stream.text) {
    chunks.push({ at: nextAt(), chunk: { type: 'text-delta', id: `${attemptId}:text`, delta: stream.text } })
    if (stream.textDone) {
      chunks.push({ at: nextAt(), chunk: { type: 'text-end', id: `${attemptId}:text` } })
    }
  }
  return chunks
}

/** Project validated Layer 1 `StructuredCard`s persisted on a settled direct answer/question turn. */
export function projectSettledForemanCards(attemptId: string, finishedAt: string | null, rawCards: unknown): HistoryChunk[] {
  if (!finishedAt || !Array.isArray(rawCards) || !rawCards.length) return []
  const baseMs = Date.parse(finishedAt)
  if (!Number.isFinite(baseMs)) return []
  const chunks: HistoryChunk[] = []
  const seen = new Set<string>()
  for (const raw of rawCards.slice(0, MAX_CARDS_PER_TURN)) {
    const card = parseStructuredCard(raw)
    if (!card || seen.has(card.id)) continue
    seen.add(card.id)
    chunks.push({
      at: new Date(baseMs + 1 + chunks.length),
      chunk: { type: 'data-card', id: `${attemptId}:card:${card.id}`, data: card },
    })
  }
  return chunks
}

export function extractValidForemanCards(rawCards: unknown): StructuredCard[] {
  if (!Array.isArray(rawCards)) return []
  const cards: StructuredCard[] = []
  const seen = new Set<string>()
  for (const raw of rawCards.slice(0, MAX_CARDS_PER_TURN)) {
    const card = parseStructuredCard(raw)
    if (!card || seen.has(card.id)) continue
    seen.add(card.id)
    cards.push(card)
  }
  return cards
}
