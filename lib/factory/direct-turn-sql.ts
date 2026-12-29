import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns, factoryAttempts } from '../db/schema'
import { jsonbTextSql } from '../primitives/jsonb-predicates'
import { runDeviceOffline } from '../task-state-query'

// Read device presence for the authorized task's current queued turn. A
// reconnect can clear this block without a task revision or a run event.
export const directTurnOffline = new PgDialect().sqlToQuery(sql`t."issueId" IS NULL AND t.reason='direct_turn'
  AND t.status='pending' AND EXISTS (
    SELECT 1 FROM ${factoryAttempts} active JOIN ${agentRuns} ON agent_runs.id=active."runId"
    WHERE active.id=t."attemptId" AND active."taskId"=t.id AND agent_runs.thread_id=t."threadId"
      AND agent_runs."userId"=t."userId" AND agent_runs."workspaceId"=t."workspaceId" AND agent_runs."botId"=t."botId"
      AND agent_runs."issueId" IS NULL AND agent_runs."deletedAt" IS NULL AND ${runDeviceOffline}
  )`).sql

// Use only after ownership and chain selection. A detached task (issueId
// cleared) is not a direct turn. Its root must have a standalone receipt.
export const standaloneReceipt = `root."dispatchKey" LIKE 'standalone:%' AND root."dispatchFingerprint" IS NOT NULL`

export function directEvidenceSql(run: 'x' | 'agent_runs', receipt: typeof standaloneReceipt | 'work.standalone' = standaloneReceipt) {
  return `CASE WHEN ${run}."issueId" IS NULL AND ${receipt}
      AND ${run}."agentDefinition"#>>'{factoryExecution,entrypoint}'='thread'
    THEN jsonb_build_object('outcome', ${jsonbTextSql(run + '.report', 'factoryOutcome')}, 'stopReason', ${run}."stopReason",
      'finished',${run}."finishedAt" IS NOT NULL, 'stopRequested',${run}."stopRequestedAt" IS NOT NULL,
      'question', ${run}.report ? 'question' OR ${run}.report->'openQuestions' <> '[]'::jsonb) END`
}
