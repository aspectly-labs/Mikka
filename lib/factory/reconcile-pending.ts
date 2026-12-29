import { sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { agentRuns, coordinatorEvents, factoryAttempts, factoryEvents, factoryTasks } from '../db/schema'
import { jsonbPath, jsonbText } from '../primitives/jsonb-predicates'
import { pgStatement } from '../tenant-data/pg-statement'

type Reader = Pick<Pool, 'query'>

const request = sql`f.request`
const ownerRequest = sql`f."taskId"=t.id AND ${jsonbText(request, 'kind')}='request_epoch'
  AND ${jsonbText(request, 'sourceEventId')}=t."sourceEventId"::text`

function pending(userId: string, botId: string | null) {
  return sql`t."userId"=${userId} AND t."botId" IS NOT DISTINCT FROM ${botId}::uuid AND t."issueId" IS NOT NULL
    AND t.stage IN ('spec','execute','review','monitor') AND (t.status='running' OR
      (t.status='pending' AND EXISTS(SELECT 1 FROM ${factoryEvents} f WHERE ${ownerRequest})) OR
      (t.status='failed' AND EXISTS (SELECT 1 FROM ${factoryAttempts} a JOIN ${agentRuns} r ON r."retryOf"=a."runId"
        AND r."userId"=t."userId" AND r."issueId"=t."issueId" WHERE a.id=t."attemptId" AND a."taskId"=t.id)))`
}

export async function pendingFactoryReconciliation(pool: Reader, userId: string, botId: string | null) {
  const query = sql`SELECT t.id FROM ${factoryTasks} t WHERE ${pending(userId, botId)} ORDER BY t."updatedAt" LIMIT 50`
  return (await pool.query<{ id: string }>(...pgStatement(query))).rows
}

export async function pendingFactoryRun(pool: Reader, userId: string, botId: string | null, runId: string) {
  const query = sql`SELECT t.id, a.id AS "attemptId",${runId}::uuid AS "completedRunId"
    FROM ${factoryTasks} t JOIN ${factoryAttempts} a ON a.id=t."attemptId" AND a."taskId"=t.id
    WHERE ${pending(userId, botId)}
      AND (a."runId"=${runId}::uuid OR EXISTS (SELECT 1 FROM ${agentRuns} c WHERE c.id=${runId}::uuid AND c."retryOf"=a."runId"
        AND c."userId"=t."userId" AND c."issueId"=t."issueId")
        OR EXISTS (SELECT 1 FROM factory_questions q WHERE q."taskId"=t.id
          AND (q."originRunId"=${runId}::uuid OR q."continuationRunId"=${runId}::uuid))
        OR (t.status='pending' AND EXISTS(SELECT 1 FROM ${factoryEvents} f WHERE ${ownerRequest}
          AND ${jsonbPath(request,'supersededRunIds')} ? ${runId}::text))
        OR (t.status='pending' AND EXISTS(SELECT 1 FROM ${coordinatorEvents} e WHERE e.id=t."sourceEventId" AND e."userId"=t."userId"
          AND ${jsonbText(sql`e.payload`,'source')}='thread_continuation'
          AND ${jsonbText(sql`e.payload`,'previousRunId')}=${runId}::text)))
    ORDER BY t.id`
  return (await pool.query<{ id: string; attemptId: string; completedRunId: string }>(...pgStatement(query))).rows
}
