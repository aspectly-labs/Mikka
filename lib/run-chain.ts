import { ORIGIN, PARENT, RUN_CHAIN_MAX_DEPTH, UUID } from './threads/history-sql'
import { FACTORY_STAGES, type FactoryStage } from './factory/contract'
import { hasNativeThreadGoal, type ThreadGoalDefinition } from '@mikka/protocol/run'
import { readRunFailure, type RunFailure } from '@mikka/protocol/run-failure'
import { readCompactRunFailure, type CompactRunFailure } from './run-failure-view'
import { UNFINISHED_RUN_STATUSES } from './agent-run-statuses'

/**
 * Run chains (BE-18), the GitHub Actions run_id + run_attempt model. A run's parent is
 * the run it resumes after an answered Factory question ("questionContinuation"->>'originRunId'),
 * the run it reruns ("retryOf") or the run of the same thread it goes on from after a new
 * dispatch ("continuesRunId", lib/thread-dispatch.ts); a chain is a root and every run reachable from it.
 *
 * No chain column: chains are resolved on the read path with a recursive CTE
 * over those links. A link counts only between runs of the same owner, issue
 * and non-null persisted workspace, including task-free historical runs.
 * Recursion has a depth limit of 64. Chains that
 * exceed it are rejected, including corrupt cycles; no path arrays or fallback
 * roots are maintained. Within a chain, attempts are ordered by createdAt then
 * uuid; the last one is latestRunId (deterministic on ties).
 * History reads do not lock rows. Interactive Stop resolves against one locked visible anchor.
 */
export interface RunChainQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>
}

export { RUN_CHAIN_MAX_DEPTH }

