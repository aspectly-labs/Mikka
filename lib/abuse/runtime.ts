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
/**
 * The app DB owns verification. The workspace DB owns the legacy snapshot
 * and personal workspace ownership. A personal workspace inherits verification
 * from any verified or legacy workspace its owner owns (decision 2026-10-31-2225).
 * This grants no new allowance (decision 2026-11-15-1900).
 */
export async function ensureLegacyVerification(workspaceId: string) {
  if (!hostedUsage.metered) return
  if ((await pool.query('SELECT 1 FROM hosted_verifications WHERE "workspaceId"=$1', [workspaceId])).rowCount) return
  const { rows: [workspace] } = await workspacePool.query<{ legacy: boolean; personalOwnerId: string | null }>(
    `SELECT EXISTS (SELECT 1 FROM hosted_legacy_workspaces WHERE "workspaceId"=$1) AS legacy,
            (SELECT "userId" FROM mikka_workspaces WHERE id=$1 AND kind='personal') AS "personalOwnerId"`,
    [workspaceId],
  )
  if (workspace.legacy) return void (await hostedUsage.verify(workspaceId, null, null))
  if (workspace.personalOwnerId === null) return
  const owned = (
    await workspacePool.query<{ id: string }>('SELECT id FROM mikka_workspaces WHERE "userId"=$1 AND id<>$2', [workspace.personalOwnerId, workspaceId])
  ).rows.map(row => row.id)
  if (!owned.length) return
  const verified =
    Boolean((await workspacePool.query('SELECT 1 FROM hosted_legacy_workspaces WHERE "workspaceId"=ANY($1::uuid[])', [owned])).rowCount) ||
    Boolean((await pool.query('SELECT 1 FROM hosted_verifications WHERE "workspaceId"=ANY($1::uuid[])', [owned])).rowCount)
  if (verified) await hostedUsage.verify(workspaceId, null, null)
}
export async function canUseMikkaPaid(workspaceId: string) {
  await ensureLegacyVerification(workspaceId)
  return hostedUsage.canUseMikkaPaid(workspaceId)
}
