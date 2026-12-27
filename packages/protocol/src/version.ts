// Installed clients negotiate the hosted API floor separately from the
// application version used by desktop discovery and daemon updates.
import { coerce, gte, valid } from "semver"
import { z } from "zod"
import {
  CLIENT_VERSION_HEADER as clientVersionHeader,
  UPDATE_REQUIRED_STATUS as updateRequiredStatus,
} from './version-constants.mjs'

export const CLIENT_VERSION_HEADER = clientVersionHeader

/** Hosted wire compatibility is independent of app/store versions (an iOS OTA
 * does not change its native version). Floor zero admits released clients that
 * predate this header. Raise it only after every client has shipped the reader
 * for the next shape; see decision 2026-11-20-1300. */
export const HOSTED_API_VERSION = 1
export const HOSTED_API_FLOOR = 0
export const HOSTED_API_VERSION_HEADER = 'x-mikka-api-version'
export const HOSTED_API_HEADERS = { [HOSTED_API_VERSION_HEADER]: String(HOSTED_API_VERSION) } as const

/** Set only by the desktop's main process, on a 401 it hands back after the
 * session endpoint confirmed the login still holds: the server refused that one
 * operation and the session did not expire. Main strips it from every server
 * response, so the renderer never sees one the server chose. */
export const DESKTOP_SESSION_ACTIVE_HEADER = 'x-mikka-session-active'

/** Installed clients identify the caller kind separately from the API version. */
export const CLIENT_KIND_HEADER = "x-mikka-client"
const LEGACY_MOBILE_KIND_HEADER = 'x-mikka-client-kind'
const INSTALLED_CLIENT_KINDS = new Set(['desktop', 'mobile', 'daemon', 'cli'])

/** HTTP status for "update required" (426 Upgrade Required). */
export const UPDATE_REQUIRED_STATUS = updateRequiredStatus

const hostedUpgrade = z.object({
  error: z.literal("update_required"),
  minVersion: z.string(),
  message: z.string(),
  minApiVersion: z.number().int().nonnegative(),
  cause: z.object({
    code: z.enum(['api_version_missing', 'api_version_invalid', 'api_version_below_floor']),
    version: z.number().int().nonnegative().nullable(),
    minimum: z.number().int().nonnegative(),
  }),
})
export type HostedApiUpgrade = z.infer<typeof hostedUpgrade>

/** Retain only public, typed cause data from an upgrade refusal. */
export function hostedApiUpgrade(value: unknown): HostedApiUpgrade | null {
  return hostedUpgrade.safeParse(value).data ?? null
}

/** Headers identify a compatibility contract, never an authenticated actor.
 * Ordinary browser/API integrations keep their existing unversioned contract.
 * Legacy mobile telemetry identifies the installed app until it sends the
 * shared client header; legacy daemons already send CLIENT_VERSION_HEADER. */
export function hostedApiUpgradeRequired(headers: Headers, minimum = HOSTED_API_FLOOR): HostedApiUpgrade | null {
  if (!Number.isSafeInteger(minimum) || minimum < 0) throw new RangeError('Invalid hosted API floor')
  const value = headers.get(HOSTED_API_VERSION_HEADER)
  const installed = value !== null || headers.has(CLIENT_VERSION_HEADER)
    || INSTALLED_CLIENT_KINDS.has(headers.get(CLIENT_KIND_HEADER) ?? '')
    || headers.get(LEGACY_MOBILE_KIND_HEADER) === 'mobile'
  if (!installed) return null
  const parsed = value === null ? 0 : /^(0|[1-9]\d*)$/.test(value) ? Number(value) : NaN
  const version = Number.isSafeInteger(parsed) ? parsed : null
  if (version !== null && version >= minimum) return null
  return {
    error: 'update_required', minVersion: String(minimum), minApiVersion: minimum,
    message: 'Update Mikka before continuing.',
    cause: { code: value === null ? 'api_version_missing' : version === null ? 'api_version_invalid' : 'api_version_below_floor', version, minimum },
  }
}

/**
 * True when `version` is valid semver at or above `minimum`. Pre-release and
 * build suffixes are ignored, so 1.0.0-beta.1 counts as 1.0.0.
 */
export function meetsMinimumVersion(
  version: string | null | undefined,
  minimum: string
): boolean {
  if (!valid(minimum)) throw new Error(`invalid minimum version: ${minimum}`)
  if (!version || !valid(version.trim())) return false
  return gte(coerce(version.trim()) ?? "0.0.0", minimum)
}