export interface RunAttempt {
  pauseReason?: import('./task-state').TaskStateRun['pauseReason']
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


export function isRunChainRootSql(alias: string) {
  return `NOT EXISTS (SELECT 1 FROM agent_runs parent WHERE ${PARENT(alias, 'parent', ORIGIN(alias))})`
}

/**
 * Every run in scope with its chain root. `scope` filters agent_runs aliased `r`;
 * parameters $1..$n belong to the caller, `depth` is the depth-cap placeholder.
 */
export function runChainSql(scope: string, depth: string) {
  return `
    runs AS (
      SELECT r.id, r."userId", r."issueId", r."workspaceId", r."createdAt", ${ORIGIN('r')} AS origin, r."retryOf", r."continuesRunId" FROM agent_runs r WHERE ${scope}
    ), edges AS (
      SELECT DISTINCT c.id AS child, p.id AS parent FROM runs c JOIN runs p
        ON ${PARENT('c', 'p')}
    ), up AS (
      SELECT id AS start, id AS node, 0 AS depth FROM runs
      UNION
      SELECT u.start, e.parent, u.depth + 1
      FROM up u JOIN edges e ON e.child = u.node
      WHERE u.depth < ${depth}
    ), assigned AS (
      SELECT DISTINCT ON (u.start) u.start AS id, u.node AS root,
        EXISTS (SELECT 1 FROM up tail JOIN edges e ON e.child=tail.node
          WHERE tail.start=u.start AND tail.depth=${depth}) AS "depthExceeded"
      FROM up u JOIN runs n ON n.id = u.node
      ORDER BY u.start, u.depth DESC, n."createdAt", n.id
    )`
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
export async function listIssueRunChains(q: RunChainQueryable, issueId: string, userIds: readonly string[], limit: number): Promise<RunChain[]> {
  const { rows } = await q.query(`
    WITH RECURSIVE ${runChainSql(`r."issueId" = $1 AND r."userId" = ANY($2::text[])
      AND r."threadRelation" IS DISTINCT FROM 'side'
      AND EXISTS (SELECT 1 FROM issues i WHERE i.id=r."issueId" AND i."ownershipState"='bound' AND i."workspaceId"=r."workspaceId")`, '$4')},
    roots AS (
      SELECT DISTINCT a.root, n."createdAt" FROM assigned a JOIN runs n ON n.id = a.root
      ORDER BY n."createdAt" DESC, a.root DESC LIMIT $3
    )
    SELECT ${selectAttempts()}, roots."createdAt" AS "rootCreatedAt"
    FROM assigned a JOIN roots ON roots.root = a.root JOIN agent_runs x ON x.id = a.id`, [issueId, [...userIds], limit, RUN_CHAIN_MAX_DEPTH])
  return foldChains(rows)
}

/** Roots started in the period, among these bots; retries and continuations share one root. */
export async function listBotRunRoots(q: RunChainQueryable, botIds: readonly string[], start: Date, end: Date): Promise<Array<{ rootRunId: string; botId: string; createdAt: Date }>> {
  if (!botIds.length) return []
  // Only month-local runs seed the walk. Parents may belong to another bot or
  // month, so resolve them by primary key without widening the visible result.
  const { rows } = await q.query(`
    WITH RECURSIVE up AS (
      SELECT r.id AS start, r.id AS node, r."userId", r."issueId", r."workspaceId", r."createdAt", ${ORIGIN('r')} AS origin, r."retryOf", r."continuesRunId", 0 AS depth
      FROM agent_runs r WHERE r."botId" = ANY($1::uuid[]) AND r."workspaceId" IS NOT NULL AND r."createdAt" >= $2::timestamptz AND r."createdAt" < $3::timestamptz
      UNION
      SELECT u.start, p.id, p."userId", p."issueId", p."workspaceId", p."createdAt", ${ORIGIN('p')}, p."retryOf", p."continuesRunId", u.depth + 1
      FROM up u JOIN agent_runs p ON ${PARENT('u', 'p')}
      WHERE u.depth < $4
    ), assigned AS (
      SELECT DISTINCT ON (u.start) u.node AS root,
        EXISTS (SELECT 1 FROM up tail JOIN agent_runs p ON ${PARENT('tail', 'p')}
          WHERE tail.start = u.start AND tail.depth = $4) AS "depthExceeded"
      FROM up u ORDER BY u.start, u.depth DESC, u."createdAt", u.node
    )
    SELECT DISTINCT root.id::text AS "rootRunId", root."botId", root."createdAt", false AS "depthExceeded"
    FROM assigned a JOIN agent_runs root ON root.id = a.root
    WHERE NOT a."depthExceeded" AND root."botId" = ANY($1::uuid[]) AND root."createdAt" >= $2::timestamptz AND root."createdAt" < $3::timestamptz
    UNION ALL
    SELECT NULL::text, NULL::uuid, NULL::timestamptz, true WHERE EXISTS (SELECT 1 FROM assigned WHERE "depthExceeded")`, [[...botIds], start, end, RUN_CHAIN_MAX_DEPTH])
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
  const order = (a: { createdAt: Date; runId: string }, b: { createdAt: Date; runId: string }) => a.createdAt.getTime() - b.createdAt.getTime() || (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0)
  return [...byRoot.entries()]
    .sort(([ra, a], [rb, b]) => b.rootCreatedAt.getTime() - a.rootCreatedAt.getTime() || (rb < ra ? -1 : rb > ra ? 1 : 0))
    .map(([rootRunId, { runs, bindings }]) => {
      const rest = runs.filter(run => run.runId !== rootRunId).sort(order)
      const attempts = [...runs.filter(run => run.runId === rootRunId), ...rest].map((run, index) => ({ ...run, attempt: index + 1 }))
      const [threadId] = bindings
      return { ...(bindings.size === 1 && threadId ? { threadId } : {}), rootRunId, latestRunId: attempts.at(-1)!.runId, attempts }
    })
}

/** Shared chain query: run ID, owner, depth as $1–$3; Stop adds its workspace as $4. */
export function selectedChainSql(stopAnchor = false) {
  const anchor = stopAnchor ? ' AND "workspaceId" = $4::uuid AND "deletedAt" IS NULL FOR SHARE' : ''
  return `start AS (
      SELECT "issueId","workspaceId" FROM agent_runs WHERE id = $1::uuid AND "userId" = $2 AND "workspaceId" IS NOT NULL${anchor}
    ), ${runChainSql(`r."userId" = $2 AND EXISTS (SELECT 1 FROM start s WHERE r."issueId" IS NOT DISTINCT FROM s."issueId" AND r."workspaceId"=s."workspaceId")`, '$3')},
    selected AS (
      SELECT * FROM assigned WHERE root = (SELECT root FROM assigned WHERE id = $1::uuid)
    )`
}

async function readAnchoredChain(q: RunChainQueryable, userId: string, runId: string, stopWorkspaceId?: string): Promise<RunChain | null> {
  if (!new RegExp(UUID.slice(1, -1)).test(runId)) return null
  const stop = stopWorkspaceId !== undefined
  const { rows } = await q.query(`
    WITH RECURSIVE ${selectedChainSql(stop)}
    SELECT ${selectAttempts(true)}, now() AS "rootCreatedAt", root."codexPlanEnabled"
    FROM selected a JOIN agent_runs x ON x.id = a.id JOIN agent_runs root ON root.id = a.root`,
  stop ? [runId, userId, RUN_CHAIN_MAX_DEPTH, stopWorkspaceId] : [runId, userId, RUN_CHAIN_MAX_DEPTH])
  const [chain] = foldChains(rows)
  if (!chain || !chain.attempts.some(attempt => attempt.runId === runId)) return null
  return rows[0]?.codexPlanEnabled === true ? { ...chain, codexPlanEnabled: true } : chain
}

/** The whole chain containing `runId`, if `userId` owns that run; null otherwise. */
export function readRunChain(q: RunChainQueryable, userId: string, runId: string): Promise<RunChain | null> {
  return readAnchoredChain(q, userId, runId)
}

/** Read one checkpoint for the authorized chain without transporting every
 * attempt or issuing another query for its ids. A malformed chain still fails
 * before checkpoint content is read. */
export async function readRunChainCheckpoint(q: RunChainQueryable, userId: string, runId: string): Promise<{
  runIds: string[]
  checkpoint: { patch: Buffer; unavailableReason: string | null } | null
}> {
  if (!new RegExp(UUID.slice(1, -1)).test(runId)) return { runIds: [], checkpoint: null }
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
 * - hidden/unknown run, or not the caller's → notFound (404, `runNotFound`);
 * - nothing unfinished from the requested run onward → chainEnded (409, `runChainEnded`,
 *   with latestRunId). Never a silent no-op.
 * Only the caller's own chain on one issue is considered, so another chain is never reached.
 */
export async function resolveStopTargets(q: RunChainQueryable, userId: string, runId: string, workspaceId: string): Promise<StopTargets> {
  // Delete/Undo update this same anchor row. Prove current visibility before
  // reaching descendants within this statement, without locking its history.
  const chain = await readAnchoredChain(q, userId, runId, workspaceId)
  if (!chain) return { kind: 'notFound' }
  const from = chain.attempts.findIndex(attempt => attempt.runId === runId)
  const runIds = chain.attempts.slice(from).filter(attempt => (UNFINISHED_RUN_STATUSES as readonly string[]).includes(attempt.status)).map(attempt => attempt.runId)
  return runIds.length ? { kind: 'stop', runIds, latestRunId: chain.latestRunId } : { kind: 'chainEnded', latestRunId: chain.latestRunId }
}
