import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns, issues } from '@/lib/db/schema'
import { FACTORY_STAGES, type FactoryStage } from '../factory/contract'
import { hasNativeThreadGoal, type ThreadGoalDefinition } from '@mikka/protocol/run'
import { readRunFailure, type RunFailure } from '@mikka/protocol/run-failure'
import { readCompactRunFailure, type CompactRunFailure } from '../run-failure-view'
import { UNFINISHED_RUN_STATUSES } from '../agent-run-statuses'
import { ORIGIN, PARENT, runChainSql, RUN_CHAIN_MAX_DEPTH, selectedChainSql, UUID } from './history-sql'

export interface ThreadQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>
}

const dialect = new PgDialect()
const UUID_RE = new RegExp(UUID.slice(1, -1))

/**
 * Direct `thread_id`-first lookup for all runs belonging to the caller's thread.
 *
 * - Modern threads carry a persisted `thread_id` on `agent_runs` and resolve via
 *   one indexed query (`WHERE thread_id = $1`) with zero recursive CTE overhead,
 *   fenced to the anchor's owner, workspace, and `"issueId"` parity and ordered
 *   root-first so timestamp ties never flip `rootRunId` to a child continuation.
 * - Pre-migration rows whose `thread_id IS NULL` fall back to a bounded lineage
 *   query shared with lifecycle mutations and full history reads.
 */
export async function readThreadRunIds(
  q: ThreadQueryable,
  userId: string,
  runId: string,
): Promise<{ rootRunId: string; runIds: string[]; threadId: string | null } | null> {
  if (!UUID_RE.test(runId)) return null
  const normalizedRunId = runId.toLowerCase()
  const anchorStmt = dialect.sqlToQuery(sql`
    SELECT id::text AS id, thread_id::text AS "threadId", "workspaceId"::text AS "workspaceId", "issueId"::text AS "issueId"
    FROM ${agentRuns}
    WHERE id=${normalizedRunId} AND "userId"=${userId}`)
  const { rows: [anchor] } = await q.query(anchorStmt.sql, anchorStmt.params)
  if (!anchor || typeof anchor.workspaceId !== 'string') return null
  const threadId = typeof anchor.threadId === 'string' ? anchor.threadId : null
  const statement = threadId
    ? dialect.sqlToQuery(sql`
      SELECT id::text AS id
      FROM ${agentRuns}
      WHERE thread_id=${threadId}
        AND "userId"=${userId}
        AND "workspaceId"=${anchor.workspaceId}
        AND "issueId" IS NOT DISTINCT FROM ${anchor.issueId}::uuid
      ORDER BY ("retryOf" IS NULL AND "continuesRunId" IS NULL AND ("questionContinuation"->>'originRunId') IS NULL) DESC, "createdAt" ASC, id ASC`)
    : {
        sql: `WITH RECURSIVE ${selectedChainSql()}
          SELECT s.id::text AS id, s."depthExceeded"
          FROM selected s JOIN runs r ON r.id = s.id
          WHERE r."workspaceId"=$4 AND r."issueId" IS NOT DISTINCT FROM $5::uuid
          ORDER BY (s.id = s.root) DESC, r."createdAt", s.id`,
        params: [normalizedRunId, userId, RUN_CHAIN_MAX_DEPTH, anchor.workspaceId, anchor.issueId],
      }
  const { rows } = await q.query(statement.sql, statement.params)
  if (rows.some(row => row.depthExceeded)) throw new Error('runChainDepthExceeded')
  const runIds = rows.map(row => String(row.id).toLowerCase())
  if (!runIds.includes(normalizedRunId)) return null
  return { rootRunId: runIds[0]!, runIds, threadId }
}

/** Direct `thread_id`-first lookup for a thread's canonical root run ID. */
export async function readThreadRootRunId(
  q: ThreadQueryable,
  userId: string,
  runId: string,
): Promise<string | null> {
  const found = await readThreadRunIds(q, userId, runId)
  return found?.rootRunId ?? null
}

