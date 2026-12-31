import { isCloudEdition } from '../edition'
import { envString } from '@/lib/env/server'
import type { Pool } from 'pg'

/**
 * SQL for "this person has their own E2B key" (orchestration § 2: a key is personal, never a
 * workspace's or a teammate's). A key saved before keys were personal still counts for the
 * person who saved it until lib/secrets/e2b.ts adopts it on first use.
 */
export const ownE2BKeySql = (owner: string) =>
  isCloudEdition() || envString('E2B_API_KEY') ? `(${owner} IS NOT NULL AND ${envString('E2B_API_KEY') ? 'TRUE' : 'FALSE'})` :
  `(EXISTS (SELECT 1 FROM user_e2b_keys uk WHERE uk."userId"=${owner}) OR EXISTS (SELECT 1 FROM workspace_e2b_keys wk WHERE wk."createdBy"=${owner}))`

/** Managed cloud readiness ignores legacy personal user_e2b_keys rows entirely. */
export const ownE2BKeyReadySql = (owner: string) =>
  isCloudEdition() || envString('E2B_API_KEY')
    ? ownE2BKeySql(owner)
    : `(${ownE2BKeySql(owner)} AND NOT EXISTS (SELECT 1 FROM user_e2b_keys uk WHERE uk."userId"=${owner} AND uk."lastErrorCode"='invalid'))`

/** Managed runtime authority is deployment configuration. Only a self-hosted
 * installation without that configuration may consult personal credentials. */
export async function hasE2BRuntimeCredential(query: Pick<Pool, 'query'>, userId: string): Promise<boolean> {
  const managed = Boolean(envString('E2B_API_KEY'))
  if (isCloudEdition() || managed) return managed
  const { rows: [present] } = await query.query(`SELECT 1 FROM user_e2b_keys WHERE "userId"=$1 UNION ALL SELECT 1 FROM workspace_e2b_keys WHERE "createdBy"=$1 LIMIT 1`, [userId])
  return Boolean(present)
}
