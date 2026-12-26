/**
 * T2 — Typed public/client environment boundary.
 *
 * The public name map and legacy fallbacks are shared through lib/public-env.mjs.
 *
 * Browser bundles inline literal `process.env.<NAME>` references configured in
 * `apps/frontend/vite.config.mjs` and `apps/api/nitro.config.ts`. Keeping those
 * literal reads inside `lib/env/public.ts` satisfies both bundler inlining and
 * G1 (`no-raw-process-env`) across the rest of the codebase.
 */
import { z } from 'zod'
import {
  DEFAULT_POSTHOG_API_HOST,
  LEGACY_PUBLIC_ENV,
  normalizedPublicUrl,
  publicEnv,
  type Environment,
  type PublicEnvName,
} from '../public-env.mjs'
import { runtimeEnv } from './runtime.mjs'

declare const process: { env: Environment }

export {
  LEGACY_PUBLIC_ENV,
  publicEnv,
  type Environment,
}

const optionalHttpUrl = z.preprocess(
  value => normalizedPublicUrl(value) || undefined,
  z.url({ protocol: /^https?$/ }).optional(),
)

export { DEFAULT_POSTHOG_API_HOST }
export const DEFAULT_POSTHOG_UI_HOST = 'https://us.posthog.com'

function inlinedOrRuntime(inlined: string | undefined, name: PublicEnvName, env?: Environment): string | undefined {
  if (env !== undefined) return publicEnv(name, env)
  return inlined || publicEnv(name, runtimeEnv())
}

export function getPublicBasePath(env?: Environment): string {
  if (env !== undefined) return env.MIKKA_BASE_PATH ?? ''
  return process.env.MIKKA_BASE_PATH ?? ''
}

export function getPublicBuild(env?: Environment): string {
  return inlinedOrRuntime(process.env.MIKKA_PUBLIC_BUILD, 'MIKKA_PUBLIC_BUILD', env) ?? ''
}

export function getPublicDeploymentId(env?: Environment): string {
  if (env !== undefined) return env.MIKKA_DEPLOYMENT_ID ?? ''
  return process.env.MIKKA_DEPLOYMENT_ID ?? ''
}

export function getPublicUiOverlaySha(env?: Environment): string {
  if (env !== undefined) return env.MIKKA_UI_OVERLAY_SHA ?? ''
  return process.env.MIKKA_UI_OVERLAY_SHA ?? ''
}

export function getTestBuildSha(env?: Environment): string {
  if (env !== undefined) return env.MIKKA_TEST_BUILD_SHA ?? ''
  return process.env.MIKKA_TEST_BUILD_SHA ?? ''
}

export function getPublicPosthogKey(env?: Environment): string {
  return inlinedOrRuntime(process.env.MIKKA_PUBLIC_POSTHOG_KEY, 'MIKKA_PUBLIC_POSTHOG_KEY', env) ?? ''
}

export function getPublicPosthogHost(env?: Environment): string {
  const raw = inlinedOrRuntime(process.env.POSTHOG_HOST, 'POSTHOG_HOST', env)
  const parsed = optionalHttpUrl.safeParse(raw)
  return parsed.success && parsed.data ? parsed.data : DEFAULT_POSTHOG_API_HOST
}

export function getNodeEnv(env?: Environment): string | undefined {
  if (env !== undefined) return env.NODE_ENV
  return process.env.NODE_ENV
}

export function isProductionEnv(env?: Environment): boolean {
  return getNodeEnv(env) === 'production'
}

export function isDevelopmentEnv(env?: Environment): boolean {
  return getNodeEnv(env) === 'development'
}