interface RunAttempt {
  pauseReason?: import('../task-state').TaskStateRun['pauseReason']
  failureDetails?: RunFailure | CompactRunFailure | null
  runId: string
  nativeGoal?: true
  /** 1-based, in chain order: the root is attempt 1. */
  attempt: number
  status: string
  /** How it came out once it ended (R-52); null while running or not judged yet. */
  outcome?: string | null
  /** The Factory stage this run works on (factory_attempts.stage), when the run is a Factory attempt. */
  stage?: FactoryStage | null
  stopRequestedAt: Date | null
  createdAt: Date
  finishedAt: Date | null
}

export interface RunChain {
  threadId?: string
  rootRunId: string
  codexPlanEnabled?: true
  /** The chain's newest run: what status and send act on. */
  latestRunId: string
  attempts: RunAttempt[]
}

// Chain lists must not transfer the private response text from any attempt.
const COMPACT_FAILURE = `CASE WHEN jsonb_typeof(x."failureDetails")='object' AND x."failureDetails"->>'schemaVersion'='1' THEN
  jsonb_build_object('schemaVersion',x."failureDetails"->'schemaVersion','code',x."failureDetails"->'code',
    'category',x."failureDetails"->'category','runId',x."failureDetails"->'runId',
    'occurredAt',x."failureDetails"->'occurredAt','appVersion',x."failureDetails"->'appVersion') ||
  jsonb_strip_nulls(jsonb_build_object('detail',x."failureDetails"->'detail','provider',x."failureDetails"->'provider',
    'status',x."failureDetails"->'status','recovery',x."failureDetails"->'recovery')) END`
const selectAttempts = (ownerDetail = false) => `a."depthExceeded", a.root::text AS "rootRunId", x.id::text AS "runId", x.status, x.outcome, x."pauseReason",
  x.thread_id AS "threadId", x."stopRequestedAt", x."createdAt", x."finishedAt", ${ownerDetail ? 'x."failureDetails"' : COMPACT_FAILURE} AS "failureDetails",
  (SELECT fa.stage FROM factory_attempts fa WHERE fa."runId" = x.id) AS "factoryStage"${ownerDetail ? `,
  jsonb_build_object('harness', x."agentDefinition"->'harness', 'followUpControl', x."agentDefinition"->'followUpControl',
    'codexGoal', x."agentDefinition"->>'codexGoal' IS NOT NULL) AS "goalDefinition"` : ''}`

/**
 * The newest `limit` chains on an issue among `userIds`' runs. Runs are folded by root
 * first and the limit applies to roots, so continuations and reruns never use up a slot.
 */
export async function listIssueRunChains(q: ThreadQueryable, issueId: string, userIds: readonly string[], limit: number): Promise<RunChain[]> {
  const scope = dialect.sqlToQuery(sql`r."issueId" = $1 AND r."userId" = ANY($2::text[])
      AND r."threadRelation" IS DISTINCT FROM 'side'
      AND EXISTS (SELECT 1 FROM ${issues} i WHERE i.id=r."issueId" AND i."ownershipState"='bound' AND i."workspaceId"=r."workspaceId")`).sql
  const { rows } = await q.query(`
    WITH RECURSIVE ${runChainSql(scope, '$4')},
    roots AS (
      SELECT DISTINCT a.root, n."createdAt" FROM assigned a JOIN runs n ON n.id = a.root
      ORDER BY n."createdAt" DESC, a.root DESC LIMIT $3
    )
    SELECT ${selectAttempts()}, roots."createdAt" AS "rootCreatedAt"
    FROM assigned a JOIN roots ON roots.root = a.root JOIN agent_runs x ON x.id = a.id
    ORDER BY a.root,(a.id=a.root) DESC,x."createdAt",x.id`, [issueId, [...userIds], limit, RUN_CHAIN_MAX_DEPTH])
  return foldChains(rows)
}

