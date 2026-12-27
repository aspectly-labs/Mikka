import 'server-only'
import { sql } from 'drizzle-orm'
import { withAccountWrite } from '@/lib/account/write-guard'
import { db, pool } from '@/lib/db'
import { deleteArtifactObject } from './storage'

export const ARTIFACT_RETIREMENT_DUE_SQL = `FROM account_storage_retirements r
  WHERE r."artifactRetryAt" <= now()
    AND NOT EXISTS (SELECT 1 FROM account_deletion_guards g WHERE g."subjectId"=r."userId")`

// Keep the reconcile allowance small. A failed durable cleanup waits one hour,
// the same failure interval as the existing account-deletion cleanup.
const RETRY_DELAY_SECONDS = 3600

/** Hold the same account fence as the object writer. Lock only this pending key. */
export async function retireArtifactObject(userId: string, storageKey: string,
  retryDelaySeconds = 0, reconcileSignal?: AbortSignal): Promise<boolean> {
  const key = sql`"userId"=${userId} AND "storageKey"=${storageKey} AND "artifactRetryAt"<=now()`
  try {
    return await withAccountWrite(userId, async () => {
      const pending = await db.execute(sql`SELECT 1 FROM account_storage_retirements WHERE ${key} FOR UPDATE SKIP LOCKED`)
      if (!pending.rows.length || reconcileSignal?.aborted) return false
      const objectTimeout = AbortSignal.timeout(5_000)
      try {
        await deleteArtifactObject(storageKey, reconcileSignal ? AbortSignal.any([reconcileSignal, objectTimeout]) : objectTimeout)
      } catch {
        await db.execute(sql`UPDATE account_storage_retirements
          SET "artifactRetryAt"=clock_timestamp()+make_interval(secs => ${retryDelaySeconds}) WHERE ${key}`)
        console.warn('artifact_object_cleanup_failed')
        return false
      }
      await db.execute(sql`DELETE FROM account_storage_retirements WHERE ${key}`)
      return true
    }, reconcileSignal ? () => false : undefined)
  } catch {
    console.warn('artifact_object_cleanup_failed')
    return false
  }
}

/** The existing reconcile fallback owns this bounded pass independently of account deletion. */
export async function sweepArtifactRetirements(requestSignal?: AbortSignal) {
  const timeout = AbortSignal.timeout(10_000)
  const signal = requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout
  const { rows } = await pool.query<{ userId: string; storageKey: string }>(`SELECT r."userId",r."storageKey"
    ${ARTIFACT_RETIREMENT_DUE_SQL} ORDER BY r."artifactRetryAt",r."userId",r."storageKey" LIMIT 10`)
  let removed = 0
  for (const { userId, storageKey } of rows) {
    if (signal.aborted) break
    if (await retireArtifactObject(userId, storageKey, RETRY_DELAY_SECONDS, signal)) removed++
  }
  return { scanned: rows.length, removed }
}
