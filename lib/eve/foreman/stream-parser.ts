import { setTimeout as delay } from 'node:timers/promises'
import type { ForemanStreamChunk } from './contract'
import { MAX_CARDS_PER_TURN } from '../../genui/schema'
import { extractForemanCards, type ForemanReplyKind } from './cards'
import { credentialMasker, identityMasker, maskDeep, maskStreamStep, withCredentialMasking } from '../../secrets/mask'

const MAX_BUFFERED_TEXT = 32_000
const DIRECT_KINDS = new Set(['answer', 'question'])

type JsonStringState = {
  inEscape: boolean
  unicodeHex: string | null
}

type TopLevelState =
  | 'before_root'
  | 'expect_key_or_end'
  | 'in_key'
  | 'expect_colon'
  | 'expect_value'
  | 'in_kind_string'
  | 'in_text_string'
  | 'skip_value'
  | 'done'

function decodeJsonChar(
  ch: string,
  str: JsonStringState,
): { kind: 'char'; value: string } | { kind: 'end' } | { kind: 'continue' } {
  if (str.unicodeHex !== null) {
    if (/[0-9a-fA-F]/.test(ch)) {
      str.unicodeHex += ch
      if (str.unicodeHex.length === 4) {
        const code = Number.parseInt(str.unicodeHex, 16)
        str.unicodeHex = null
        return { kind: 'char', value: String.fromCharCode(code) }
      }
      return { kind: 'continue' }
    }
    str.unicodeHex = null
  }
  if (str.inEscape) {
    str.inEscape = false
    if (ch === 'u') { str.unicodeHex = ''; return { kind: 'continue' } }
    if (ch === 'n') return { kind: 'char', value: '\n' }
    if (ch === 'r') return { kind: 'char', value: '\r' }
    if (ch === 't') return { kind: 'char', value: '\t' }
    if (ch === 'b') return { kind: 'char', value: '\b' }
    if (ch === 'f') return { kind: 'char', value: '\f' }
    return { kind: 'char', value: ch }
  }
  if (ch === '\\') { str.inEscape = true; return { kind: 'continue' } }
  if (ch === '"') return { kind: 'end' }
  return { kind: 'char', value: ch }
}

/**
 * Incremental JSON extractor for Eve Foreman's `eve__reply` structured tool stream.
 * Buffers `text` until `kind` is known so internal `execution`/`research` worker briefs
 * never flash to the user, while `answer`/`question` replies stream token-by-token.
 */
export class ForemanStreamParser {
  private readonly masker = withCredentialMasking(identityMasker)
  private replyCallId: string | null = null
  private state: TopLevelState = 'before_root'
  private keyBuf = ''
  private kindBuf = ''
  private kind: string | null = null
  private bufferedText = ''
  private textPendingMask = ''
  private reasoningPendingMask = ''
  private emittedText = false
  private emittedReasoning = false
  private strState: JsonStringState = { inEscape: false, unicodeHex: null }
  private skipDepth = 0
  private skipInString = false
  private skipEscape = false
  private readonly emittedCardIds = new Set<string>()

  private maskText(raw: string, flush: boolean): string {
    if (!raw && !flush) return ''
    const step = maskStreamStep(this.masker, this.textPendingMask, raw, flush)
    this.textPendingMask = step.pending
    return step.release
  }

  private maskReasoning(raw: string, flush: boolean): string {
    if (!raw && !flush) return ''
    const step = maskStreamStep(this.masker, this.reasoningPendingMask, raw, flush)
    this.reasoningPendingMask = step.pending
    return step.release
  }

  private pushReplyText(decoded: string, out: ForemanStreamChunk[]) {
    if (this.kind === null) {
      if (this.bufferedText.length < MAX_BUFFERED_TEXT) {
        this.bufferedText += decoded.slice(0, MAX_BUFFERED_TEXT - this.bufferedText.length)
      }
      return
    }
    if (!DIRECT_KINDS.has(this.kind)) return
    const safe = this.maskText(decoded, false)
    if (safe) {
      this.emittedText = true
      out.push({ type: 'text-delta', delta: safe })
    }
  }

  private resolveKind(kindValue: string, out: ForemanStreamChunk[]) {
    this.kind = kindValue
    if (!DIRECT_KINDS.has(kindValue)) {
      this.bufferedText = ''
      return
    }
    if (this.bufferedText) {
      const pending = this.bufferedText
      this.bufferedText = ''
      const safe = this.maskText(pending, false)
      if (safe) {
        this.emittedText = true
        out.push({ type: 'text-delta', delta: safe })
      }
    }
  }

