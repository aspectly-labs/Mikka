import { jsonbTextSql } from '../primitives/jsonb-predicates'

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
