import 'server-only'
import type { Pool } from 'pg'
import type { ModelCandidateSnapshot } from './model-order'
import { PaidResourceError } from './abuse/policy'

/** The refusals that mean the workspace has no points to spend, not an outage. */
const NO_POINTS = new Set(['verification_required', 'free_allowance_used', 'points_exhausted', 'usage_budget_exhausted'])

/**
 * Whether Mikka 默认 would be refused for points in this workspace right now:
 * its own balance, then each member's shared one (withSharedCredits), read
 * without reserving anything. The refusal code, or null when it would run.
 */
export async function hostedPointsRefusal(workspaceId: string, check?: (payer: string) => Promise<unknown>): Promise<string | null> {
  const [{ withSharedCredits }, admission] = await Promise.all([import('./credit-shares'), check ? null : import('./abuse/runtime')])
  try {
    await withSharedCredits(workspaceId, check ?? admission!.canUseMikkaPaid)
    return null
  } catch (error) {
    if (error instanceof PaidResourceError && NO_POINTS.has(error.code)) return error.code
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
export async function hostedPointsHere(workspaceId: string): Promise<{ points: number }> {
  const [{ sharedCreditWorkspaces }, { canUseMikkaPaid }, { balancePoints }] = await Promise.all([
    import('./credit-shares'), import('./abuse/runtime'), import('./billing/hosted-usage'),
  ])
  let points = 0
  const account = await (await import('./billing/organization-account')).resolvePlatformBillingAccount(workspaceId)
  const payers = [account.accountWorkspaceId, ...account.organizationId ? [] : await sharedCreditWorkspaces(workspaceId)]
  for (const payer of payers) {
    try {
      const balance = await canUseMikkaPaid(payer)
      points += balancePoints(balance)
    } catch (error) {
      if (!(error instanceof PaidResourceError) || !NO_POINTS.has(error.code)) throw error
    }
  }
  return { points }
}
