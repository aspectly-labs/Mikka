import { meetsMinimumVersion } from '@mikka/protocol/version'
import { getPublicBuild } from './env/public.ts'

/** Inlined at build time (apps/frontend/vite.config.mjs, apps/api/nitro.config.ts); empty without one. */
export const APP_BUILD = getPublicBuild()

/**
 * The oldest desktop app the server still serves (ADR 0011's MIN_CLIENT_VERSION),
 * or null when unset or not a valid version.
 */
export function minDesktopVersion(value: string | undefined): string | null {
  const version = value?.trim()
  if (!version) return null
  try {
    meetsMinimumVersion('0.0.0', version)
    return version
  } catch {
    return null
  }
}

/** True when this desktop build is older than the server's minimum. */
export function desktopBelowMinimum(appVersion: string | undefined, minimum: unknown): boolean {
  if (typeof minimum !== 'string' || !appVersion || minDesktopVersion(minimum) === null) return false
  return !meetsMinimumVersion(appVersion, minimum)
}

