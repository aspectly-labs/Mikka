import { z } from "zod"

export const AUTH_PROVIDERS = ["github", "google"] as const
export const authProvider = z.enum(AUTH_PROVIDERS)
export type AuthProvider = z.infer<typeof authProvider>

/**
 * Deep-link scheme of the phone app (`mobile-next/apps/mobile/app.config.ts`'s `scheme` in mikka-hosted-ui). The
 * phone has one scheme and no dev flavor: a development build deep-links back
 * through `mikka://` too, and Expo Go — development only — owns `exp://`
 * instead (ADR 0032).
 */
export const MOBILE_SCHEME = "mikka"
/** Expo Go's scheme; the server trusts it in development only. */
export const EXPO_GO_SCHEME = "exp"

/**
 * Origins the server trusts for the phone. `mikka://` carries no authority
 * and no path, so it matches whatever host and path the app deep-links back
 * to (`mikka://<metro host>/`, or `mikka://` in a release build).
 */
export function mobileTrustedOrigins(options: { isDev: boolean }): string[] {
  return [
    `${MOBILE_SCHEME}://`,
    ...(options.isDev ? [`${EXPO_GO_SCHEME}://`] : []),
  ]
}

/** Better Auth's session cookie; the Expo client stores it, the bearer plugin reads it. */
export const SESSION_COOKIE_NAME = "better-auth.session_token"

/**
 * The phone signs in through Better Auth's Expo plugin, which keeps the
 * session as a cookie in the Keychain (ADR 0032) rather than handing out a
 * token. The server's bearer plugin accepts that cookie's signed value
 * (`<token>.<signature>`, verified with `BETTER_AUTH_SECRET`) as
 * `Authorization: Bearer`, so the phone calls `/v1/me` and `/api/auth/token`
 * the same way the daemon does and no second token type exists.
 *
 * Takes the cookie string the plugin's `getCookie()` returns
 * (`name=value; name=value`) and returns the session's value, or null when
 * there is no session in it (signed out, or only cached session data).
 */
export function sessionTokenFromCookie(
  cookie: string | null | undefined
): string | null {
  if (!cookie) return null
  for (const part of cookie.split(";")) {
    const separator = part.indexOf("=")
    if (separator === -1) continue
    const name = part.slice(0, separator).trim()
    // Production cookies carry Better Auth's `__Secure-` prefix.
    if (
      name !== SESSION_COOKIE_NAME &&
      name !== `__Secure-${SESSION_COOKIE_NAME}`
    )
      continue
    const value = part.slice(separator + 1).trim()
    return value === "" ? null : value
  }
  return null
}

/** Better Auth's mount point on the API server. */
export const AUTH_BASE_PATH = "/api/auth"

/** OAuth client id the daemon sends to the device-authorization plugin. */
export const DAEMON_CLIENT_ID = "mikka-daemon"

export const sessionUser = z.object({
  id: z.uuid(),
  email: z.string(),
  name: z.string(),
  image: z.string().nullable(),
})
export type SessionUser = z.infer<typeof sessionUser>

/** A short-lived JWT for zero-cache and the relay. */
export const accessToken = z.object({
  token: z.string().min(1),
  /** Expiry, ms since epoch (from the JWT's `exp`). */
  expiresAt: z.number().int(),
})
export type AccessToken = z.infer<typeof accessToken>
