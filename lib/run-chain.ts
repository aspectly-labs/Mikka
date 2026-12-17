import { ORIGIN, PARENT, runChainSql, RUN_CHAIN_MAX_DEPTH, UUID } from './threads/history-sql'
import { foldChains, selectAttempts, type RunChain } from './threads/attempt-projection'
export type { RunChain, RunAttempt } from './threads/attempt-projection'
import { UNFINISHED_RUN_STATUSES } from './agent-run-statuses'

/**
 * Run chains (BE-18), the GitHub Actions run_id + run_attempt model. A run's parent is
 * the run it resumes after an answered Factory question ("questionContinuation"->>'originRunId'),
 * the run it reruns ("retryOf") or the run of the same thread it goes on from after a new
 * dispatch ("continuesRunId", lib/thread-dispatch.ts); a chain is a root and every run reachable from it.
 *
 * Persisted Threads group attempts by thread_id. Only legacy histories
 * depend on the depth-limited walk. Attempts are ordered by createdAt then
 * uuid; the last one is latestRunId (deterministic on ties).
 * Reads are plain SELECTs: no row locks.
 */
export interface RunChainQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>
}

export { RUN_CHAIN_MAX_DEPTH }

export function isRunChainRootSql(alias: string) {
  return `NOT EXISTS (SELECT 1 FROM agent_runs parent WHERE ${PARENT(alias, 'parent', ORIGIN(alias))})`
}

export { runChainSql }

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
    FROM assigned a JOIN roots ON roots.root = a.root JOIN agent_runs x ON x.id = a.id
    ORDER BY a.root,(a.id=a.root) DESC,x."createdAt",x.id`, [issueId, [...userIds], limit, RUN_CHAIN_MAX_DEPTH])
  return foldChains(rows)
}

/** Roots started in the period, among these bots; retries and continuations share one root. */
export async function listBotRunRoots(q: RunChainQueryable, botIds: readonly string[], start: Date, end: Date): Promise<Array<{ rootRunId: string; botId: string; createdAt: Date }>> {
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

/** Shared by chain readers and lifecycle mutations. Uses run ID, owner and depth as $1–$3. */
export function selectedChainSql() {
  return `start AS (
      SELECT "issueId","workspaceId",thread_id FROM agent_runs WHERE id = $1::uuid AND "userId" = $2 AND "workspaceId" IS NOT NULL
    ), ${runChainSql(`r."userId" = $2 AND EXISTS (SELECT 1 FROM start s WHERE r."issueId" IS NOT DISTINCT FROM s."issueId" AND r."workspaceId"=s."workspaceId")`,
      '$3', '(SELECT thread_id FROM start)')},
    selected AS (
      SELECT * FROM assigned WHERE root = (SELECT root FROM assigned WHERE id = $1::uuid)
    )`
}

/** The whole chain containing `runId`, if `userId` owns that run; null otherwise. */
export async function readRunChain(q: RunChainQueryable, userId: string, runId: string): Promise<RunChain | null> {
  if (!new RegExp(UUID.slice(1, -1)).test(runId)) return null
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
 * - unknown run, or not the caller's → notFound (404, `runNotFound`);
 * - nothing unfinished from the requested run onward → chainEnded (409, `runChainEnded`,
 *   with latestRunId). Never a silent no-op.
 * Only the caller's own chain on one issue is considered, so another chain is never reached.
 */
export async function resolveStopTargets(q: RunChainQueryable, userId: string, runId: string): Promise<StopTargets> {
  const chain = await readRunChain(q, userId, runId)
  if (!chain) return { kind: 'notFound' }
  const from = chain.attempts.findIndex(attempt => attempt.runId === runId)
  const runIds = chain.attempts.slice(from).filter(attempt => (UNFINISHED_RUN_STATUSES as readonly string[]).includes(attempt.status)).map(attempt => attempt.runId)
  return runIds.length ? { kind: 'stop', runIds, latestRunId: chain.latestRunId } : { kind: 'chainEnded', latestRunId: chain.latestRunId }
}
