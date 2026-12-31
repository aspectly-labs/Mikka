import 'server-only'
import { PostHog } from 'posthog-node'
import { CLIENT_FLAG_KEYS, gatedFeatureEnabled, isTaskProviderFlagVariant, localFlagOverride, productionFlagDefault, taskProviderFlag, type FlagKey, type TaskProviderFlagVariant } from '@/lib/feature-flags'
import { posthogConfig } from '@/lib/posthog-config'
import { registerTelemetryFlush } from '@/lib/tracing/flush'
import { safeErrorAttributes } from '@mikka/protocol/tracing'
import { readEnv } from '@/lib/env/server'
import { isCloudEdition } from '@/lib/edition'

// PostHog on the server, for per-person flags and LLM usage. It uses the same
// project as the browser (MIKKA_PUBLIC_POSTHOG_KEY) and the same distinct id,
// the Mikka user id (components/posthog-analytics.tsx). POSTHOG_SECRET_KEY, a
// project secret or personal API key, lets flags be evaluated locally from
// polled definitions. Remote-only projects can request all missing client
// flags in a single call. Without a project the shipped defaults apply.

/** How long a person's flag value is reused before PostHog is asked again. */
export const FLAG_CACHE_MS = 5 * 60_000
const FLAG_TIMEOUT_MS = 2_000
const CACHE_MAX = 5_000

/** The part of the PostHog client this module uses, so tests can pass a fake. */
export interface ServerPostHog extends Pick<PostHog, 'getFeatureFlag' | 'getAllFlags'> {
  capture(message: { distinctId: string; event: string; properties?: Record<string, unknown>; timestamp?: Date }): void
  flush(): Promise<void>
}

type FlagOptions = { posthog?: Pick<ServerPostHog, 'getFeatureFlag'> | null; timeoutMs?: number }

let client: ServerPostHog | null | undefined
let localEvaluation = false

export function serverPostHog(): ServerPostHog | null {
  if (!isCloudEdition()) return null
  if (client !== undefined) return client
  const secretKey = readEnv('POSTHOG_SECRET_KEY') || undefined
  localEvaluation = Boolean(secretKey)
  client = posthogConfig.token
    ? new PostHog(posthogConfig.token, { host: posthogConfig.apiHost, secretKey, featureFlagsPollingInterval: FLAG_CACHE_MS,
      featureFlagsRequestTimeoutMs: FLAG_TIMEOUT_MS, featureFlagsRequestMaxRetries: 0,
      flushAt: 20, maxQueueSize: 512, flushInterval: 10_000, requestTimeout: 5_000, fetchRetryCount: 0, disableGeoip: true })
    : null
  if (client) {
    const initialized = client
    registerTelemetryFlush(() => initialized.flush())
  }
  return client
}

const flagCache = new Map<string, { enabled: boolean; at: number }>()

function cachedFlag(key: FlagKey, userId: string, now: number) {
  const local = localFlagOverride(key)
  if (typeof local === 'boolean') return local
  const cached = flagCache.get(`${isCloudEdition()}|${key}|${userId}`)
  if (cached && now - cached.at < FLAG_CACHE_MS) return cached.enabled
}

function cacheFlag(key: FlagKey, userId: string, now: number, value: boolean | string | undefined) {
  const enabled = gatedFeatureEnabled(value)
  if (flagCache.size >= CACHE_MAX) flagCache.clear()
  flagCache.set(`${isCloudEdition()}|${key}|${userId}`, { enabled, at: now })
  return enabled
}

async function readFlag<T>(read: () => Promise<T>, timeoutMs = FLAG_TIMEOUT_MS): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      read(),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), timeoutMs) }),
    ])
  } catch (error) {
    console.error('PostHog flag check failed', safeErrorAttributes(error))
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

async function loadFlag(key: FlagKey, userId: string, now: number, { posthog = serverPostHog(), timeoutMs }: FlagOptions) {
  const value = posthog
    ? await readFlag(() => posthog.getFeatureFlag(key, userId, { sendFeatureFlagEvents: false }), timeoutMs)
    : productionFlagDefault(key)
  return cacheFlag(key, userId, now, value)
}

/** A configured project fails closed. Only installations without one use shipped defaults. */
export async function serverFlagEnabled(key: FlagKey, userId: string, options: FlagOptions & { now?: number } = {}): Promise<boolean> {
  const now = options.now ?? Date.now()
  return cachedFlag(key, userId, now) ?? loadFlag(key, userId, now, options)
}

/** Only the signed-in person's public boolean flags may enter desktop bootstrap. */
export async function serverClientFlags(userId?: string): Promise<Record<string, boolean>> {
  const now = Date.now()
  const flags: Record<string, boolean> = {}
  const missing: FlagKey[] = []
  for (const key of CLIENT_FLAG_KEYS) {
    const value = userId ? cachedFlag(key, userId, now) : false
    flags[key] = value ?? false
    if (value === undefined) missing.push(key)
  }
  if (!userId || !missing.length) return flags

  const posthog = serverPostHog()
  if (posthog && !localEvaluation) {
    const values = await readFlag(() => posthog.getAllFlags(userId, { flagKeys: missing }))
    for (const key of missing) flags[key] = cacheFlag(key, userId, now, values?.[key])
  } else {
    // getAllFlags can omit unknown local definitions without asking the server.
    await Promise.all(missing.map(async key => {
      flags[key] = await loadFlag(key, userId, now, { posthog })
    }))
  }
  return flags
}

/** Admission evaluates the variant for this person and workspace once per new run. */
export async function serverTaskProviderVariant(userId: string, workspaceId: string, options: FlagOptions = {}): Promise<TaskProviderFlagVariant | undefined> {
  const override = localFlagOverride(taskProviderFlag)
  if (isTaskProviderFlagVariant(override)) return override
  const posthog = options.posthog === undefined ? serverPostHog() : options.posthog
  if (!posthog) return undefined
  const value = await readFlag(() => posthog.getFeatureFlag(taskProviderFlag, userId, {
    groups: { workspace: workspaceId }, personProperties: { workspace_id: workspaceId }, sendFeatureFlagEvents: false,
  }), options.timeoutMs)
  return isTaskProviderFlagVariant(value) ? value : undefined
}

/** Forgets cached flag values; for tests. */
export function clearFlagCache() {
  flagCache.clear()
}
