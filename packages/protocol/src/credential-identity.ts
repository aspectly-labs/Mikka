import { boundedJson } from './bounded-json.mjs'

export type EnvMap = Readonly<Record<string, string | undefined>>

export function credentialRuntimeEnvironment(env: EnvMap) {
  if (env.CREDENTIAL_RUNTIME === undefined) return null
  const environment = env.CREDENTIAL_ENVIRONMENT
  if (env.CREDENTIAL_RUNTIME !== 'cloudflare' || typeof environment !== 'string' || !environment) {
    throw new Error('CREDENTIAL_RUNTIME_INVALID')
  }
  return environment
}

/** The container's outbound intercept fixes the signer entrypoint and workload. */
export async function cloudflareCredentialToken(env: EnvMap) {
  if (!credentialRuntimeEnvironment(env)) throw new Error('CREDENTIAL_RUNTIME_INVALID')
  const response = await fetch('https://identity.internal/token', {
    method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error('CREDENTIAL_IDENTITY_UNAVAILABLE')
  }
  const data = await boundedJson(response, 16_384)
  if (!data || typeof data !== 'object' || typeof (data as { token?: unknown }).token !== 'string' || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test((data as { token: string }).token)) {
    throw new Error('CREDENTIAL_IDENTITY_INVALID')
  }
  return (data as { token: string }).token
}
