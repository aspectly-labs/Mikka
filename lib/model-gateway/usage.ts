/*
 * What one forwarded model request used, read from the provider's own answer
 * as it streams back through the Mikka model gateway (decision 2026-11-15-2000),
 * and what it costs at the catalogue's list price. Pure: no server imports.
 */
import type { CatalogModel } from '@/lib/model-catalog'

export type GatewayProtocol = 'anthropic' | 'openai'

export interface GatewayUsage {
  inputTokens: number
  outputTokens: number
  /** Input read from the provider's prompt cache; part of `inputTokens`. */
  cacheReadTokens: number
  /** Input written to the provider's prompt cache; part of `inputTokens`. */
  cacheWriteTokens: number
}

const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0

/**
 * Reads usage from a whole response body: an SSE stream (`data:` lines) or one
 * JSON object. Anthropic reports input on `message_start` and output on
 * `message_delta`; its `input_tokens` excludes cached input, so the total adds
 * the cache figures back. The Responses API reports everything once, on
 * `response.completed`, with cached input inside `input_tokens`. Null when the
 * answer carried no usage at all (an interrupted or failed request).
 */
function gatewayEvents(body: string): Record<string, any>[] {
  const events: unknown[] = []
  const trimmed = body.trimStart()
  const json = trimmed.startsWith('{')
  for (const line of json ? [trimmed] : body.split('\n')) {
    if (!json && !line.startsWith('data:')) continue
    const data = json ? line : line.slice(5).trim()
    if (!data || data === '[DONE]') continue
    try { events.push(JSON.parse(data)) } catch { /* a partial line: skipped */ }
  }
  return events.filter((value): value is Record<string, any> => value !== null && typeof value === 'object')
}

export function readGatewayUsage(protocol: GatewayProtocol, body: string): GatewayUsage | null {
  return readGatewayReceipt(protocol, body).usage
}

export function toMicros(dollars: unknown): number | null {
  if (typeof dollars !== 'number' || dollars < 0) return null
  const micros = Math.ceil(dollars * 1_000_000)
  return Number.isSafeInteger(micros) ? micros : null
}

export function readGatewayReceipt(protocol: GatewayProtocol, body: string) {
  let messageId: string | null = null
  let cost: number | null = null
  let usage: GatewayUsage | null = null
  for (const event of gatewayEvents(body)) {
    const result = protocol === 'anthropic' ? (event.type === 'message_start' ? event.message : event.type === 'message' ? event : null)
      : event.object === 'response' ? event : event.response
    const id = result?.id
    if (!messageId && typeof id === 'string' && /^[\w.-]{1,200}$/.test(id)) messageId = id
    cost = toMicros(result?.usage?.cost ?? event.usage?.cost) ?? cost

    if (protocol === 'anthropic') {
      const reported = event.type === 'message_delta' ? event.usage : result?.usage
      if (!reported || typeof reported !== 'object') continue
      usage ??= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
      const read = count(reported.cache_read_input_tokens), write = count(reported.cache_creation_input_tokens)
      const input = count(reported.input_tokens) + read + write
      if ('input_tokens' in reported && input) usage.inputTokens = input
      if (read) usage.cacheReadTokens = read
      if (write) usage.cacheWriteTokens = write
      usage.outputTokens = count(reported.output_tokens) || usage.outputTokens
    } else {
      const reported = event.type === 'response.completed' || event.type === 'response.incomplete' ? event.response?.usage : event.object === 'response' ? event.usage : undefined
      if (!reported || typeof reported !== 'object') continue
      usage = {
        inputTokens: count(reported.input_tokens),
        outputTokens: count(reported.output_tokens),
        cacheReadTokens: count(reported.input_tokens_details?.cached_tokens),
        cacheWriteTokens: 0,
      }
    }
  }
  return { messageId, cost, usage }
}

// The list price comes from this request's Gateway response. Missing rates require reconciliation.
export function gatewayCostMicroUsd(model: Pick<CatalogModel, 'pricing'> | undefined, usage: GatewayUsage): number | null {
  const price = model?.pricing
  if (!price) return null
  const { inputTokens, outputTokens, cacheReadTokens: read, cacheWriteTokens: write } = usage
  const plain = inputTokens - read - write
  if (plain < 0) return null
  // Sum decimal quotes using a common scale. 1300 * 0.55 in binary is just over 715.
  const charges = [[plain, price.input], [read, price.cacheRead], [write, price.cacheWrite], [outputTokens, price.output]] as const
  let total = 0n, scale = 0
  for (const [tokens, rate] of charges) {
    if (!tokens) continue
    if (rate === undefined) return null
    const [mantissa, exponent] = rate.toExponential().split('e')
    const digits = mantissa.replace('.', '')
    const places = digits.length - 1 - Number(exponent)
    const next = Math.max(scale, places)
    total = total * 10n ** BigInt(next - scale) + BigInt(tokens) * BigInt(digits) * 10n ** BigInt(next - places)
    scale = next
  }
  const unit = 10n ** BigInt(scale)
  const micros = Number((total + unit - 1n) / unit)
  return Number.isSafeInteger(micros) ? micros : null
}