/** Roots started in the period, among these bots; retries and continuations share one root. */
export async function listBotRunRoots(q: ThreadQueryable, botIds: readonly string[], start: Date, end: Date): Promise<Array<{ rootRunId: string; botId: string; createdAt: Date }>> {
  if (!botIds.length) return []
  // Only this month's candidates seed the walk. Follow parent keys across
  // Bot and month boundaries, deduplicating shared ancestors and cycles.
  // Include the complete binding for validation without pulling in unrelated
  // task-free histories in the same workspace.
  const links = (alias: string) => `${alias}.id,${alias}.thread_id,${alias}."userId",${alias}."workspaceId",
    ${alias}."issueId",${ORIGIN(alias)} AS origin,${alias}."retryOf",${alias}."continuesRunId"`
  const { rows } = await q.query(`
    WITH RECURSIVE candidates AS (
      SELECT ${links('r')}
      FROM agent_runs r WHERE r."botId" = ANY($1::uuid[]) AND r."workspaceId" IS NOT NULL
        AND r."createdAt" >= $2::timestamptz AND r."createdAt" < $3::timestamptz
    ), ancestry AS (
      SELECT * FROM candidates
      UNION
      SELECT ${links('p')} FROM ancestry c JOIN agent_runs p ON ${PARENT('c', 'p')}
    ), bindings AS (
      SELECT DISTINCT thread_id,"userId","workspaceId","issueId" FROM ancestry WHERE thread_id IS NOT NULL
    ), ${runChainSql(`r.id IN (SELECT id FROM ancestry) OR EXISTS (
      SELECT 1 FROM bindings b WHERE b.thread_id=r.thread_id AND b."userId"=r."userId"
        AND b."workspaceId"=r."workspaceId" AND b."issueId" IS NOT DISTINCT FROM r."issueId")`, '$4')},
    period AS (
      SELECT a.* FROM assigned a JOIN candidates c ON c.id=a.id
    )
    SELECT DISTINCT root.id::text AS "rootRunId", root."botId", root."createdAt", false AS "depthExceeded"
    FROM period a JOIN agent_runs root ON root.id = a.root JOIN candidates c ON c.id=root.id
    WHERE NOT a."depthExceeded"
    UNION ALL
    SELECT NULL::text, NULL::uuid, NULL::timestamptz, true WHERE EXISTS (SELECT 1 FROM period WHERE "depthExceeded")`, [[...botIds], start, end, RUN_CHAIN_MAX_DEPTH])
  if (rows.some(row => row.depthExceeded)) throw new Error('runChainDepthExceeded')
  return rows.map(row => ({ rootRunId: String(row.rootRunId), botId: String(row.botId), createdAt: row.createdAt as Date }))
}

function foldChains(rows: Record<string, unknown>[]): RunChain[] {
  if (rows.some(row => row.depthExceeded)) throw new Error('runChainDepthExceeded')
  const byRoot = new Map<string, { rootCreatedAt: Date; runs: Omit<RunAttempt, 'attempt'>[]; bindings: Set<string> }>()
  for (const row of rows) {
    const root = String(row.rootRunId)
    const entry = byRoot.get(root) ?? { rootCreatedAt: row.rootCreatedAt as Date, runs: [], bindings: new Set<string>() }
    if (typeof row.threadId === 'string') entry.bindings.add(row.threadId)
    const failureDetails = readRunFailure(row.failureDetails) ?? readCompactRunFailure(row.failureDetails)
    const pauseReason = row.pauseReason === 'human_control' || row.pauseReason === 'quota_exhausted' ? row.pauseReason : null
    const stage = typeof row.factoryStage === 'string' && (FACTORY_STAGES as readonly string[]).includes(row.factoryStage) ? row.factoryStage as FactoryStage : null
    const nativeGoal = hasNativeThreadGoal(row.goalDefinition as ThreadGoalDefinition | undefined)
    entry.runs.push({ ...(nativeGoal ? { nativeGoal: true as const } : {}), ...(pauseReason ? { pauseReason } : {}), ...(failureDetails ? { failureDetails } : {}), ...(stage ? { stage } : {}), runId: String(row.runId), status: String(row.status), outcome: (row.outcome as string | null) ?? null, stopRequestedAt: (row.stopRequestedAt as Date | null) ?? null, createdAt: row.createdAt as Date, finishedAt: (row.finishedAt as Date | null) ?? null })
    byRoot.set(root, entry)
  }
  // PostgreSQL orders attempts before pg converts microseconds to JS milliseconds.
  return [...byRoot.entries()]
    .sort(([ra, a], [rb, b]) => b.rootCreatedAt.getTime() - a.rootCreatedAt.getTime() || (rb < ra ? -1 : rb > ra ? 1 : 0))
    .map(([rootRunId, { runs, bindings }]) => {
      const attempts = runs.map((run, index) => ({ ...run, attempt: index + 1 }))
      const [threadId] = bindings
      return { ...(bindings.size === 1 && threadId ? { threadId } : {}), rootRunId, latestRunId: attempts.at(-1)!.runId, attempts }
    })
}

