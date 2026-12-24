import type { Pool } from 'pg'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'

// The existing watchdog and its due timer use the same bounded Thread repair predicate.
export const factoryRecoveryOwnerSql = `(t.thread_id IS NULL OR (t.stage='review' AND t.status='pending' AND t."candidateId" IS NOT NULL) OR
  (t.stage IN ('execute','review') AND live.status IN ('succeeded','failed','stopped','cancelled')
  AND NOT EXISTS(SELECT 1 FROM run_publications p WHERE p."runId"=live.id AND p.status IN ('pending','processing'))))`

export const factoryReconcilePendingSql = `t.stage IN ('spec','execute','review','verify','monitor') AND (t.status='running' OR
    (t.status='pending' AND EXISTS(SELECT 1 FROM factory_events f WHERE f."taskId"=t.id AND f.request->>'kind'='request_epoch' AND f.request->>'sourceEventId'=t."sourceEventId"::text)) OR
    (t.status='failed' AND EXISTS (SELECT 1 FROM factory_attempts a JOIN agent_runs r ON r."retryOf"=a."runId" WHERE a.id=t."attemptId")))`

/** The same bounded Bot sweep used by native instruction routing and reconciliation. */
export async function pendingFactoryReconciliation(pool: Pick<Pool, 'query'>, userId: string, botId: string | null) {
  const statement = new PgDialect().sqlToQuery(sql`SELECT t.id FROM factory_tasks t
    WHERE t."issueId" IS NOT NULL AND t."userId"=${userId} AND t."botId" IS NOT DISTINCT FROM ${botId}::uuid
      AND ${sql.raw(factoryReconcilePendingSql)} ORDER BY t."updatedAt" LIMIT 50`)
  return (await pool.query<{id:string}>(statement.sql,statement.params)).rows
}
