import 'server-only'
import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { artifacts, artifactVersions, coordinatorEvents } from './db/schema'
import { pgStatement } from './tenant-data/pg-statement'
import type { TurnCounts } from './thread-turn-patch'
import { pool } from '@/lib/db'
import { chainChunks } from './issue-run-conversation'
import { THREAD_CHAIN_LIMIT, THREAD_HISTORY_PAGE_SIZE, type ThreadHistoryInput, type ThreadHistoryPosition } from './thread-history'

type Row = ThreadHistoryPosition & { createdAt: Date; chunk: Record<string, unknown> | null; result: boolean; summary?: string; delivery?: ThreadDelivery; documents?: TurnDocument[] }

// Match String.trim() in settleThreadTurn. Postgres btrim(text) removes
// only ASCII spaces and locale-dependent character classes miss e.g. NBSP.
const whitespace = String.raw`U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF'`
const noReply = `nullif(btrim(r."lastReply",${whitespace}),'') IS NULL`

// The host stamps factoryOutcome only on successful completion. Keep its
// evidence anchored to this run, even if a later judge flags it for attention.
// Never write a worker event or change its sequence.
// A later Foreman turn changes the task's current reason. The authorized
// execution attempt keeps its original handoff, including provider retries.
const resultKeys = `
  SELECT r.id, r.id AS "runId", 0 AS seq, r."finishedAt" AS "createdAt", 0 AS lane, true AS result,
    r.report, r."lastReply", r."userId", r."workspaceId"
  FROM agent_runs r
  WHERE r.id = ANY($1::uuid[]) AND r."issueId" IS NULL AND r."deletedAt" IS NULL
    AND r.status='succeeded' AND r."finishedAt" IS NOT NULL
    AND (r.report->>'factoryOutcome'='deliverable' OR
      (r.report->>'factoryOutcome'='answer' AND ${noReply}))
    AND EXISTS (
      SELECT 1 FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId"
      WHERE a."runId"=r.id AND a.stage='execute' AND a.output ? 'foremanEventId'
        AND t."issueId" IS NULL AND t."sourceEventId" IS NULL
        AND t."threadId"=r.thread_id AND t."botId"=r."botId" AND t."userId"=r."userId" AND t."workspaceId"=r."workspaceId")
`

// One immutable submission per document per turn. Match the original event
// to a real version and the authorized run owner, including edits submitted
// from a follow-up. Never substitute the current title or version.
const [documents] = pgStatement(sql`(
  SELECT jsonb_agg(doc ORDER BY doc->>'title',doc->>'id') FROM (
    SELECT DISTINCT ON (a.id) jsonb_build_object('id',a.id,'title',e.payload->>'title','version',v.version) AS doc
    FROM ${coordinatorEvents} e JOIN ${artifacts} a ON a.id::text=e.payload->>'artifactId'
      AND a."userId"=r."userId" AND a."workspaceId"=r."workspaceId"
    JOIN ${artifactVersions} v ON v."artifactId"=a.id AND v.version::text=e.payload->>'version'
    WHERE e."userId"=r."userId" AND e."runId"=r.id AND e."issueId" IS NULL
      AND e.kind='artifact_submitted' AND nullif(e.payload->>'title','') IS NOT NULL
    ORDER BY a.id, v.version DESC
  ) versions
)`)

// The delivery envelope sits outside the worker-controlled chunk. Its target
// always belongs to the turn that submitted this report.
const resultColumns = `,
  CASE WHEN page.result AND ${noReply} AND NOT EXISTS (
    SELECT 1 FROM run_chunks prior WHERE prior."runId"=r.id AND prior.chunk->>'type' IN ('text','text-delta')
      AND nullif(btrim(coalesce(prior.chunk->>'delta',prior.chunk->>'text'),${whitespace}),'') IS NOT NULL
  ) THEN r.report->>'summary' END AS summary,
  CASE WHEN page.result AND r.report->>'factoryOutcome'='deliverable' AND r.report->'turnSummary' IS NOT NULL
    THEN (r.report->'turnSummary') || jsonb_build_object(
    'turnRunId',r.id,
    'fileCount',jsonb_array_length(r.report->'filesChanged'),
    'files',jsonb_path_query_array(r.report,'$.filesChanged[0 to 4]')
  ) END AS delivery,
  CASE WHEN page.result AND r.report->>'factoryOutcome'='deliverable' THEN ${documents} END AS documents`

export type ThreadDelivery = { turnRunId: string; fileCount: number; files: string[] } & (TurnCounts | { state: 'reported' | 'tooLarge' })
type TurnDocument = { id: string; title: string; version: number }
export type HistoryChunk = { chunk: Record<string, unknown>; at: Date; copied?: true; delivery?: ThreadDelivery; documents?: TurnDocument[] }

