import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns, issues } from '@/lib/db/schema'
import { historyModelLabel } from '../history-model'
import { observedRunModel } from '../issue-thread-list-projection'
import { jsonbPath, jsonbText } from '../primitives/jsonb-predicates'
import { isFactoryStage, type FactoryStage } from '../factory/contract'
import { publicThreadTurn, type ThreadFactoryFlow, type ThreadTurnEvidence } from '../factory/thread-turn'
import { directEvidenceSql } from '../factory/direct-turn-sql'
import { hasNativeThreadGoal, type ThreadGoalDefinition } from '@mikka/protocol/run'
import { readRunFailure, type RunFailure } from '@mikka/protocol/run-failure'
import { readCompactRunFailure, runFailureBrief, type CompactRunFailure } from '../run-failure-projection'
import { runDeviceOffline } from '../task-state-query'
import { UNFINISHED_RUN_STATUSES } from '../agent-run-statuses'
import { LIVE_ID } from '@mikka/protocol/live'
import { runChainSql, selectedChainSql } from './history-sql'

export interface ThreadQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>
}

const dialect = new PgDialect()

/** Read the anchor and its ordered members in one snapshot. */
export async function readThreadRunIds(
  q: ThreadQueryable,
  userId: string,
  runId: string,
): Promise<{ rootRunId: string; runIds: string[]; threadId: string } | null> {
  if (!LIVE_ID.test(runId)) return null
  const { rows: [thread] } = await q.query(`
    WITH RECURSIVE ${selectedChainSql()}
    SELECT a.root AS "rootRunId", a.thread_id AS "threadId",
      array_agg(a.id ORDER BY (a.id=a.root) DESC,a."createdAt",a.id) AS "runIds"
    FROM assigned a GROUP BY a.root,a.thread_id`, [runId, userId])
  return thread ? { rootRunId: thread.rootRunId as string, runIds: thread.runIds as string[], threadId: thread.threadId as string } : null
}

/** Direct `thread_id`-first lookup for a thread's canonical root run ID. */
export async function readThreadRootRunId(
  q: ThreadQueryable,
  userId: string,
  runId: string,
): Promise<string | null> {
  if (!LIVE_ID.test(runId)) return null
  const { rows: [row] } = await q.query(`
    WITH RECURSIVE ${selectedChainSql()}
    SELECT root FROM assigned WHERE id=$1::uuid`, [runId, userId])
  return row ? row.root as string : null
}

interface RunAttempt {
  pauseReason?: import('../task-state').TaskStateRun['pauseReason']
  failureDetails?: RunFailure | CompactRunFailure | null
  runId: string
  modelLabel?: string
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
  threadId: string
  rootRunId: string
  codexPlanEnabled?: true
  factoryFlow?: ThreadFactoryFlow
  /** The chain's newest run: what status and send act on. */
  latestRunId: string
  attempts: RunAttempt[]
}

const DEVICE_OFFLINE = dialect.sqlToQuery(runDeviceOffline).sql

// Chain lists must not transfer the private response text from any attempt.
const selectAttempts = (ownerDetail = false) => dialect.sqlToQuery(sql`
  a.root::text AS "rootRunId", ${agentRuns.id}::text AS "runId", ${agentRuns.status}, ${agentRuns.outcome}, ${agentRuns.pauseReason},
  a.thread_id AS "threadId", ${agentRuns.stopRequestedAt}, ${agentRuns.createdAt}, ${agentRuns.finishedAt},
  ${ownerDetail ? agentRuns.failureDetails : runFailureBrief} AS "failureDetails",
  (SELECT fa.stage FROM factory_attempts fa WHERE fa."runId"=${agentRuns.id}) AS "factoryStage"${ownerDetail ? sql`,
  ${observedRunModel} AS "observedModel",
  jsonb_build_object('harness', ${jsonbPath(agentRuns.agentDefinition, 'harness')},
    'followUpControl', ${jsonbPath(agentRuns.agentDefinition, 'followUpControl')},
    'codexGoal', ${jsonbText(agentRuns.agentDefinition, 'codexGoal')} IS NOT NULL) AS "goalDefinition"` : sql``}`).sql

/**
 * The newest `limit` chains on an issue among `userIds`' runs. Runs are folded by root
 * first and the limit applies to roots, so continuations and reruns never use up a slot.
 */
export async function listIssueRunChains(q: ThreadQueryable, issueId: string, userIds: readonly string[], limit: number): Promise<RunChain[]> {
  const scope = dialect.sqlToQuery(sql`r."issueId" = $1 AND r."userId" = ANY($2::text[])
      AND r."threadRelation" IS DISTINCT FROM 'side' AND r."threadRelation" IS DISTINCT FROM 'fork'
      AND EXISTS (SELECT 1 FROM ${issues} i WHERE i.id=r."issueId" AND i."ownershipState"='bound' AND i."workspaceId"=r."workspaceId")`).sql
  const { rows } = await q.query(`
    WITH RECURSIVE ${runChainSql(scope)},
    roots AS (
      SELECT b.root, n."createdAt" FROM bound_roots b JOIN runs n ON n.id = b.root
      ORDER BY n."createdAt" DESC, b.root DESC LIMIT $3
    )
    SELECT ${selectAttempts()}
    FROM assigned a JOIN roots ON roots.root = a.root JOIN agent_runs ON agent_runs.id = a.id
    ORDER BY roots."createdAt" DESC,a.root DESC,(a.id=a.root) DESC,agent_runs."createdAt",agent_runs.id`, [issueId, [...userIds], limit])
  return foldChains(rows)
}

