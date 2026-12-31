import { createHash } from 'node:crypto'
import { z } from 'zod'
import { readEnv } from '@/lib/env/server'

export const linearAuthAttemptParam = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/)

/**
 * Deterministic opaque nonce derived from the OAuth state value.
 * Persisted on `linear_connections.authAttemptId` on exchange so re-auth
 * completion correlates cleanly across multi-instance replicas and restarts
 * without ever exposing the raw OAuth state cookie or PKCE verifier.
 */
export function linearAuthAttemptId(state: string): string {
  return createHash('sha256').update(`linear-oauth-attempt:${state}`).digest('base64url').slice(0, 32)
}

export function hasLinearOAuthConfig(): boolean {
  return Boolean(
    readEnv('LINEAR_CLIENT_ID')
    && readEnv('LINEAR_CLIENT_SECRET')
    && readEnv('LINEAR_TOKEN_ENCRYPTION_KEY'),
  )
}
