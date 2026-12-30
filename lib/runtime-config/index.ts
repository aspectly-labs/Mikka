/**
 * T4 — Typed Remote Runtime Config runtime.
 *
 * Reads are synchronous, never throw, and never block on network I/O.
 * Precedence order:
 * 1. Test-only overrides set via `overrideRuntimeConfig` (rejected in
 *    deployments and production builds);
 * 2. Cached remote payload validated against its strict Zod schema,
 *    environment scope, and active `[startAt, endAt)` time window;
 * 3. The definition's schema-validated fallback.
 *
 * Remote refreshes are triggered lazily on reads using the default runtime
 * environment and throttled by `RUNTIME_CONFIG_REFRESH_MS` (no background
 * polling timers).
 */
import type { z } from 'zod'
import { deploymentStage } from '../deployment-stage.mjs'
import { runtimeEnv, type EnvMap } from '@/lib/env'
import {
  createPostHogRuntimeConfigAdapter,
  parseRuntimeConfigJson,
  type RuntimeConfigAdapter,
} from './adapters'
import {
  RUNTIME_CONFIG_DEFINITIONS,
  type RuntimeConfigDefinition,
  type RuntimeConfigEnvironment,
  type RuntimeConfigInput,
  type RuntimeConfigKey,
  type RuntimeConfigValue,
} from './schema'

export * from './schema'
export * from './adapters'

const RUNTIME_CONFIG_REFRESH_MS = 60_000

const OVERRIDES = Symbol.for('mikka.runtimeConfigOverrides')

type OverridesMap = Map<RuntimeConfigKey, unknown>

interface RuntimeConfigState {
  payloads: Record<string, unknown> | null
  at: number | null
  pending: Promise<boolean> | null
  adapter: RuntimeConfigAdapter | null
}

const state: RuntimeConfigState = {
  payloads: null,
  at: null,
  pending: null,
  adapter: null,
}

/**
 * Maps the deployment stage into the three runtime-config target environments
 * (`production`, `preview`, or `local`).
 */
export function runtimeConfigEnvironment(env: EnvMap = runtimeEnv()): RuntimeConfigEnvironment {
  const stage = deploymentStage(env)
  if (stage === 'production' || stage === 'preview') return stage
  return 'local'
}

function resolveRuntimeEnvironmentName(env: EnvMap): RuntimeConfigEnvironment | null {
  try {
    return runtimeConfigEnvironment(env)
  } catch {
    return null
  }
}

function isProductionOrDeploymentEnv(env: EnvMap): boolean {
  if (env.NODE_ENV === 'production') return true
  try {
    return Boolean(deploymentStage(env))
  } catch {
    // Malformed MIKKA_DEPLOYMENT_STAGE fails closed as deployed.
    return true
  }
}

interface EvaluateRuntimeConfigOptions {
  now?: number
  environment?: RuntimeConfigEnvironment | null
  env?: EnvMap
}

/**
 * Pure payload evaluator for any `RuntimeConfigDefinition`.
 * Enforces environment scoping, strict Zod validation, and `[startAt, endAt)`
 * time-window bounds, falling back to `definition.fallback` on any violation.
 */
export function evaluateRuntimeConfigDefinition<TSchema extends z.ZodTypeAny>(
  definition: RuntimeConfigDefinition<TSchema>,
  raw: unknown,
  options: EvaluateRuntimeConfigOptions = {},
): z.infer<TSchema> {
  if (definition.environments) {
    const environment = options.environment !== undefined
      ? options.environment
      : resolveRuntimeEnvironmentName(options.env ?? runtimeEnv())
    if (environment === null || !definition.environments.includes(environment)) {
      return definition.fallback
    }
  }

  if (raw === undefined) return definition.fallback

  const decoded = parseRuntimeConfigJson(raw)
  if (!decoded.ok) return definition.fallback

  const parsed = definition.schema.safeParse(decoded.value)
  if (!parsed.success) return definition.fallback

  const value = parsed.data
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const timed = value as { startAt?: unknown; endAt?: unknown }
    if (timed.startAt !== undefined || timed.endAt !== undefined) {
      const now = options.now ?? Date.now()
      const start = typeof timed.startAt === 'string' ? Date.parse(timed.startAt) : -Infinity
      const end = typeof timed.endAt === 'string' ? Date.parse(timed.endAt) : Infinity
      // Invalid timestamps and empty or inverted windows cannot contain now.
      if (!Number.isFinite(now) || !(start <= now && now < end)) return definition.fallback
    }
  }

  return value
}

/** Evaluates a raw payload for a registered runtime-config key. */
export function evaluateRuntimeConfigPayload<K extends RuntimeConfigKey>(
  key: K,
  raw: unknown,
  options: EvaluateRuntimeConfigOptions = {},
): RuntimeConfigValue<K> {
  const definition: RuntimeConfigDefinition<z.ZodTypeAny> = RUNTIME_CONFIG_DEFINITIONS[key]
  return evaluateRuntimeConfigDefinition(definition, raw, options) as RuntimeConfigValue<K>
}

