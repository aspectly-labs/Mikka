import 'server-only'
import { PaidResourceError } from '@/lib/abuse/policy'
import { machineLedgerLabel, prepaidMachineMicroUsd, type MachineSize, type E2BMachineSize } from './machine-pricing'
import { executionBillingScope } from '@/lib/billing/execution-scope'
import { runtimeEnv } from '@/lib/env/server'

const FUNDING_REFUSALS = new Set(['verification_required', 'free_allowance_used', 'points_exhausted', 'usage_budget_exhausted', 'billing_authorization_revoked', 'platform_paused', 'billing_scope_missing', 'billing_owner_missing'])

interface MachineChunkIdentity {
  ownerId: string
  workspaceId: string
  operationId: string
  /** 0 for the chunk paid before the machine opens, then 1, 2, … */
  index: number
}

export type CloudflareMachineChunk = MachineChunkIdentity & { provider: 'cloudflare'; size: MachineSize; runId: string }
type E2BMachineChunk = MachineChunkIdentity & { provider: 'e2b'; size: E2BMachineSize; runId: string | null;
  /** From the verified allocation's frozen list price. */
  hourlyMicroUsd: number
}
type MachineChunk = CloudflareMachineChunk | E2BMachineChunk

/** Existing provider namespaces and operation identities must survive upgrades. */
export const machineChunkId = (chunk: Pick<MachineChunk, 'provider' | 'runId' | 'operationId' | 'index'>) =>
  chunk.provider === 'e2b' ? `machine:e2b:${chunk.operationId}:${chunk.index}`
    : `machine:${chunk.runId}:${chunk.operationId}:${chunk.index}`

const loadBillingRuntime = () => Promise.all([
  import('@/lib/db'), import('@/lib/abuse/runtime'), import('@/lib/credit-shares'), import('@/lib/abuse/context'),
])

/** Five minutes on a verified E2B SKU. Its receipt namespace cannot consume
 * a Cloudflare reservation for the same machine or run. */
export async function fundE2BChunk(chunk: E2BMachineChunk): Promise<boolean> {
  const [{ pool }, { hostedUsage }, { withSharedCredits }, { hostedBillingScope }] = await loadBillingRuntime()
  if (!hostedUsage.metered) return false
  const id = machineChunkId(chunk)
  const cost = prepaidMachineMicroUsd(chunk.hourlyMicroUsd)
  const model = machineLedgerLabel(chunk)
  async function receipt() {
    const { rows: [row] } = await pool.query<{state: string}>(`SELECT CASE WHEN state='settled' AND (coalesce("unpaidMicroUsd",0)>0 OR "costMicroUsd" IS DISTINCT FROM $3)
      THEN 'unfunded' ELSE state END AS state FROM hosted_usage WHERE id=$1 AND model=$2
      AND "holdMicroUsd"=$3 AND "usageWorkspaceId"=$4 AND "executionOwnerId"=$5
      AND "inputTokens"=0 AND "outputTokens"=0`, [id, model, cost, chunk.workspaceId, chunk.ownerId])
    return row?.state
  }
  try {
    const prior = await receipt()
    if (prior === 'settled') return true
    if (prior) return false
    const scope = chunk.runId
      ? await executionBillingScope(pool, { ...chunk, runId: chunk.runId })
      : { workspaceId: chunk.workspaceId, ownerId: chunk.ownerId, actorId: chunk.ownerId,
          billingSource: 'credits' as const, attributionComplete: true }
    if (!scope) return false
    try {
      await hostedBillingScope.run(scope,
      () => withSharedCredits(chunk.workspaceId, payer => hostedUsage.reserve(payer, model, id, runtimeEnv(), cost, true)))
    } catch (error) {
      if (!(error instanceof PaidResourceError) || error.code !== 'usage_in_progress') throw error
    }
    return await receipt() === 'settled'
  } catch (error) {
    if (error instanceof PaidResourceError && FUNDING_REFUSALS.has(error.code)) return false
    throw error
  }
}
