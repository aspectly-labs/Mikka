import { parseJsonResult } from '../primitives/json'

/** Quantities in the provider receipt. Metered pricing is owned by Metronome. */
export type GatewayProtocol = 'anthropic' | 'openai'

export interface GatewayUsage {
  inputTokens: number
  outputTokens: number
  /** Input read from the provider's prompt cache; part of `inputTokens`. */
  cacheReadTokens: number
  /** Input written to the provider's prompt cache; part of `inputTokens`. */
  cacheWriteTokens: number
}

const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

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
    const parsed = parseJsonResult(data)
    if (parsed.ok) events.push(parsed.value)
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
  let input: number | undefined, output: number | undefined
  let cacheReadTokens = 0, cacheWriteTokens = 0
  for (const event of gatewayEvents(body)) {
    const result = protocol === 'anthropic' ? (event.type === 'message_start' ? event.message : event.type === 'message' ? event : null)
      : event.object === 'response' ? event : event.response
    const id = result?.id
    if (!messageId && typeof id === 'string' && /^[\w.-]{1,200}$/.test(id)) messageId = id
    cost = toMicros(result?.usage?.cost ?? event.usage?.cost) ?? cost

    if (protocol === 'anthropic') {
      const reported = event.type === 'message_delta' ? event.usage : result?.usage
      if (!reported || typeof reported !== 'object') continue
      if ('input_tokens' in reported) input = reported.input_tokens
      if ('output_tokens' in reported) output = reported.output_tokens
      if ('cache_read_input_tokens' in reported) cacheReadTokens = reported.cache_read_input_tokens
      if ('cache_creation_input_tokens' in reported) cacheWriteTokens = reported.cache_creation_input_tokens
    } else {
      const reported = event.type === 'response.completed' || event.type === 'response.incomplete' ? event.response?.usage : event.object === 'response' ? event.usage : undefined
      if (!reported || typeof reported !== 'object') continue
      input = reported.input_tokens
      output = reported.output_tokens
      cacheReadTokens = reported.input_tokens_details?.cached_tokens ?? 0
    }
  }
  let usage: GatewayUsage | null = null
  if (count(input) && count(output) && count(cacheReadTokens) && count(cacheWriteTokens)) {
    const inputTokens = protocol === 'anthropic' ? input + cacheReadTokens + cacheWriteTokens : input
    if (cacheReadTokens + cacheWriteTokens <= inputTokens)
      usage = { inputTokens, outputTokens: output, cacheReadTokens, cacheWriteTokens }
  }
  return { messageId, cost, usage }
}