/** Roots started in the period, among these bots; retries and continuations share one root. */
export async function listBotRunRoots(q: ThreadQueryable, botIds: readonly string[], start: Date, end: Date): Promise<Array<{ rootRunId: string; botId: string; createdAt: Date }>> {
  if (!botIds.length) return []
  const { rows } = await q.query(`
    WITH RECURSIVE candidates AS (
      SELECT id,thread_id,"botId","createdAt" FROM agent_runs
      WHERE "botId"=ANY($1::uuid[]) AND thread_id IS NOT NULL AND kind<>'group_chat'
        AND "createdAt">=$2 AND "createdAt"<$3
    ), ${runChainSql('r.thread_id IN (SELECT thread_id FROM candidates)')}
    SELECT c.id::text AS "rootRunId",c."botId",c."createdAt"
    FROM candidates c JOIN bound_roots b ON b.root=c.id`, [[...botIds], start, end])
  return rows.map(row => ({ rootRunId: String(row.rootRunId), botId: String(row.botId), createdAt: row.createdAt as Date }))
}

function foldChains(rows: Record<string, unknown>[]): RunChain[] {
  // SQL keeps each root together and orders attempts before timestamps lose microseconds.
  const chains: RunChain[] = []
  for (const row of rows) {
    const root = String(row.rootRunId)
    const runId = String(row.runId)
    let chain = chains.at(-1)
    if (chain?.rootRunId !== root) {
      chain = { rootRunId: root, threadId: row.threadId as string, latestRunId: runId, attempts: [] }
      chains.push(chain)
    } else chain.latestRunId = runId
    const failureDetails = readRunFailure(row.failureDetails) ?? readCompactRunFailure(row.failureDetails)
    const pauseReason = row.pauseReason === 'human_control' || row.pauseReason === 'quota_exhausted' ? row.pauseReason : null
    const stage = isFactoryStage(row.factoryStage) ? row.factoryStage : null
    const nativeGoal = hasNativeThreadGoal(row.goalDefinition as ThreadGoalDefinition | undefined)
    const modelLabel = historyModelLabel(row.observedModel)
    chain.attempts.push({
      attempt: chain.attempts.length + 1, ...(modelLabel ? { modelLabel } : {}),
      ...(nativeGoal ? { nativeGoal: true as const } : {}), ...(pauseReason ? { pauseReason } : {}),
      ...(failureDetails ? { failureDetails } : {}), ...(stage ? { stage } : {}),
      runId, status: String(row.status), outcome: (row.outcome as string | null) ?? null,
      stopRequestedAt: (row.stopRequestedAt as Date | null) ?? null, createdAt: row.createdAt as Date, finishedAt: (row.finishedAt as Date | null) ?? null,
    })
  }
  return chains
}

/** The whole chain containing `runId`, if `userId` owns that run; null otherwise. */
export async function readRunChain(q: ThreadQueryable, userId: string, runId: string): Promise<RunChain | null> {
  if (!LIVE_ID.test(runId)) return null
  const { rows } = await q.query(`
    WITH RECURSIVE ${selectedChainSql()}
    SELECT ${selectAttempts(true)}, root."codexPlanEnabled",
      ${directEvidenceSql()} AS "directTurn", (${DEVICE_OFFLINE}) AS "deviceOffline"
    FROM assigned a JOIN agent_runs ON agent_runs.id = a.id JOIN agent_runs root ON root.id = a.root
    ORDER BY (a.id=a.root) DESC,agent_runs."createdAt",agent_runs.id`, [runId, userId])
  const [chain] = foldChains(rows)
  if (!chain) return null
  const latest = rows.at(-1)
  const turn = latest?.directTurn as ThreadTurnEvidence | null
  if (turn) chain.factoryFlow = publicThreadTurn({ ...chain.attempts.at(-1)!, deviceOffline: latest?.deviceOffline === true }, turn)
  return rows[0]?.codexPlanEnabled === true ? { ...chain, codexPlanEnabled: true } : chain
}

/** Read one checkpoint for the authorized chain without transporting every
 * attempt or issuing another query for its ids. A malformed chain still fails
 * before checkpoint content is read. */
export async function readRunChainCheckpoint(q: ThreadQueryable, userId: string, runId: string): Promise<{
  runIds: string[]
  checkpoint: { patch: Buffer; unavailableReason: string | null } | null
}> {
  if (!LIVE_ID.test(runId)) return { runIds: [], checkpoint: null }
  const { rows: [row] } = await q.query(`
    WITH RECURSIVE ${selectedChainSql()}, grouped AS (
      SELECT coalesce(array_agg(id::text ORDER BY id), ARRAY[]::text[]) AS "runIds" FROM assigned
    )
    SELECT grouped."runIds", checkpoint.patch, checkpoint."unavailableReason"
    FROM grouped LEFT JOIN LATERAL (
      SELECT patch,"unavailableReason" FROM run_checkpoints
      WHERE "runId"=ANY(grouped."runIds"::uuid[])
      ORDER BY "updatedAt" DESC LIMIT 1
    ) checkpoint ON true`, [runId, userId])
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
  const from = chain.attempts.findIndex(attempt => attempt.runId === runId.toLowerCase())
  const runIds = chain.attempts.slice(from).filter(attempt => (UNFINISHED_RUN_STATUSES as readonly string[]).includes(attempt.status)).map(attempt => attempt.runId)
  return runIds.length ? { kind: 'stop', runIds, latestRunId: chain.latestRunId } : { kind: 'chainEnded', latestRunId: chain.latestRunId }
}
