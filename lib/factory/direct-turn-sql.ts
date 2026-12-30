import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns, factoryAttempts } from '../db/schema'
import { jsonbPath, jsonbText } from '../primitives/jsonb-predicates'
import { runDeviceOffline } from '../task-state-query'

const dialect = new PgDialect()

// Read device presence for the authorized task's current queued turn. A
// reconnect can clear this block without a task revision or a run event.
export const directTurnOffline = dialect.sqlToQuery(sql`t."issueId" IS NULL AND t.reason='direct_turn'
  AND t.status='pending' AND EXISTS (
    SELECT 1 FROM ${factoryAttempts} active JOIN ${agentRuns} ON agent_runs.id=active."runId"
    WHERE active.id=t."attemptId" AND active."taskId"=t.id AND agent_runs.thread_id=t."threadId"
      AND agent_runs."userId"=t."userId" AND agent_runs."workspaceId"=t."workspaceId" AND agent_runs."botId"=t."botId"
      AND agent_runs."issueId" IS NULL AND agent_runs."deletedAt" IS NULL AND ${runDeviceOffline}
  )`).sql

// Use only after ownership and chain selection. A detached task (issueId
// cleared) is not a direct turn. Its root must have a standalone receipt.
export const standaloneReceipt = `root."dispatchKey" LIKE 'standalone:%' AND root."dispatchFingerprint" IS NOT NULL`

// All three projections join the current run without an alias. Use its typed
// columns even when a second copy of the table supplies the root receipt.
export function directEvidenceSql(receipt: typeof standaloneReceipt | 'work.standalone' = standaloneReceipt) {
  return dialect.sqlToQuery(sql`CASE WHEN ${agentRuns.issueId} IS NULL AND ${sql.raw(receipt)}
      AND ${jsonbText(jsonbPath(agentRuns.agentDefinition, 'factoryExecution'), 'entrypoint')}='thread'
    THEN jsonb_build_object('delegated', EXISTS (
      SELECT 1 FROM ${factoryAttempts} admitted WHERE admitted."runId"=${agentRuns.id} AND admitted.output ? 'foremanEventId'
    ), 'outcome', ${jsonbText(agentRuns.report, 'factoryOutcome')}, 'stopReason', ${agentRuns.stopReason},
      'finished',${agentRuns.finishedAt} IS NOT NULL, 'stopRequested',${agentRuns.stopRequestedAt} IS NOT NULL,
      'question', ${agentRuns.report} ? 'question' OR ${jsonbPath(agentRuns.report, 'openQuestions')} <> '[]'::jsonb) END`).sql
}
