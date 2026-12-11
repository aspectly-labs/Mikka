import 'server-only'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { TRIGGER_CHECK_INTERVAL_MS, TRIGGER_PATTERNS } from './triggers'

/** Scheduled, service-owned read. Select people, not per-account jobs; no client-supplied owner or provider lookup.
 * A fifth of the cap is reserved for discovery while it has work; unused slots go to the other queue.
 * A represented account is not authorization to use it: the sweep verifies ACTIVE accounts for that user. */
export async function dueReconcilePeople(database: Pick<Pool, 'query'>, now: Date, reconcileIntervalMs: number, limit: number) {
  const result = await database.query<{ userId: string; missing: boolean }>(`
    WITH enrolled AS (
      SELECT "userId", greatest("checkedAt","reconcileAfter") AS since, false AS missing
      FROM suggestion_trigger_checks
      WHERE ("reconcileAfter" IS NULL OR "reconcileAfter" <= statement_timestamp())
        AND ("reconcileAfter" IS NOT NULL OR "checkedAt" < $1 OR "reconciledAt" IS NULL OR "reconciledAt" < $2)
      ORDER BY since, "userId" LIMIT $4
    ), unregistered AS (
      SELECT a."userId", min(a."updatedAt") AS since, true AS missing
      FROM composio_accounts a
      WHERE a.toolkit = ANY($3::text[]) AND NOT EXISTS (
        SELECT 1 FROM suggestion_trigger_checks k WHERE k."userId" = a."userId"
      )
      GROUP BY a."userId" ORDER BY since, a."userId" LIMIT $4
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY missing ORDER BY since, "userId") AS position
      FROM (SELECT * FROM enrolled UNION ALL SELECT * FROM unregistered) AS candidates
    )
    SELECT "userId", missing FROM ranked
    ORDER BY (position <= CASE WHEN missing THEN $5::int ELSE $4::int - $5 END) DESC, since, "userId" LIMIT $4
  `, [new Date(now.getTime() - TRIGGER_CHECK_INTERVAL_MS), new Date(now.getTime() - reconcileIntervalMs), Object.keys(TRIGGER_PATTERNS), limit, Math.min(limit - 1, Math.max(1, Math.floor(limit / 5)))])
  return result.rows
}

// Leave room beyond the 40s HTTP response budget. Process loss cannot leave the owner stuck;
// a late holder cannot finish another holder's pass. No DB connection is held during provider I/O.
const RECONCILE_LEASE_MS = 2 * 60_000
const RETRY_AFTER_MS = 5 * 60_000

export async function claimReconcilePerson(database: Pick<Pool, 'query'>, owner: { userId: string; missing: boolean }, now: Date, intervalMs: number) {
  const token = randomUUID()
  const claim = owner.missing
    ? await database.query(`INSERT INTO suggestion_trigger_checks ("userId","checkedAt","reconcileLeaseToken","reconcileAfter")
        VALUES ($1, '1970-01-01T00:00:00Z'::timestamptz, $2, statement_timestamp() + $3 * interval '1 millisecond')
        ON CONFLICT ("userId") DO NOTHING RETURNING "userId"`, [owner.userId, token, RECONCILE_LEASE_MS])
    : await database.query(`UPDATE suggestion_trigger_checks
        SET "reconcileLeaseToken"=$2, "reconcileAfter"=statement_timestamp() + $3 * interval '1 millisecond'
        WHERE "userId"=$1 AND ("reconcileAfter" IS NULL OR "reconcileAfter" <= statement_timestamp())
          AND ("reconcileAfter" IS NOT NULL OR "checkedAt" < $4 OR "reconciledAt" IS NULL OR "reconciledAt" < $5)
        RETURNING "userId"`, [owner.userId, token, RECONCILE_LEASE_MS, new Date(now.getTime()-TRIGGER_CHECK_INTERVAL_MS), new Date(now.getTime()-intervalMs)])
  return claim.rowCount === 1 ? token : null
}

export async function finishReconcilePerson(database: Pick<Pool, 'query'>, userId: string, token: string, success: boolean, now: Date) {
  const result = await database.query(`UPDATE suggestion_trigger_checks
    SET "reconcileLeaseToken"=NULL, "reconciledAt"=CASE WHEN $3 THEN $4::timestamptz ELSE "reconciledAt" END,
        "reconcileAfter"=CASE WHEN $3 THEN NULL ELSE statement_timestamp() + $5 * interval '1 millisecond' END
    WHERE "userId"=$1 AND "reconcileLeaseToken"=$2 AND "reconcileAfter" > clock_timestamp()`,
    [userId, token, success, now, RETRY_AFTER_MS])
  return result.rowCount === 1
}

export async function holdsReconcilePerson(database: Pick<Pool, 'query'>, userId: string, token: string) {
  const { rowCount } = await database.query(`SELECT 1 FROM suggestion_trigger_checks WHERE "userId"=$1 AND "reconcileLeaseToken"=$2 AND "reconcileAfter">clock_timestamp()`, [userId, token])
  return rowCount === 1
}
