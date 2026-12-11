/**
 * Public configuration names, read on the server, in build scripts and by the
 * bundler configurations that inline them for the browser.
 *
 * The retired framework's NEXT_PUBLIC_* prefix is being renamed in two phases
 * (docs/operations/public-env-rename.md). Phase 1: every reader takes the new
 * name first and falls back to the legacy one, so a deployment keeps working
 * while its configuration still carries the old names.
 *
 * One rule everywhere: an empty value counts as unset. An empty new name
 * falls back to the legacy name, and an empty legacy name to the default, the
 * same as the Cloudflare API ingress, which drops empty bindings
 * (cloudflare/api/ingress/environment.mjs). To turn a setting off during
 * phase 1, unset both names.
 *
 * Browser code cannot look a name up at run time: Vite and Nitro replace the
 * literal `process.env.<NEW_NAME>` (apps/frontend/vite.config.mjs,
 * apps/api/nitro.config.ts), and they take that value from publicEnv().
 */

import {
  LEGACY_PUBLIC_ENV,
  legacyPublicName,
  withLegacyPublicDefines,
  withLegacyPublicNames,
} from '@mikka/protocol/public-env-names'
import { runtimeEnv } from './env/runtime.mjs'

export {
  LEGACY_PUBLIC_ENV,
  legacyPublicName,
  withLegacyPublicDefines,
  withLegacyPublicNames,
}

/** @typedef {keyof typeof LEGACY_PUBLIC_ENV} PublicEnvName */
/** @typedef {Readonly<Record<string, string | undefined>>} Environment */

/** @returns {Environment} */
function runtimeEnvironment() {
  return runtimeEnv()
}

/**
 * A public setting: the new name when it is non-empty, otherwise its legacy
 * NEXT_PUBLIC_* name when that is non-empty, otherwise `fallback`.
 * @template {string | undefined} [F=undefined]
 * @param {PublicEnvName} name
 * @param {Environment} [env]
 * @param {F} [fallback]
 * @returns {string | F}
 */
export function publicEnv(name, env = runtimeEnvironment(), fallback) {
  const current = env[name]
  if (current) return current
  const legacy = legacyPublicName(name)
  const previous = legacy === undefined ? undefined : env[legacy]
  return previous ? previous : /** @type {F} */ (fallback)
}

/** PostHog's US ingestion host, the web's and the desktop's default (Mikka Cloud's project is in the US region). */
export const DEFAULT_POSTHOG_API_HOST = 'https://us.i.posthog.com'

/**
 * A public URL setting as every reader takes it (lib/env/public.ts and the
 * desktop build): trimmed and without trailing slashes, `''` when unset.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizedPublicUrl(value) {
  return typeof value === 'string' ? value.trim().replace(/\/+$/, '') : ''
}
