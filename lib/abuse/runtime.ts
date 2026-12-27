import 'server-only'
import { pool } from '@/lib/db'
import { workspacePool } from '@/lib/workspace-db'
import { isCloudEdition } from '@/lib/edition'
import { HostedUsageStore } from './store'
import { acquireHostedQuota } from '@/lib/governance/hosted-quota'
import { createProductionStripeMeterSettler } from '@/lib/billing/stripe-meter-settlement'
export const hostedUsage = new HostedUsageStore(pool, {
  metered: isCloudEdition(),
  quota: acquireHostedQuota,
  workspaceDatabase: workspacePool,
  onSettled: createProductionStripeMeterSettler(pool),
})
async function hasVerification(ids: string[]) {
  const result = await pool.query('SELECT 1 FROM hosted_verifications WHERE "workspaceId"=ANY($1::uuid[]) LIMIT 1', [ids])
  return Boolean(result.rowCount)
}

// Personal workspaces inherit verification from any workspace their owner owns.
// The legacy snapshot and ownership live in the workspace DB.
export async function ensureLegacyVerification(workspaceId: string) {
  if (!hostedUsage.metered || await hasVerification([workspaceId])) return

  const { rows: [{ legacy, owned }] } = await workspacePool.query<{ legacy: boolean; owned: string[] }>(`
    WITH owned AS (
      SELECT id FROM mikka_workspaces WHERE id<>$1 AND "userId"=(
        SELECT "userId" FROM mikka_workspaces WHERE id=$1 AND kind='personal')
    )
    SELECT EXISTS (SELECT 1 FROM hosted_legacy_workspaces
      WHERE "workspaceId"=$1 OR "workspaceId" IN (SELECT id FROM owned)) AS legacy,
      ARRAY(SELECT id FROM owned) AS owned`, [workspaceId])
  if (legacy || (owned.length && await hasVerification(owned))) await hostedUsage.verify(workspaceId, null, null)
}

export async function canUseMikkaPaid(workspaceId: string) {
  await ensureLegacyVerification(workspaceId)
  return hostedUsage.canUseMikkaPaid(workspaceId)
}
