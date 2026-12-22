import 'server-only'
import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { PoolClient, QueryResultRow } from 'pg'
import { agentRuns, runChunks, threads } from '@/lib/db/schema'
import { THREAD_HISTORY_PAGE_SIZE } from '@/lib/thread-history'
import { ORIGIN, PARENT } from '@/lib/threads/history-sql'
import { uniqueThreadBinding } from './thread-bindings'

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

/** Reuse the existing Thread history page's record budget for the optional
 * compatibility proof. Persisted-only reads never pay or inherit this bound. */
const MIXED_LINK_LIMIT = THREAD_HISTORY_PAGE_SIZE
const LINK_FIELDS = sql`r.id, r.thread_id, r."userId", r."workspaceId", r."issueId",
  r."retryOf", r."continuesRunId", ${sql.raw(ORIGIN('r'))} AS origin`
const LINKED_NEIGHBOR = sql`((${sql.raw(PARENT('p', 'r'))}) OR (${sql.raw(PARENT('r', 'p', ORIGIN('r')))}))`

/** A legacy candidate must be connected through a missing binding, not just
 * share a Task. This is only a prefilter; overflow cannot prove absence. */
export async function hasLinkedLegacyStep(q: Query, owner: StepOutputOwner, threadId: string, issueId: string | null, callId: string) {
  const { rows: [row] } = await query<{ hasCandidate: boolean }>(q, sql`
    WITH RECURSIVE linked AS (
      SELECT ${LINK_FIELDS}
      FROM ${agentRuns} m JOIN ${threads} t ON t.id=m.thread_id
      JOIN ${agentRuns} r ON r.thread_id IS NULL
        AND ((${sql.raw(PARENT('m', 'r', ORIGIN('m')))}) OR (${sql.raw(PARENT('r', 'm', ORIGIN('r')))}))
      WHERE t.id=${threadId} AND t.owner_id=${owner.ownerId} AND t.workspace_id=${owner.workspaceId}
        AND m."userId"=${owner.ownerId} AND m."workspaceId"=${owner.workspaceId}
        AND m."issueId" IS NOT DISTINCT FROM ${issueId}::uuid
      UNION
      SELECT ${LINK_FIELDS}
      FROM linked p JOIN ${agentRuns} r ON r.thread_id IS NULL AND ${LINKED_NEIGHBOR}
    ), bounded AS MATERIALIZED (
      SELECT id FROM linked LIMIT ${MIXED_LINK_LIMIT + 1}
    )
    SELECT (SELECT count(*) FROM bounded)>${MIXED_LINK_LIMIT} OR EXISTS (
      SELECT 1 FROM bounded l JOIN ${runChunks} c ON c."runId"=l.id WHERE c.chunk->>'toolCallId'=${callId}
    ) AS "hasCandidate"`)
  return row?.hasCandidate === true
}

type RunLink = {
  id: string; threadId: string | null; ownedThreadId: string | null
  retryOf: string | null; continuesRunId: string | null; origin: string | null
}
type MixedHistoryProof =
  | { kind: 'bound'; runIds: string[]; threadId: string }
  | { kind: 'legacy' | 'denied' | 'limit' }

function hasOneAcyclicRoot(links: readonly RunLink[]) {
  const ids = new Set(links.map(link => link.id))
  const remaining = new Map<string, number>()
  const children = new Map<string, string[]>()
  const ready: string[] = []
  for (const link of links) {
    const parents = new Set([link.retryOf, link.continuesRunId, link.origin]
      .filter((id): id is string => id !== null && ids.has(id)))
    remaining.set(link.id, parents.size)
    if (parents.size === 0) ready.push(link.id)
    for (const parent of parents) {
      const list = children.get(parent) ?? []
      list.push(link.id)
      children.set(parent, list)
    }
  }
  if (ready.length !== 1) return false
  for (let i = 0; i < ready.length; i++) {
    for (const child of children.get(ready[i]) ?? []) {
      const parents = (remaining.get(child) ?? 0) - 1
      remaining.set(child, parents)
      if (parents === 0) ready.push(child)
    }
  }
  return ready.length === links.length
}

/** Prove a mixed history directly, without the lifecycle walk's depth limit.
 * The recursive UNION visits each exact scoped node at most once. The only
 * consumer of that walk is the unsorted LIMIT before any join or validation. */
export async function readMixedStepHistory(q: Query, owner: StepOutputOwner, anchorId: string, expectedThreadId: string | null): Promise<MixedHistoryProof> {
  const { rows } = await query<RunLink>(q, sql`
    WITH RECURSIVE linked AS (
      SELECT ${LINK_FIELDS}
      FROM ${agentRuns} r
      WHERE r.id=${anchorId} AND r."userId"=${owner.ownerId} AND r."workspaceId"=${owner.workspaceId}
        AND (${expectedThreadId}::uuid IS NULL OR r.thread_id IS NULL OR r.thread_id=${expectedThreadId}::uuid)
        AND (${expectedThreadId}::uuid IS NOT NULL OR EXISTS (
          SELECT 1 FROM ${agentRuns} m WHERE m.thread_id IS NOT NULL
            AND m."userId"=r."userId" AND m."workspaceId"=r."workspaceId"
            AND m."issueId" IS NOT DISTINCT FROM r."issueId"
        ))
      UNION
      SELECT ${LINK_FIELDS}
      FROM linked p JOIN ${agentRuns} r ON ${LINKED_NEIGHBOR}
      WHERE ${expectedThreadId}::uuid IS NULL OR p.thread_id IS NULL OR p.thread_id=${expectedThreadId}::uuid
    ), bounded AS MATERIALIZED (
      SELECT * FROM linked LIMIT ${MIXED_LINK_LIMIT + 1}
    )
    SELECT b.id, b.thread_id AS "threadId", t.id AS "ownedThreadId", b."retryOf", b."continuesRunId", b.origin
    FROM bounded b
    LEFT JOIN ${threads} t ON t.id=b.thread_id AND t.owner_id=${owner.ownerId} AND t.workspace_id=${owner.workspaceId}`)
  const bindings = new Set<string>()
  for (const row of rows) {
    if (row.threadId === null) continue
    if (row.ownedThreadId !== row.threadId || (expectedThreadId !== null && row.threadId !== expectedThreadId)) {
      return { kind: 'denied' }
    }
    bindings.add(row.threadId)
  }
  if (bindings.size > 1) return { kind: 'denied' }
  if (rows.length > MIXED_LINK_LIMIT) return { kind: 'limit' }
  const [threadId] = bindings
  if (!threadId) return { kind: expectedThreadId ? 'denied' : 'legacy' }
  if (!hasOneAcyclicRoot(rows)) return { kind: 'denied' }
  const runIds = rows.map(row => row.id)
  const binding = await uniqueThreadBinding(q, owner, runIds, anchorId)
  return binding?.id === threadId ? { kind: 'bound', runIds, threadId } : { kind: 'denied' }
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
