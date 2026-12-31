import 'server-only'
import type { Pool } from 'pg'
import type { ModelCandidateSnapshot } from './model-order'
import { hostedBillingScope } from './abuse/context'
import { PaidResourceError, type PaidResourceCode } from './abuse/policy'

/**
 * Whether Mikka 默认 would be refused for points in this workspace right now:
 * its own balance, then each member's shared one (withSharedCredits), read
 * without reserving anything. The refusal code, or null when it would run.
 */
export async function hostedPointsRefusal(workspaceId: string, check?: (payer: string) => Promise<unknown>): Promise<PaidResourceCode | null> {
  const [{ withSharedCredits }, admission] = await Promise.all([import('./credit-shares'), check ? null : import('./abuse/runtime')])
  try {
    await withSharedCredits(workspaceId, check ?? admission!.canUseMikkaPaid)
    return null
  } catch (error) {
    if (error instanceof PaidResourceError) return error.code
    throw error
  }
}

/** Initial key for an unconfigured Bot with no subscription picker rows.
 * Respect the user's order and a pending subscription check. This function
 * is never consulted to replace a selected account or exhausted credits. */
export async function initialBotKey(pool: Pool, scope: { ownerId: string; workspaceId: string }, cached: ModelCandidateSnapshot = {}) {
  const [{ orderCandidates, readOrder, credentialStates }, { usableApiKeys }, { apiKeyChatBaseUrl }] = await Promise.all([
    import('./model-order'), import('./model-api-keys'), import('./model-api-key-providers'),
  ])
  const candidates = await orderCandidates(pool, scope, cached)
  const { entries } = await readOrder(pool, scope, candidates)
  if (!entries.length) return null
  const states = await credentialStates(pool, scope, entries, candidates, undefined, { probe: false })
  const keys = new Map((cached.keys ?? await usableApiKeys(pool, scope.ownerId, scope.workspaceId)).map(key => [key.id, key]))
  for (const entry of entries) {
    const credential = states.get(entry.id)?.credential
    if (credential && !credential.usable && credential.reason === 'checking') return null
    if (!credential?.usable) continue
    if (entry.source.kind !== 'api_key') return null
    const key = keys.get(entry.source.keyId)
    if (key && apiKeyChatBaseUrl(key) && key.models.includes(entry.model)) return { keyId: key.id, model: entry.model }
  }
  return null
}

/**
 * The points Mikka 默认 can spend in this workspace now, as the model menu
 * shows them: its own balance and each balance a member shared with it
 * (sharedCreditWorkspaces), counting only those that would admit a call. Never
 * another workspace's points the person merely has.
 */
export async function hostedPointsHere(workspaceId: string): Promise<{ points: number; refusal?: PaidResourceCode }> {
  const [{ sharedCreditWorkspaces, EMPTY_BALANCE }, { canUseMikkaPaid }, { balancePoints }] = await Promise.all([
    import('./credit-shares'), import('./abuse/runtime'), import('./billing/hosted-usage'),
  ])
  let points = 0
  const account = await (await import('./billing/organization-account')).resolvePlatformBillingAccount(workspaceId)
  const payers = [account.accountWorkspaceId, ...account.organizationId ? [] : await sharedCreditWorkspaces(workspaceId)]
  for (const payer of payers) {
    try {
      const balance = await hostedBillingScope.run({
        ...hostedBillingScope.getStore(), workspaceId, billingAccountWorkspaceId: payer, billingOrganizationId: account.organizationId,
      }, () => canUseMikkaPaid(payer))
      points += balancePoints(balance)
    } catch (error) {
      if (!(error instanceof PaidResourceError)) throw error
      // As in withSharedCredits, a budget or authorization refusal blocks
      // later payers. A previously usable payer can still fund this model.
      if (!EMPTY_BALANCE.has(error.code)) return points > 0 ? { points } : { points, refusal: error.code }
    }
  }
  return { points }
}
