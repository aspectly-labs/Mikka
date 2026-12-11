import 'server-only'
import type { Pool } from 'pg'
import { TRIGGER_CHECK_INTERVAL_MS, TRIGGER_PATTERNS } from './triggers'

/** Scheduled, service-owned read. Select people, not per-account jobs; no client-supplied owner or provider lookup.
 * The known-connection side is disjoint from existing checks. Oldest first, stable ties, one limit across both.
 * A represented account is not authorization to use it: the sweep verifies ACTIVE accounts for that user. */
export async function dueReconcilePeople(database: Pick<Pool, 'query'>, now: Date, reconcileIntervalMs: number, limit: number) {
  const result = await database.query<{ userId: string; missing: boolean }>(`
    WITH enrolled AS (
      SELECT "userId", "checkedAt" AS since, false AS missing
      FROM suggestion_trigger_checks
      WHERE "checkedAt" < $1 OR "reconciledAt" IS NULL OR "reconciledAt" < $2
      ORDER BY "checkedAt", "userId" LIMIT $4
    ), unregistered AS (
      SELECT a."userId", min(a."updatedAt") AS since, true AS missing
      FROM composio_accounts a
      WHERE a.toolkit = ANY($3::text[]) AND NOT EXISTS (
        SELECT 1 FROM suggestion_trigger_checks k WHERE k."userId" = a."userId"
      )
      GROUP BY a."userId" ORDER BY since, a."userId" LIMIT $4
    )
    SELECT "userId", missing FROM (SELECT * FROM enrolled UNION ALL SELECT * FROM unregistered) candidates
    ORDER BY since, "userId" LIMIT $4
  `, [new Date(now.getTime() - TRIGGER_CHECK_INTERVAL_MS), new Date(now.getTime() - reconcileIntervalMs), Object.keys(TRIGGER_PATTERNS), limit])
  return result.rows
}