  private feedReplyJsonDelta(delta: string, out: ForemanStreamChunk[]) {
    let textBatch = ''
    const flushBatch = () => {
      if (!textBatch) return
      this.pushReplyText(textBatch, out)
      textBatch = ''
    }
    for (let i = 0; i < delta.length; i += 1) {
      const ch = delta[i]
      if (this.state === 'done') break
      if (this.state === 'before_root') {
        if (ch === '{') this.state = 'expect_key_or_end'
        continue
      }
      if (this.state === 'expect_key_or_end') {
        if (ch === '"') { this.keyBuf = ''; this.strState = { inEscape: false, unicodeHex: null }; this.state = 'in_key' }
        else if (ch === '}') this.state = 'done'
        continue
      }
      if (this.state === 'in_key') {
        const res = decodeJsonChar(ch, this.strState)
        if (res.kind === 'char') this.keyBuf += res.value
        else if (res.kind === 'end') this.state = 'expect_colon'
        continue
      }
      if (this.state === 'expect_colon') {
        if (ch === ':') this.state = 'expect_value'
        continue
      }
      if (this.state === 'expect_value') {
        if (/\s/.test(ch)) continue
        if (ch === '"' && (this.keyBuf === 'kind' || this.keyBuf === 'text')) {
          this.strState = { inEscape: false, unicodeHex: null }
          if (this.keyBuf === 'kind') { this.kindBuf = ''; this.state = 'in_kind_string' }
          else this.state = 'in_text_string'
          continue
        }
        this.state = 'skip_value'
        this.skipDepth = ch === '{' || ch === '[' ? 1 : 0
        this.skipInString = ch === '"'
        this.skipEscape = false
        continue
      }
      if (this.state === 'in_kind_string') {
        const res = decodeJsonChar(ch, this.strState)
        if (res.kind === 'char') this.kindBuf += res.value
        else if (res.kind === 'end') {
          this.resolveKind(this.kindBuf, out)
          this.state = 'expect_key_or_end'
        }
        continue
      }
      if (this.state === 'in_text_string') {
        const res = decodeJsonChar(ch, this.strState)
        if (res.kind === 'char') textBatch += res.value
        else if (res.kind === 'end') {
          flushBatch()
          this.state = 'expect_key_or_end'
        }
        continue
      }
      if (this.state === 'skip_value') {
        if (this.skipInString) {
          if (this.skipEscape) this.skipEscape = false
          else if (ch === '\\') this.skipEscape = true
          else if (ch === '"') {
            this.skipInString = false
            if (this.skipDepth === 0) this.state = 'expect_key_or_end'
          }
          continue
        }
        if (ch === '"') { this.skipInString = true; continue }
        if (ch === '{' || ch === '[') { this.skipDepth += 1; continue }
        if (ch === '}' || ch === ']') {
          if (this.skipDepth === 0) { this.state = 'done'; continue }
          this.skipDepth -= 1
          if (this.skipDepth === 0) this.state = 'expect_key_or_end'
          continue
        }
        if (ch === ',' && this.skipDepth === 0) this.state = 'expect_key_or_end'
      }
    }
    flushBatch()
  }

  private emitValidatedCards(rawCards: unknown, replyKind: ForemanReplyKind, out: ForemanStreamChunk[]) {
    for (const card of extractForemanCards(maskDeep(rawCards, credentialMasker), replyKind)) {
      if (this.emittedCardIds.size >= MAX_CARDS_PER_TURN) break
      if (this.emittedCardIds.has(card.id)) continue
      this.emittedCardIds.add(card.id)
      out.push({ type: 'data-card', card: card as unknown as Record<string, unknown> })
    }
  }

  private resetReplyState(callId: string) {
    this.replyCallId = callId
    this.state = 'before_root'
    this.keyBuf = ''
    this.kindBuf = ''
    this.kind = null
    this.bufferedText = ''
    this.textPendingMask = ''
    this.emittedText = false
    this.strState = { inEscape: false, unicodeHex: null }
    this.skipDepth = 0
    this.skipInString = false
    this.skipEscape = false
  }