function testOverrides(): OverridesMap | undefined {
  return (globalThis as { [OVERRIDES]?: OverridesMap })[OVERRIDES]
}

function assertTestOnlyOverrides(env: EnvMap = runtimeEnv()): void {
  const liveEnv = runtimeEnv()
  if (isProductionOrDeploymentEnv(liveEnv) || (env !== liveEnv && isProductionOrDeploymentEnv(env))) {
    throw new Error('overrideRuntimeConfig is for tests only')
  }
}

/**
 * Tests only: sets a typed runtime-config override (`undefined` clears it)
 * ahead of remote payloads. Throws in deployments and production builds;
 * only test files may import it (`runtime-config.test.ts` checks both).
 */
export function overrideRuntimeConfig<K extends RuntimeConfigKey>(
  key: K,
  value: RuntimeConfigInput<K> | undefined,
  env: EnvMap = runtimeEnv(),
): void {
  assertTestOnlyOverrides(env)
  const holder = globalThis as { [OVERRIDES]?: OverridesMap }
  const map = holder[OVERRIDES] ??= new Map<RuntimeConfigKey, unknown>()
  if (value === undefined) {
    map.delete(key)
    return
  }
  const parsed = RUNTIME_CONFIG_DEFINITIONS[key].schema.parse(value)
  map.set(key, parsed)
}

/** Tests only: clears all runtime-config overrides. */
export function clearRuntimeConfigOverrides(env: EnvMap = runtimeEnv()): void {
  assertTestOnlyOverrides(env)
  testOverrides()?.clear()
}

/** Lazy reads and async callers share the same request and retry window. */
function refreshIfDue(env: EnvMap, now: number, environment = resolveRuntimeEnvironmentName(env)): boolean | Promise<boolean> {
  if (state.pending) return state.pending
  if (!Number.isFinite(now)) return false
  if (environment === null || (state.at !== null && Math.abs(now - state.at) < RUNTIME_CONFIG_REFRESH_MS)) {
    return state.payloads !== null
  }

  const adapter = state.adapter ?? createPostHogRuntimeConfigAdapter(env)
  if (!adapter) return state.payloads !== null
  const flags = Object.values(RUNTIME_CONFIG_DEFINITIONS).map(definition => definition.flag)
  state.at = state.at === null ? now : Math.max(state.at, now)

  // Register before invoking the adapter. A reset detaches this request from
  // both the cache and any subsequent load, even if the response arrives late.
  const work: Promise<boolean> = Promise.resolve()
    .then(() => adapter.fetchPayloads({ flags, environment }))
    .then(payloads => {
      if (!payloads || state.pending !== work) return false
      state.payloads = { ...payloads }
      return true
    })
    .catch(() => false)
    .finally(() => {
      if (state.pending === work) state.pending = null
    })
  state.pending = work
  return work
}

export interface GetRuntimeConfigOptions {
  env?: EnvMap
  now?: number
}

/**
 * Reads the current typed value for `key`. Synchronous, never throws, never
 * waits. Triggers a throttled background refresh when reading with the default
 * runtime environment.
 */
export function getRuntimeConfig<K extends RuntimeConfigKey>(
  key: K,
  options: GetRuntimeConfigOptions = {},
): RuntimeConfigValue<K> {
  const definition = RUNTIME_CONFIG_DEFINITIONS[key]
  const defaultEnv = runtimeEnv()
  const env = options.env ?? defaultEnv
  const now = options.now ?? Date.now()
  const environment = resolveRuntimeEnvironmentName(env)
  if (env === defaultEnv) void refreshIfDue(env, now, environment)

  const allowOverrides = !isProductionOrDeploymentEnv(defaultEnv)
    && (env === defaultEnv || !isProductionOrDeploymentEnv(env))
  if (allowOverrides) {
    const overrides = testOverrides()
    if (overrides?.has(key)) {
      return evaluateRuntimeConfigPayload(key, overrides.get(key), { now, environment })
    }
  }

  const raw = state.payloads && Object.hasOwn(state.payloads, definition.flag) ? state.payloads[definition.flag] : undefined
  return evaluateRuntimeConfigPayload(key, raw, { now, environment })
}

/** Async entrypoints can await a cold load or join a refresh started by a synchronous read. */
export async function ensureRuntimeConfigLoaded(options: GetRuntimeConfigOptions = {}): Promise<boolean> {
  return refreshIfDue(options.env ?? runtimeEnv(), options.now ?? Date.now())
}

/** Installs or clears a custom runtime-config adapter (e.g. KV/DB or composite). */
export function setRuntimeConfigAdapter(adapter: RuntimeConfigAdapter | null): void {
  state.adapter = adapter
}

/** Resets cached remote payloads, refresh throttling, and custom adapter state. */
export function resetRuntimeConfig(): void {
  state.payloads = null
  state.at = null
  state.pending = null
  state.adapter = null
}
