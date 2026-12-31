'use server'
import { requireUser } from '@/lib/issue-access'
import { cookies } from '@/lib/server-runtime/headers'
import { createLinearAuthorizationUrl, disconnectLinear, stateCookieOptions, LINEAR_OAUTH_STATE_COOKIE } from '@/lib/linear-sync/oauth'

export async function startLinearOAuth() {
  const user = await requireUser()
  const authorization = await createLinearAuthorizationUrl(user.id)
  ;(await cookies()).set(LINEAR_OAUTH_STATE_COOKIE, authorization.state, stateCookieOptions(600))
  return { url: authorization.url, authAttemptId: authorization.authAttemptId }
}

export async function disconnectLinearAccount() {
  const user = await requireUser()
  await disconnectLinear(user.id)
  return { success: true as const }
}