  consume(part: { type: string; [key: string]: unknown }): ForemanStreamChunk[] {
    const out: ForemanStreamChunk[] = []
    if (part.type === 'reasoning-delta' && typeof part.delta === 'string') {
      const safe = this.maskReasoning(part.delta, false)
      if (safe) { this.emittedReasoning = true; out.push({ type: 'reasoning-delta', delta: safe }) }
      return out
    }
    if (part.type === 'reasoning-end') {
      const tail = this.maskReasoning('', true)
      if (tail) { this.emittedReasoning = true; out.push({ type: 'reasoning-delta', delta: tail }) }
      if (this.emittedReasoning) out.push({ type: 'reasoning-end' })
      return out
    }
    if (part.type === 'tool-input-start' && typeof part.id === 'string' && part.toolName === 'eve__reply') {
      this.resetReplyState(part.id)
      return out
    }
    if (part.type === 'tool-input-delta' && typeof part.id === 'string' && typeof part.delta === 'string') {
      if (part.id === this.replyCallId) this.feedReplyJsonDelta(part.delta, out)
      return out
    }
    if (part.type === 'tool-input-end' && typeof part.id === 'string' && part.id === this.replyCallId) {
      if (this.kind && DIRECT_KINDS.has(this.kind)) {
        const tail = this.maskText('', true)
        if (tail) { this.emittedText = true; out.push({ type: 'text-delta', delta: tail }) }
        if (this.emittedText) out.push({ type: 'text-end' })
      }
      this.replyCallId = null
      return out
    }
    if (part.type === 'tool-call' && part.toolName === 'eve__reply') {
      let parsed: unknown = part.input
      if (typeof parsed === 'string') {
        try { parsed = JSON.parse(parsed) } catch (error) {
          console.warn('[foreman-stream] malformed reply tool-call JSON', { name: error instanceof Error ? error.name : 'Error' })
          return out
        }
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as { kind?: unknown; text?: unknown; cards?: unknown }
        if (rec.kind === 'answer' || rec.kind === 'question') {
          if (!this.emittedText && typeof rec.text === 'string' && rec.text.trim()) {
            const safe = credentialMasker(rec.text)
            if (safe) { this.emittedText = true; out.push({ type: 'text-delta', delta: safe }, { type: 'text-end' }) }
          }
          this.emitValidatedCards(rec.cards, rec.kind, out)
        }
      }
    }
    return out
  }

  finish(): ForemanStreamChunk[] {
    const out: ForemanStreamChunk[] = []
    if (this.emittedReasoning) {
      const rTail = this.maskReasoning('', true)
      if (rTail) out.push({ type: 'reasoning-delta', delta: rTail })
    }
    if (this.kind && DIRECT_KINDS.has(this.kind)) {
      const tTail = this.maskText('', true)
      if (tTail) { this.emittedText = true; out.push({ type: 'text-delta', delta: tTail }) }
    }
    return out
  }
}

/** Merge consecutive text/reasoning deltas to minimize RPC round-trips while preserving event order. */
function coalesceForemanChunks(chunks: readonly ForemanStreamChunk[]): ForemanStreamChunk[] {
  const out: ForemanStreamChunk[] = []
  for (const chunk of chunks) {
    const prev = out.at(-1)
    if (prev && prev.type === chunk.type && (prev.type === 'text-delta' || prev.type === 'reasoning-delta')) {
      const combined = prev.delta + (chunk as { delta: string }).delta
      if (combined.length <= 8_000) {
        out[out.length - 1] = { type: prev.type, delta: combined } as ForemanStreamChunk
        continue
      }
    }
    out.push(chunk)
  }
  return out
}

const MAX_BATCH_CHARS = 256

/** Coalescing ordered flusher so rapid LLM tokens push smoothly without breaking Eve's turn settlement. */
export function createForemanStreamFlusher(
  send: (chunks: ForemanStreamChunk[]) => Promise<void> | void,
  intervalMs = 50,
) {
  let pending: ForemanStreamChunk[] = []
  let pendingChars = 0
  let waiter: AbortController | null = null
  let chain = Promise.resolve()
  let closed = false

  function drain() {
    if (waiter) { waiter.abort(); waiter = null }
    if (!pending.length) return
    const batch = coalesceForemanChunks(pending).slice(0, 64)
    pending = []
    pendingChars = 0
    chain = chain.then(async () => {
      try { await send(batch) } catch (error) {
        console.warn('[foreman-stream] push failed', { name: error instanceof Error ? error.name : 'Error' })
      }
    })
  }

  return {
    push(chunks: readonly ForemanStreamChunk[]) {
      if (closed || !chunks.length) return
      let immediate = false
      for (const chunk of chunks) {
        pending.push(chunk)
        if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') pendingChars += chunk.delta.length
        else immediate = true
      }
      if (immediate || pendingChars >= MAX_BATCH_CHARS || pending.length >= 32) {
        drain()
      } else if (!waiter) {
        const controller = new AbortController()
        waiter = controller
        void delay(intervalMs, undefined, { signal: controller.signal }).then(
          () => { if (waiter === controller) { waiter = null; drain() } },
          error => {
            if ((error as { name?: string })?.name !== 'AbortError') {
              console.warn('[foreman-stream] coalesce wait failed', { name: error instanceof Error ? error.name : 'Error' })
            }
          },
        )
      }
    },
    async close() {
      closed = true
      drain()
      await chain
    },
  }
}