/** The whole chain containing `runId`, if `userId` owns that run; null otherwise. */
export async function readRunChain(q: ThreadQueryable, userId: string, runId: string): Promise<RunChain | null> {
  if (!UUID_RE.test(runId)) return null
  const { rows } = await q.query(`
    WITH RECURSIVE ${selectedChainSql()}
    SELECT ${selectAttempts(true)}, now() AS "rootCreatedAt", root."codexPlanEnabled"
    FROM selected a JOIN agent_runs x ON x.id = a.id JOIN agent_runs root ON root.id = a.root
    ORDER BY (a.id=a.root) DESC,x."createdAt",x.id`, [runId, userId, RUN_CHAIN_MAX_DEPTH])
  const [chain] = foldChains(rows)
  if (!chain || !chain.attempts.some(attempt => attempt.runId === runId)) return null
  return rows[0]?.codexPlanEnabled === true ? { ...chain, codexPlanEnabled: true } : chain
}

/** Read one checkpoint for the authorized chain without transporting every
 * attempt or issuing another query for its ids. A malformed chain still fails
 * before checkpoint content is read. */
export async function readRunChainCheckpoint(q: ThreadQueryable, userId: string, runId: string): Promise<{
  runIds: string[]
  checkpoint: { patch: Buffer; unavailableReason: string | null } | null
}> {
  if (!UUID_RE.test(runId)) return { runIds: [], checkpoint: null }
  const { rows: [row] } = await q.query(`
    WITH RECURSIVE ${selectedChainSql()}, grouped AS (
      SELECT coalesce(array_agg(id::text ORDER BY id), ARRAY[]::text[]) AS "runIds",
        coalesce(bool_or("depthExceeded"), false) AS "depthExceeded" FROM selected
    )
    SELECT grouped."runIds", grouped."depthExceeded", checkpoint.patch, checkpoint."unavailableReason"
    FROM grouped LEFT JOIN LATERAL (
      SELECT patch,"unavailableReason" FROM run_checkpoints
      WHERE NOT grouped."depthExceeded" AND "runId"=ANY(grouped."runIds"::uuid[])
      ORDER BY "updatedAt" DESC LIMIT 1
    ) checkpoint ON true`, [runId, userId, RUN_CHAIN_MAX_DEPTH])
  if (row.depthExceeded) throw new Error('runChainDepthExceeded')
  return {
    runIds: row.runIds as string[],
    checkpoint: row.patch === null ? null : { patch: row.patch as Buffer, unavailableReason: row.unavailableReason as string | null },
  }
}

export type StopTargets =
  | { kind: 'stop'; runIds: string[]; latestRunId: string }
  | { kind: 'notFound' }
  | { kind: 'chainEnded'; latestRunId: string }

/**
 * What a stop on `runId` stops (Tech Lead, BE-18): the requested run and every later attempt
 * of its chain that is still unfinished. A(succeeded)→B(running)→C(running): stop B stops B
 * and C; stop A stops B and C. B(running)→C(ended): stop B stops only B.
 * - unknown run, or not the caller's → notFound (404, `runNotFound`);
 * - nothing unfinished from the requested run onward → chainEnded (409, `runChainEnded`,
 *   with latestRunId). Never a silent no-op.
 * Only the caller's own chain on one issue is considered, so another chain is never reached.
 */
export async function resolveStopTargets(q: ThreadQueryable, userId: string, runId: string): Promise<StopTargets> {
  const chain = await readRunChain(q, userId, runId)
  if (!chain) return { kind: 'notFound' }
  const from = chain.attempts.findIndex(attempt => attempt.runId === runId)
  const runIds = chain.attempts.slice(from).filter(attempt => (UNFINISHED_RUN_STATUSES as readonly string[]).includes(attempt.status)).map(attempt => attempt.runId)
  return runIds.length ? { kind: 'stop', runIds, latestRunId: chain.latestRunId } : { kind: 'chainEnded', latestRunId: chain.latestRunId }
}
