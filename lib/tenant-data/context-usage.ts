import { sql } from 'drizzle-orm'
import { threadModelProjection } from '../context-usage'
import { agentRuns, runChunks, runMessages } from '../db/schema'
import { pgStatement } from './pg-statement'

/**
 * Counts characters for a thread's run chain in SQL and returns no text, so a
 * cursor read stays small. Excludes preliminary live-streaming tool snapshots
 * so only final tool outputs count toward estimated context usage.
 */
export function contextCharsStatement(runIds: readonly string[], rootRunId: string, latestRunId: string) {
  return pgStatement(sql`
  WITH frames AS (
    SELECT chunk->>'delta' AS txt FROM ${runChunks} WHERE "runId" = ANY(${sql.param(runIds)}::uuid[]) AND chunk->>'type' IN ('text-delta','reasoning-delta')
    UNION ALL
    SELECT chunk->>'output' FROM ${runChunks} WHERE "runId" = ANY(${sql.param(runIds)}::uuid[])
      AND chunk->>'type' = 'tool-output-available'
      AND coalesce(chunk->'preliminary', 'false'::jsonb) <> 'true'::jsonb
    UNION ALL
    SELECT chunk->>'errorText' FROM ${runChunks} WHERE "runId" = ANY(${sql.param(runIds)}::uuid[]) AND chunk->>'type' = 'tool-output-error'
  ), counted AS (
    SELECT coalesce(sum(length(regexp_replace(txt, '[^[:ascii:]]', '', 'g'))),0) AS ascii,
           coalesce(sum(length(txt) - length(regexp_replace(txt, '[^[:ascii:]]', '', 'g'))),0) AS other
    FROM frames WHERE txt IS NOT NULL
  ), spoken AS (
    SELECT coalesce(sum(length(regexp_replace(text, '[^[:ascii:]]', '', 'g'))),0) AS ascii,
           coalesce(sum(length(text) - length(regexp_replace(text, '[^[:ascii:]]', '', 'g'))),0) AS other
    FROM ${runMessages} WHERE "runId" = ANY(${sql.param(runIds)}::uuid[])
  ), brief AS (
    SELECT prompt, "agentDefinition"->>'model' AS model,
      CASE WHEN "promptTaskStart" IS NOT NULL AND "promptTaskLength" IS NOT NULL
        AND "promptTaskStart" >= 0 AND "promptTaskLength" >= 0
        AND "promptTaskStart" + "promptTaskLength" <= length(prompt)
        THEN substring(prompt FROM "promptTaskStart" + 1 FOR "promptTaskLength") END AS task
    FROM ${agentRuns} WHERE id = ${rootRunId}
  )
  SELECT
    (SELECT ascii FROM counted) AS "conversationAscii",
    (SELECT other FROM counted) AS "conversationOther",
    (SELECT ascii FROM spoken) AS "messageAscii",
    (SELECT other FROM spoken) AS "messageOther",
    length(regexp_replace(brief.prompt, '[^[:ascii:]]', '', 'g')) AS "promptAscii",
    length(brief.prompt) - length(regexp_replace(brief.prompt, '[^[:ascii:]]', '', 'g')) AS "promptOther",
    length(regexp_replace(task, '[^[:ascii:]]', '', 'g')) AS "taskAscii",
    length(task) - length(regexp_replace(task, '[^[:ascii:]]', '', 'g')) AS "taskOther",
    brief.model,
    ${sql.raw(threadModelProjection)}
  FROM brief LEFT JOIN ${agentRuns} latest ON latest.id=${latestRunId} AND latest.id=ANY(${sql.param(runIds)}::uuid[])`)
}
