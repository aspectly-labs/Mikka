/**
 * T4 — Pluggable Remote Runtime Config adapters.
 *
 * Provides resilient payload loaders for PostHog `/flags?v=2`, key-value
 * stores (DB or Cloudflare KV), and precedence-ordered composite chains.
 * Returning `null` signals an outage or unavailable source so callers keep
 * their previously cached values.
 */
import { DEFAULT_POSTHOG_API_HOST } from '@/lib/env'
import type { RuntimeConfigEnvironment } from './schema'

export const RUNTIME_CONFIG_DISTINCT_ID = 'mikka-deployment'
const DEFAULT_RUNTIME_CONFIG_TIMEOUT_MS = 2_000

export interface RuntimeConfigAdapter {
  readonly name: string
  fetchPayloads(input: {
    flags: readonly string[]
    environment: RuntimeConfigEnvironment
    timeoutMs?: number
  }): Promise<Record<string, unknown> | null>
}

export interface PostHogRuntimeConfigAdapterOptions {
  token: string
  apiHost?: string
  distinctId?: string
  fetcher?: typeof fetch
  timeoutMs?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Decodes a raw payload value, parsing JSON strings safely without throwing. */
export function parseRuntimeConfigJson(raw: unknown): { ok: true; value: unknown } | { ok: false } {
  if (typeof raw !== 'string') return { ok: true, value: raw }
  const trimmed = raw.trim()
  if (!trimmed) return { ok: false }
  try {
    return { ok: true, value: JSON.parse(trimmed) }
  } catch {
    return { ok: false }
  }
}

/**
 * PostHog `/flags?v=2` runtime config adapter.
 *
 * Extracts payloads from `result.flags[flag].metadata?.payload` with fallback
 * to `result.flagPayloads?.[flag]`, parsing stringified JSON payloads safely.
 * Returns `null` on HTTP errors, `errorsWhileComputingFlags !== false`,
 * `quotaLimited` containing `'feature_flags'`, malformed envelopes, or network
 * failures so outages preserve previously cached values.
 */
export function createPostHogRuntimeConfigAdapter(
  options: PostHogRuntimeConfigAdapterOptions,
): RuntimeConfigAdapter {
  const token = options.token.trim()
  const apiHost = (options.apiHost?.trim() || DEFAULT_POSTHOG_API_HOST).replace(/\/+$/, '')
  const distinctId = options.distinctId?.trim() || RUNTIME_CONFIG_DISTINCT_ID
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_RUNTIME_CONFIG_TIMEOUT_MS

  return {
    name: 'posthog',
    async fetchPayloads({ flags, environment, timeoutMs }) {
      if (!token) return null
      if (flags.length === 0) return {}
      const fetcher = options.fetcher ?? (typeof fetch === 'function' ? fetch : undefined)
      if (!fetcher) return null

      const effectiveTimeoutMs = timeoutMs ?? defaultTimeoutMs
      let result: unknown
      try {
        const response = await fetcher(`${apiHost}/flags?v=2`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'user-agent': 'posthog-node/mikka-runtime-config',
          },
          body: JSON.stringify({
            api_key: token,
            distinct_id: distinctId,
            flag_keys_to_evaluate: flags,
            person_properties: { deployment: environment },
          }),
          // Never follow a redirect with the project token.
          cache: 'no-store',
          redirect: 'manual',
          signal: AbortSignal.timeout(effectiveTimeoutMs),
        })
        if (!response.ok) return null
        result = await response.json()
      } catch {
        return null
      }

      if (!isRecord(result)) return null
      if (result.errorsWhileComputingFlags !== false) return null
      if (Array.isArray(result.quotaLimited) && result.quotaLimited.includes('feature_flags')) return null

      const { flags: flagsRecord, flagPayloads } = result
      if (flagsRecord !== undefined && !isRecord(flagsRecord)) return null
      if (flagPayloads !== undefined && !isRecord(flagPayloads)) return null
      if (!flagsRecord && !flagPayloads) return null

      const payloads: Record<string, unknown> = {}
      for (const flag of flags) {
        const entry = flagsRecord?.[flag]
        const flagEntry = isRecord(entry) ? entry : undefined
        if (flagEntry?.enabled === false) continue

        const metadata = flagEntry?.metadata
        let rawPayload = isRecord(metadata) && Object.hasOwn(metadata, 'payload') ? metadata.payload : undefined
        if (rawPayload === undefined && flagPayloads && Object.hasOwn(flagPayloads, flag)) {
          rawPayload = flagPayloads[flag]
        }

        if (rawPayload === undefined) continue
        const decoded = parseRuntimeConfigJson(rawPayload)
        if (decoded.ok) payloads[flag] = decoded.value
      }

      return payloads
    },
  }
}
