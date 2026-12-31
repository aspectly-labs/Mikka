import { createHash } from 'node:crypto'
import { z } from 'zod'
import { readEnv } from '@/lib/env/server'

export interface LinearAuthCompletion {
  authAttemptId: string
  reauthorizedAt: string
}

export const linearAuthAttemptParam = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/)

const MAX_COMPLETION_ENTRIES = 4_096
const completions = new Map<string, LinearAuthCompletion>()

/**
 * Deterministic opaque nonce derived from the OAuth state value.
 * Safe to return to the initiating user's client to correlate re-auth completion
 * without ever exposing the raw OAuth state cookie or PKCE verifier.
 */
export function linearAuthAttemptId(state: string): string {
  return createHash('sha256').update(`linear-oauth-attempt:${state}`).digest('base64url').slice(0, 32)
}

export function recordLinearAuthCompletion(userId: string, completion: LinearAuthCompletion): void {
  completions.delete(userId)
  completions.set(userId, completion)
  while (completions.size > MAX_COMPLETION_ENTRIES) {
    const oldest = completions.keys().next().value
    if (oldest === undefined) break
    completions.delete(oldest)
  }
}

export function readLinearAuthCompletion(userId: string): LinearAuthCompletion | null {
  return completions.get(userId) ?? null
}

export function clearLinearAuthCompletion(userId: string): void {
  completions.delete(userId)
}

export function hasLinearOAuthConfig(): boolean {
  return Boolean(
    readEnv('LINEAR_CLIENT_ID')
    && readEnv('LINEAR_CLIENT_SECRET')
    && readEnv('LINEAR_TOKEN_ENCRYPTION_KEY'),
  )
}