function historyChunks(page: Row[]): HistoryChunk[] {
  const rows = page.filter(row => row.lane === 0)
  const chunks: HistoryChunk[] = chainChunks(rows.map(row => ({
    runId: row.runId, seq: row.seq, at: row.createdAt,
    chunk: row.result ? { type: 'text', id: 'result', text: row.summary?.trim() ?? '' } : row.chunk!,
  })))
  for (const [i, row] of rows.entries()) {
    if (row.delivery) chunks[i].delivery = row.delivery
    if (row.documents?.length) chunks[i].documents = row.documents
  }
  return chunks
}


// Cursors compare ordered membership. Preserve the UUID list while it fits on the wire.
export function threadHistoryKey(runIds: readonly string[]) {
  const ids = runIds.join(',')
  return ids.length <= THREAD_CHAIN_LIMIT ? ids : createHash('sha256').update(ids).digest('base64url')
}

export async function readThreadHistory(runIds: string[], direction: 'latest' | 'before' | 'after', cursor?: ThreadHistoryPosition, direct = false) {
  const order = direction === 'after' ? 'ASC' : 'DESC'
  const compare = direction === 'latest' ? '' : direction === 'before' ? '<' : '>'
  const boundary = compare ? `AND ("createdAt", lane, "runId", seq, id) ${compare} ($3::timestamptz,$4::integer,$5::uuid,$6::integer,$7::uuid)` : ''
  // Sort only event keys. Read the chunk JSON and message bodies for the chosen page.
  const { rows } = await pool.query<Row>(`
    WITH ${direct ? `settled AS (${resultKeys}),` : ''} candidates AS (
      SELECT id, "runId", seq, "createdAt", 0 AS lane, false AS result FROM run_chunks WHERE "runId" = ANY($1::uuid[])
      UNION ALL
      SELECT id, "runId", 0 AS seq, "createdAt", 1 AS lane, false AS result FROM run_messages WHERE "runId" = ANY($1::uuid[])
      ${direct ? 'UNION ALL SELECT id, "runId", seq, "createdAt", lane, result FROM settled' : ''}
    ), page AS (
      SELECT * FROM candidates WHERE true ${boundary}
      ORDER BY "createdAt" ${order}, lane ${order}, "runId" ${order}, seq ${order}, id ${order} LIMIT $2
    )
    SELECT page.*, to_char(page."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at, c.chunk ${direct ? resultColumns : ''}
    FROM page LEFT JOIN run_chunks c ON page.lane = 0 AND NOT page.result AND c.id = page.id
    ${direct ? 'LEFT JOIN settled r ON page.result AND r.id=page.id' : ''}
    ORDER BY page."createdAt" ${order}, page.lane ${order}, page."runId" ${order}, page.seq ${order}, page.id ${order}
  `, [runIds, THREAD_HISTORY_PAGE_SIZE + 1, ...cursor ? [cursor.at, cursor.lane, cursor.runId, cursor.seq, cursor.id] : []])
  const more = rows.length > THREAD_HISTORY_PAGE_SIZE
  const page = rows.slice(0, THREAD_HISTORY_PAGE_SIZE)
  if (direction !== 'after') page.reverse()
  const position = ({ at, lane, runId, seq, id }: Row): ThreadHistoryPosition => ({ at, lane, runId, seq, id })
  return {
    more,
    earliest: page[0] ? position(page[0]) : null,
    latest: page.length ? position(page[page.length - 1]) : null,
    chunks: historyChunks(page),
    messageIds: page.filter(row => row.lane === 1).map(row => row.id),
  }
}

async function historyCount(runIds: string[], direct: boolean): Promise<number> {
  const { rows: [row] } = await pool.query<{ count: number }>(`
    SELECT ((SELECT count(*) FROM run_chunks WHERE "runId" = ANY($1::uuid[]))
      + (SELECT count(*) FROM run_messages WHERE "runId" = ANY($1::uuid[]))
      ${direct ? `+ (SELECT count(*) FROM (${resultKeys}) results)` : ''})::int AS count
  `, [runIds])
  return row.count
}

export async function readLatestThreadHistory(runIds: string[], after: ThreadHistoryInput['after'], direct = false) {
  const chain = threadHistoryKey(runIds)
  if (after?.chain === chain && runIds.includes(after.position.runId)) {
    const [next, count] = await Promise.all([readThreadHistory(runIds, 'after', after.position, direct), historyCount(runIds, direct)])
    // An event inserted before the cursor or a replaced batch invalidates the held window.
    if (!next.more && count === after.count + next.chunks.length + next.messageIds.length) {
      return { ...next, historyPage: { chain, count, before: null, latest: next.latest ?? after.position, append: true } }
    }
  }
  // Count before reading the tail. A racing insert can force a conservative refresh on the next read.
  const count = await historyCount(runIds, direct)
  const newest = await readThreadHistory(runIds, 'latest', undefined, direct)
  return { ...newest, historyPage: { chain, count, before: newest.more ? newest.earliest : null, latest: newest.latest, append: false } }
}
