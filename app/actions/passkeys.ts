'use server'

import { isAPIError } from '@better-auth/core/utils/is-api-error'
import { auth } from '@/lib/auth'
import type { ActionResult } from '@/lib/action-result'
import { headers } from '@/lib/server-runtime/headers'
import { listUserPasskeys } from '@/lib/account/passkeys'
import type { PasskeySummary } from '@/lib/account/passkeys-contract'

type PasskeyList = ActionResult<{ passkeys: PasskeySummary[] }, 'authRequired' | 'twoFactorRequired'>

export async function listPasskeys(): Promise<PasskeyList> {
  try {
    const session = await auth.api.getSession({ headers: await headers(), query: { disableCookieCache: true } })
    if (!session?.user || !session.session) return { error: 'authRequired' }
    return { passkeys: await listUserPasskeys(session.user.id) }
  } catch (error) {
    if (isAPIError(error) && error.statusCode === 403) return { error: 'twoFactorRequired' }
    throw error
  }
}
