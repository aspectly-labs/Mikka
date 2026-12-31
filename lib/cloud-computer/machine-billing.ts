import 'server-only'
import { PaidResourceError } from '@/lib/abuse/policy'
import { machineLedgerLabel, prepaidMachineMicroUsd, type MachineSize, type E2BMachineSize } from './machine-pricing'
import { executionBillingScope } from '@/lib/billing/execution-scope'
import { runtimeEnv } from '@/lib/env/server'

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
export async function fundE2BChunk(chunk: E2BMachineChunk): Promise<void> {
  const [{ pool }, { hostedUsage }, { withSharedCredits }, { hostedBillingScope }] = await loadBillingRuntime()
  if (!hostedUsage.metered) throw new PaidResourceError('platform_paused')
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
  const prior = await receipt()
  if (prior === 'settled') return
  if (prior) throw new PaidResourceError('usage_in_progress')
  const scope = chunk.runId
    ? await executionBillingScope(pool, { ...chunk, runId: chunk.runId })
    : { workspaceId: chunk.workspaceId, ownerId: chunk.ownerId, actorId: chunk.ownerId,
        billingSource: 'credits' as const, attributionComplete: true }
  if (!scope) throw new PaidResourceError('billing_scope_missing')
  await reserveMachineUsage(
    () => hostedBillingScope.run(scope, () => withSharedCredits(chunk.workspaceId,
      payer => hostedUsage.reserve(payer, model, id, runtimeEnv(), cost, true))),
    async () => await receipt() === 'settled',
  )
}

/** A duplicate reservation can race a successful commit. Only the provider's
 * exact, scoped receipt authorizes a start, including after that race. */
export async function reserveMachineUsage(reserve: () => Promise<unknown>, confirmed: () => Promise<boolean>) {
  try {
    await reserve()
  } catch (error) {
    if (error instanceof PaidResourceError && error.code === 'usage_in_progress' && await confirmed()) return
    throw error
  }
  if (!await confirmed()) throw new PaidResourceError('usage_cost_unavailable')
}
