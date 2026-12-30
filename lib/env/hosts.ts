/**
 * T2 — Typed internal, loopback, and service host/origin boundary.
 *
 * Centralizes every loopback address (`127.0.0.1`, `localhost`, `[::1]`),
 * local development default origin, and internal service origin
 * (`https://product.internal`) so G5 (`no-hardcoded-hosts`) holds at `0`
 * everywhere outside `lib/env/**`, fixtures, and tests.
 */
import { runtimeEnv, type EnvMap } from './runtime.mjs'
import {
  DEFAULT_LOCAL_APP_ORIGIN,
  DEFAULT_LOCAL_DEV_ORIGIN,
  DEFAULT_LOCAL_EVE_ORIGIN,
  DEFAULT_LOCAL_SYNTHETIC_ORIGIN,
  GITHUB_REDELIVERY_ORIGIN,
  INTERNAL_PRODUCT_ORIGIN,
  LOCALHOST_HOSTNAME,
  LOOPBACK_HOSTS,
  LOOPBACK_IPV4,
  SANDBOX_RUNTIME_VERSION_URL,
  SANDBOX_VNC_PROBE_URL,
  loopbackUrl,
} from '@mikka/protocol/host-constants'

export {
  DEFAULT_LOCAL_APP_ORIGIN,
  DEFAULT_LOCAL_DEV_ORIGIN,
  DEFAULT_LOCAL_EVE_ORIGIN,
  GITHUB_REDELIVERY_ORIGIN,
  INTERNAL_PRODUCT_ORIGIN,
  LOCALHOST_HOSTNAME,
  LOOPBACK_IPV4,
  SANDBOX_RUNTIME_VERSION_URL,
  SANDBOX_VNC_PROBE_URL,
  loopbackUrl,
}

const LOOPBACK_HOST_SET: ReadonlySet<string> = new Set<string>(LOOPBACK_HOSTS)

const LOCALHOST_SUBDOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.localhost$/
const MAX_HOSTNAME_LENGTH = 253

/** True when `hostname` is an IPv4/IPv6 loopback host or `localhost` (optionally `*.localhost`). */
export function isLoopbackHost(hostname: string, options: { allowSubdomain?: boolean } = {}): boolean {
  const normalized = hostname.trim().toLowerCase()
  if (LOOPBACK_HOST_SET.has(normalized)) return true
  if (
    options.allowSubdomain
    && normalized.length <= MAX_HOSTNAME_LENGTH
    && LOCALHOST_SUBDOMAIN_PATTERN.test(normalized)
  ) {
    return true
  }
  return false
}

/** Resolves the internal product RPC origin (hosted Workers service binding vs local HTTP). */
export function resolveInternalProductOrigin(hosted: boolean, env: EnvMap = runtimeEnv()): string {
  if (hosted) return INTERNAL_PRODUCT_ORIGIN
  return env.MIKKA_APP_ORIGIN?.trim() || env.BETTER_AUTH_URL?.trim() || DEFAULT_LOCAL_APP_ORIGIN
}

/** Resolves the Eve service proxy origin (`MIKKA_EVE_ORIGIN` → `http://127.0.0.1:3002`). */
export function resolveEveProxyOrigin(env: EnvMap = runtimeEnv()): string {
  return env.MIKKA_EVE_ORIGIN?.trim() || DEFAULT_LOCAL_EVE_ORIGIN
}

/** Resolves the Eve agent endpoint URL (`MIKKA_EVE_ORIGIN` → `<appOrigin>/mikka/api/agents`). */
export function resolveEveServerEndpoint(env: EnvMap = runtimeEnv()): string {
  const explicit = env.MIKKA_EVE_ORIGIN?.trim()
  if (explicit) return explicit
  return new URL('/mikka/api/agents', env.BETTER_AUTH_URL?.trim() || DEFAULT_LOCAL_APP_ORIGIN).toString()
}

/** Builds a synthetic loopback `Request` for internal token verification outside an HTTP server. */
export function syntheticLocalRequest(path = '/'): Request {
  return new Request(new URL(path, DEFAULT_LOCAL_SYNTHETIC_ORIGIN))
}

export type HttpTracePeer = 'github' | 'composio' | 'eve' | 'cloud' | 'litellm' | 'other'

/** Closed telemetry labels only; operator/private hosts never leave this boundary. */
export function httpTracePeer(rawOrigin: string | URL, env: EnvMap = runtimeEnv()): HttpTracePeer {
  const origin = URL.parse(rawOrigin)?.origin
  if (!origin) return 'other'
  if (origin === 'https://api.github.com') return 'github'
  if (origin === 'https://backend.composio.dev') return 'composio'
  const configured: readonly [HttpTracePeer, string | undefined][] = [
    ['eve', resolveEveProxyOrigin(env)], ['cloud', env.MIKKA_CLOUD_URL], ['litellm', env.MIKKA_LITELLM_URL],
  ]
  for (const [peer, value] of configured) {
    if (value && URL.parse(value)?.origin === origin) return peer
  }
  return 'other'
}
