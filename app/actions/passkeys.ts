'use server'

import { isAPIError } from '@better-auth/core/utils/is-api-error'
import { z } from 'zod'
import { auth } from '@/lib/auth'
import { GovernanceError } from '@/lib/governance/errors'
import type { ActionErrorCode, ActionResult } from '@/lib/action-result'
import { headers } from '@/lib/server-runtime/headers'
import { listUserPasskeys } from '@/lib/account/passkeys'
import type { PasskeySummary } from '@/lib/account/passkeys-contract'

export type PasskeyActionErrorCode = ActionErrorCode | 'twoFactorRequired' | 'passkeyNotFound'
export type PasskeyActionResult<T> = ActionResult<T, PasskeyActionErrorCode>

export async function listPasskeys(): Promise<PasskeyActionResult<{ passkeys: PasskeySummary[] }>> {
  try {
    const session = await auth.api.getSession({ headers: await headers(), query: { disableCookieCache: true } })
    if (!session?.user || !session.session) return { error: 'authRequired' }
    return { passkeys: await listUserPasskeys(session.user.id) }
  } catch (error) {
    if (isAPIError(error) && error.statusCode === 403) return { error: 'twoFactorRequired' }
    if (error instanceof GovernanceError && error.detail === 'not_found') return { error: 'passkeyNotFound' }
    if (error instanceof z.ZodError) return { error: 'validationGeneric' }
    throw error
  }
}
