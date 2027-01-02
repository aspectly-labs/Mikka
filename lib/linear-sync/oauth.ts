import 'server-only'
import { randomBytes, createHash } from 'node:crypto'
import { and, eq, gt, lt } from 'drizzle-orm'
import { db } from '@/lib/db'
import { linearConnections, linearOAuthStates, linearTeamSyncs } from '@/lib/db/schema'
import { ownerIntegrationSettingsChanged, ownerLinearAuthChanged, ownerWorkspaceSettingsChanged } from '@/lib/live/lists'
import { authBaseURL } from '@/lib/auth'
import { withBasePath } from '@/lib/base-path'
import { LOCALHOST_HOSTNAME } from '@/lib/env/hosts'
import { readEnv } from '@/lib/env/server'
import { hashValue, seal, unseal } from './crypto'
import { linearIdentity } from './client'
import { bestEffortCleanup, drainResponseBody } from '../primitives/cleanup'
import { linearAuthAttemptId } from './oauth-completion'
import { oauthCredentials, postToken } from './tokens'
export const LINEAR_OAUTH_STATE_COOKIE = 'linear-oauth-state'
const LINEAR_OAUTH_CALLBACK_PATH = withBasePath('/api/integrations/linear/callback')

export function stateCookieOptions(maxAge: number) {
  return { httpOnly: true, sameSite: 'lax' as const, secure: true, path: LINEAR_OAUTH_CALLBACK_PATH, maxAge }
}

function linearRedirectUrl() {
  const fallback = readEnv('VERCEL_ENV') === 'preview'
    ? ''
    : authBaseURL ? new URL(LINEAR_OAUTH_CALLBACK_PATH, authBaseURL).toString() : ''
  const value = readEnv('LINEAR_REDIRECT_URL') ?? fallback
  if (!value) throw new Error('Linear OAuth is not configured')
  const url = new URL(value)
  if (url.protocol !== 'https:' && url.hostname !== LOCALHOST_HOSTNAME) throw new Error('Linear redirect URL must use HTTPS')
  return url.toString()
}
export async function createLinearAuthorizationUrl(userId: string) {
  const { clientId } = oauthCredentials()
  const redirectUri = linearRedirectUrl()
  const state = randomBytes(32).toString('base64url')
  const authAttemptId = linearAuthAttemptId(state)
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  await db.delete(linearOAuthStates).where(and(eq(linearOAuthStates.userId, userId), lt(linearOAuthStates.expiresAt, new Date())))
  await db.insert(linearOAuthStates).values({ stateHash: hashValue(state), userId, verifier: seal(verifier), expiresAt: new Date(Date.now() + 10 * 60_000) })
  const url = new URL('https://linear.app/oauth/authorize')
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'read',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'consent',
  }).toString()
  return { url: url.toString(), state, authAttemptId }
}

export async function exchangeLinearCode(state: string, code: string, userId: string) {
  const redirectUri = linearRedirectUrl()
  const grant = await db.transaction(async tx => {
    const [row] = await tx.select().from(linearOAuthStates).where(and(eq(linearOAuthStates.stateHash, hashValue(state)), eq(linearOAuthStates.userId, userId), gt(linearOAuthStates.expiresAt, new Date()))).for('update').limit(1)
    if (!row || row.expiresAt <= new Date()) throw new Error('Linear OAuth state is invalid or expired')
    // Clear the matched grant and any superseded pending grants for this user so
    // clicking Re-authorize twice never leaves stale rows keeping pendingReauth=true.
    await tx.delete(linearOAuthStates).where(eq(linearOAuthStates.userId, row.userId))
    return { userId: row.userId, verifier: unseal(row.verifier) }
  })
  const token = await postToken(new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: grant.verifier }))
  const identity = await linearIdentity(token.access_token)
  const old = await db.select({ organizationId: linearConnections.organizationId }).from(linearConnections).where(eq(linearConnections.userId, grant.userId)).limit(1)
  const completedAt = new Date()
  const authAttemptId = linearAuthAttemptId(state)
  const reauthorizedAt = completedAt.toISOString()
  await db.transaction(async tx => {
    if (old[0] && old[0].organizationId !== identity.organization.id) {
      await tx.update(linearTeamSyncs).set({ active: false, updatedAt: completedAt }).where(eq(linearTeamSyncs.ownerId, grant.userId))
    }
    await tx.insert(linearConnections).values({
      userId: grant.userId,
      linearUserId: identity.user.id,
      organizationId: identity.organization.id,
      organizationName: identity.organization.name,
      accessToken: seal(token.access_token),
      refreshToken: seal(token.refresh_token),
      expiresAt: new Date(completedAt.getTime() + token.expires_in * 1000),
      authAttemptId,
      reauthorizedAt: completedAt,
      updatedAt: completedAt,
    }).onConflictDoUpdate({
      target: linearConnections.userId,
      set: {
        linearUserId: identity.user.id,
        organizationId: identity.organization.id,
        organizationName: identity.organization.name,
        accessToken: seal(token.access_token),
        refreshToken: seal(token.refresh_token),
        expiresAt: new Date(completedAt.getTime() + token.expires_in * 1000),
        revokedAt: null,
        authAttemptId,
        reauthorizedAt: completedAt,
        updatedAt: completedAt,
      },
    })
    await ownerWorkspaceSettingsChanged(tx, grant.userId)
    await ownerLinearAuthChanged(tx, grant.userId, authAttemptId)
  })
  return { userId: grant.userId, authAttemptId, reauthorizedAt }
}

export async function disconnectLinear(userId: string) {
  const [row] = await db.select({ refreshToken: linearConnections.refreshToken }).from(linearConnections).where(eq(linearConnections.userId, userId)).limit(1)
  if (row) {
    await bestEffortCleanup('linear-sync.oauth.revokeRefreshToken', async () => {
      const { clientId, clientSecret } = oauthCredentials()
      const response = await fetch('https://api.linear.app/oauth/revoke', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, token: unseal(row.refreshToken), token_type_hint: 'refresh_token' }),
        signal: AbortSignal.timeout(5_000),
      })
      await drainResponseBody(response, 'linear-sync.oauth.revokeBody')
    })
  }
  await db.transaction(async tx => {
    await tx.update(linearTeamSyncs).set({ active: false, updatedAt: new Date() }).where(eq(linearTeamSyncs.ownerId, userId))
    await tx.delete(linearOAuthStates).where(eq(linearOAuthStates.userId, userId))
    await tx.delete(linearConnections).where(eq(linearConnections.userId, userId))
    await ownerWorkspaceSettingsChanged(tx, userId)
    await ownerIntegrationSettingsChanged(tx, userId)
  })
}
