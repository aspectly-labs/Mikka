import 'server-only'
import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { PoolClient, QueryResultRow } from 'pg'
import { agentRuns, runChunks, threads } from '@/lib/db/schema'
import { ORIGIN, PARENT } from '@/lib/threads/history-sql'

export type StepOutputOwner = { ownerId: string; workspaceId: string }
type Query = Pick<PoolClient, 'query'>

type StepChunk = {
  callId: string | null
  type: string | null
  output: unknown
  errorText: string | null
  toolName: string | null
}
type BareStepChunk = StepChunk & { runId: string | null }

const dialect = new PgDialect()
function query<T extends QueryResultRow>(q: Query, statement: SQL) {
  const compiled = dialect.sqlToQuery(statement)
  return q.query<T>(compiled.sql, compiled.params)
}

const STEP_COLUMNS = sql`c.chunk->>'toolCallId' AS "callId", c.chunk->>'type' AS type,
  c.chunk->'output' AS output, c.chunk->>'errorText' AS "errorText", c.chunk->>'toolName' AS "toolName"`
const STEP_ORDER = sql`CASE c.chunk->>'type' WHEN 'tool-output-available' THEN 0 WHEN 'tool-output-error' THEN 1 ELSE 2 END`

// One row per attempt: input and output for one call do not count twice.
const STEP_PER_RUN = sql`SELECT DISTINCT ON (c."runId") c."runId", ${STEP_COLUMNS}`
const PER_RUN_ORDER = sql`ORDER BY c."runId", ${STEP_ORDER}, c.seq DESC`

export async function readBoundBareStepCandidates(q: Query, owner: StepOutputOwner, anchorId: string, callId: string) {
  return (await query<BareStepChunk & { threadId: string | null; issueId: string | null }>(q, sql`
    SELECT t.id AS "threadId", source."issueId", matches.*
    FROM ${agentRuns} source
    LEFT JOIN ${threads} t ON t.id=source.thread_id AND t.owner_id=${owner.ownerId} AND t.workspace_id=${owner.workspaceId}
    LEFT JOIN LATERAL (
      SELECT hits.* FROM (
        ${STEP_PER_RUN}
        FROM ${agentRuns} m JOIN ${runChunks} c ON c."runId"=m.id
        WHERE m.thread_id=t.id AND m."userId"=${owner.ownerId} AND m."workspaceId"=${owner.workspaceId}
          AND c.chunk->>'toolCallId'=${callId}
        ${PER_RUN_ORDER}
      ) hits ORDER BY (hits."runId"=source.id) DESC, hits."runId" LIMIT 2
    ) matches ON true
    WHERE source.id=${anchorId} AND source."userId"=${owner.ownerId} AND source."workspaceId"=${owner.workspaceId}
      AND (source.thread_id IS NULL OR t.id IS NOT NULL)`)).rows
}

/** See whether the call really belongs to a connected unbound part of this
 * backfill. The walk starts at this Thread's own persisted members and
 * crosses only missing bindings. Mere Task co-location is not a bridge. */
export async function hasLinkedLegacyStep(q: Query, owner: StepOutputOwner, threadId: string, issueId: string | null, callId: string) {
  const { rows: [row] } = await query<{ hasCandidate: boolean }>(q, sql`
    WITH RECURSIVE linked AS (
      SELECT m.id, m.thread_id, m."userId", m."workspaceId", m."issueId", m."retryOf", m."continuesRunId",
        ${sql.raw(ORIGIN('m'))} AS origin
      FROM ${agentRuns} m JOIN ${threads} t ON t.id=m.thread_id
      WHERE t.id=${threadId} AND t.owner_id=${owner.ownerId} AND t.workspace_id=${owner.workspaceId}
        AND m."userId"=${owner.ownerId} AND m."workspaceId"=${owner.workspaceId}
        AND m."issueId" IS NOT DISTINCT FROM ${issueId}::uuid
      UNION
      SELECT u.id, u.thread_id, u."userId", u."workspaceId", u."issueId", u."retryOf", u."continuesRunId",
        ${sql.raw(ORIGIN('u'))}
      FROM linked p JOIN ${agentRuns} u ON u.thread_id IS NULL
        AND ((${sql.raw(PARENT('p', 'u'))}) OR (${sql.raw(PARENT('u', 'p', ORIGIN('u')))}))
    )
    SELECT EXISTS (
      SELECT 1 FROM linked l JOIN ${runChunks} c ON c."runId"=l.id
      WHERE l.thread_id IS NULL AND c.chunk->>'toolCallId'=${callId}
    ) AS "hasCandidate"`)
  return row?.hasCandidate === true
}

/** Read the exact retained chunk together with persisted ownership. Only an
 * unbound endpoint may need historical membership resolution. */
export async function readScopedStepCandidate(q: Query, owner: StepOutputOwner, anchorId: string, targetId: string, callId: string) {
  const { rows: [row] } = await query<StepChunk & { threadId: string | null; legacy: boolean }>(q, sql`
    SELECT t.id AS "threadId", (source.thread_id IS NULL OR target.thread_id IS NULL) AS legacy, retained.*
    FROM ${agentRuns} source
    JOIN ${agentRuns} target ON target.id=${targetId} AND target."userId"=${owner.ownerId} AND target."workspaceId"=${owner.workspaceId}
    LEFT JOIN ${threads} t ON t.id=coalesce(source.thread_id,target.thread_id) AND t.owner_id=${owner.ownerId} AND t.workspace_id=${owner.workspaceId}
    LEFT JOIN LATERAL (
      SELECT ${STEP_COLUMNS} FROM ${runChunks} c
      WHERE source.thread_id=target.thread_id AND c."runId"=target.id AND c.chunk->>'toolCallId'=${callId}
      ORDER BY ${STEP_ORDER}, c.seq DESC LIMIT 1
    ) retained ON true
    WHERE source.id=${anchorId} AND source."userId"=${owner.ownerId} AND source."workspaceId"=${owner.workspaceId}
      AND (source.thread_id IS NULL OR target.thread_id IS NULL OR source.thread_id=target.thread_id)
      AND (t.id IS NOT NULL OR (source.thread_id IS NULL AND target.thread_id IS NULL))`)
  return row
}

/** Recheck a discovered binding's persisted owner/Workspace at the actual
 * chunk read, and do not follow a run that since acquired another binding. */
export async function readLegacyStepCandidates(q: Query, owner: StepOutputOwner, input: {
  runIds: readonly string[]; anchorId: string; callId: string
  threadId: string | null; unboundOnly?: boolean
}) {
  const { runIds, anchorId, callId, threadId, unboundOnly = false } = input
  return (await query<BareStepChunk>(q, sql`
    SELECT hits.* FROM (
      ${STEP_PER_RUN}
      FROM ${runChunks} c JOIN ${agentRuns} r ON r.id=c."runId"
      WHERE r.id=ANY(${sql.param(runIds)}::uuid[]) AND c.chunk->>'toolCallId'=${callId}
        AND r."userId"=${owner.ownerId} AND r."workspaceId"=${owner.workspaceId}
        AND (r.thread_id IS NULL OR (NOT ${unboundOnly}::boolean AND r.thread_id=${threadId}::uuid))
        AND (${threadId}::uuid IS NULL OR EXISTS (
          SELECT 1 FROM ${threads} t WHERE t.id=${threadId}::uuid
            AND t.owner_id=${owner.ownerId} AND t.workspace_id=${owner.workspaceId}
        ))
      ${PER_RUN_ORDER}
    ) hits ORDER BY (hits."runId"=${anchorId}::uuid) DESC, hits."runId" LIMIT 2`)).rows
}
