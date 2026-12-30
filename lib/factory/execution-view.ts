import type { PoolClient } from 'pg'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns } from '../db/schema'
import { runChainSql } from '../threads/history-sql'
import type { FactoryAttemptViewSource } from './attempt-view'
import type { FactoryTask } from './store'
import { factoryRunVisibility, factoryTaskReader, githubPullRequest, iso, text, type Instant } from './task-view'
import { executionRouteSchema, executionRouteForRun, type ExecutionRoute } from './execution-route'

interface Attempt {
  id: string; stage: FactoryTask['stage']; position: number; status: string; candidateId: string | null
  createdAt: Instant; finishedAt: Instant; boundRunId: string | null; runId: string | null
  runStatus: string | null; runCreatedAt: Instant; startedAt: Instant; runFinishedAt: Instant
  agentId: string | null; agentName: string | null; harness: string | null; model: string | null
  deviceId: string | null; deviceName: string | null; deviceKind: string | null
}

interface ExecutionAttempt extends Attempt {
  rootRunId: string | null; persistentThreadId: string | null; recordedRoute: unknown; evidence: unknown
  candidateSha: string | null; pullUrl: string | null; hasMachine: boolean; computeSeconds: string | number | null
}

type Projection = { activity: Attempt & FactoryAttemptViewSource; execution: ExecutionAttempt }

function historySql(view: keyof Projection) {
  const execution = view === 'execution'
  const ancestry = execution ? 'WITH RECURSIVE ' + runChainSql('r."issueId"=$3 AND r."userId"=$2') : ''
  const columns = execution ? `chain.root AS "rootRunId",chain.thread_id AS "persistentThreadId",
      a.output->'executionRoute' AS "recordedRoute",a.evidence,c.sha AS "candidateSha",p."pullRequest"->>'url' AS "pullUrl",
      m."runId" IS NOT NULL AS "hasMachine",
      m."computeSeconds"+COALESCE(GREATEST(0,EXTRACT(EPOCH FROM (now()-m."runningSince")))::bigint,0) AS "computeSeconds"`
    : `a.reason,left(r.report->>'summary',4000) AS summary,left(a.output->'completion'->>'summary',4000) AS "completionSummary",
      COALESCE(a.output->>'requestEpoch',$4::text) AS "requestEpoch",a.output->>'reasonCode' AS "reasonCode"`
  const joins = execution ? `LEFT JOIN assigned chain ON chain.id=r.id
    LEFT JOIN run_publications p ON p."runId"=r.id AND p."userId"=$2 AND p."issueId"=$3
      AND p.status='published' AND p."pullRequest" IS NOT NULL
    LEFT JOIN factory_candidates c ON c.id=a."candidateId" AND c."taskId"=a."taskId"
    LEFT JOIN thread_machines m ON m."runId"=r.id AND m."ownerId"=$2` : ''
  return new PgDialect().sqlToQuery(sql`${sql.raw(ancestry)}
    SELECT a.id,a.stage,a.position,a.status,a."candidateId",a."createdAt",a."finishedAt",
      a."runId" AS "boundRunId",r.id AS "runId",r.status AS "runStatus",r."createdAt" AS "runCreatedAt",r."startedAt",r."finishedAt" AS "runFinishedAt",
      r."agentId",left(COALESCE(r."agentDefinition"->'agentProfile'->>'name',r."agentDefinition"->>'name',agent.name),200) AS "agentName",
      left(COALESCE(r."agentDefinition"->>'harness',agent.harness),200) AS harness,left(r."agentDefinition"->>'model',200) AS model,
      device.id AS "deviceId",left(device.name,200) AS "deviceName",device.kind AS "deviceKind",${sql.raw(columns)}
    FROM factory_attempts a
    LEFT JOIN ${agentRuns} r ON r.id=a."runId" AND r."userId"=$2 AND r."issueId"=$3
    LEFT JOIN agents agent ON agent.id=r."agentId" AND agent."userId"=$2
    LEFT JOIN devices device ON device.id=r."deviceId" AND device."ownerId"=$2
    ${sql.raw(joins)}
    WHERE a."taskId"=$1 ORDER BY a.position,a.id`).sql
}

const statements = { activity: historySql('activity'), execution: historySql('execution') }

/** Shared Factory stage history. Activity never pays for the v1 execution audit's
 * legacy root-id contract, machine cost, or immutable route/evidence joins. */
export async function readAttemptHistory<K extends keyof Projection>(tx: PoolClient, task: FactoryTask, view: K) {
  const params = [task.id, task.userId, task.issueId]
  if (view === 'activity') params.push(task.sourceEventId)
  const { rows } = await tx.query<Projection[K]>(statements[view], params)
  const { hiddenRuns, scopedWorkspace } = await factoryRunVisibility(task.userId, rows)
  const hiddenAttempts = new Set<string>()
  for (const row of rows) {
    if (row.boundRunId && hiddenRuns.has(row.boundRunId)) {
      hiddenAttempts.add(row.id)
      row.runId = null
    }
  }
  return { rows, hiddenAttempts, hiddenRuns, scopedWorkspace }
}

export const readFactoryExecutionView = factoryTaskReader(async (tx, task) => {
  const history = await readAttemptHistory(tx, task, 'execution')
  const { id, issueId, stage, status, revision, attemptId, candidateId } = task
  return {
    version: 1 as const,
    task: { id, issueId, stage, status, revision, attemptId, candidateId },
    executions: history.rows.map(row => executionForAttempt(id, row)),
  }
})

interface FactoryExecutionArtifact {
  ref: string
  kind: 'log' | 'report' | 'screenshot' | 'video' | 'request' | 'pull_request'
}

const EVIDENCE_KINDS = new Set(['log', 'report', 'screenshot', 'video', 'request'])

function evidenceArtifacts(evidence: unknown): FactoryExecutionArtifact[] {
  if (!Array.isArray(evidence)) return []
  const artifacts: FactoryExecutionArtifact[] = []
  for (const entry of evidence) {
    if (!entry || typeof entry !== 'object') continue
    const { artifact, kind } = entry as { artifact?: unknown; kind?: unknown }
    if (typeof artifact === 'string' && artifact && typeof kind === 'string' && EVIDENCE_KINDS.has(kind))
      artifacts.push({ ref: artifact, kind: kind as FactoryExecutionArtifact['kind'] })
    if (artifacts.length >= 50) break
  }
  return artifacts
}

/**
 * The v1 audit shape over the single attempt reader. A missing original binding is
 * distinct from a private run; its run receipt, cost and timings must not leak.
 * The factory-owned frozen routing/evidence and candidate still describe the attempt.
 */
function executionForAttempt(taskId: string, row: ExecutionAttempt) {
  const runBound = row.boundRunId !== null && row.runId !== null
  const recorded = executionRouteSchema.safeParse(row.recordedRoute)
  let route: ExecutionRoute | null = recorded.success ? recorded.data : null
  let routeSource: 'recorded' | 'derived' | null = recorded.success ? 'recorded' : null
  if (!route && runBound) {
    try {
      route = executionRouteForRun({ deviceKind: row.deviceKind, harness: row.harness })
      routeSource = 'derived'
    } catch { route = null }
  }
  const artifacts = evidenceArtifacts(row.evidence)
  const pull = runBound ? githubPullRequest(row.pullUrl) : null
  if (pull) artifacts.push({ ref: pull, kind: 'pull_request' })
  return {
    taskId,
    attemptId: row.id,
    stage: row.stage,
    stageStatus: row.status,
    position: row.position,
    candidateId: row.candidateId,
    runId: runBound ? row.runId : null,
    runUnavailable: row.boundRunId !== null && !runBound,
    threadId: runBound ? row.rootRunId : null,
    persistentThreadId: runBound ? row.persistentThreadId : null,
    route,
    routeSource,
    executor: route?.executor ?? null,
    place: route?.place ?? null,
    harness: route?.harness ?? (runBound ? text(row.harness) : null),
    provider: route?.provider ?? null,
    model: runBound ? text(row.model) : null,
    agent: runBound && row.agentId ? { id: row.agentId, name: text(row.agentName) } : null,
    device: runBound && row.deviceId ? { id: row.deviceId, name: text(row.deviceName), kind: row.deviceKind } : null,
    sourceSha: row.candidateSha,
    artifacts,
    cost: runBound && row.hasMachine
      ? { source: 'thread_machines' as const, computeSeconds: row.computeSeconds == null ? null : Number(row.computeSeconds) }
      : { source: 'unavailable' as const, computeSeconds: null },
    timers: {
      attemptCreatedAt: iso(row.createdAt),
      runQueuedAt: runBound ? iso(row.runCreatedAt) : null,
      runStartedAt: runBound ? iso(row.startedAt) : null,
      runFinishedAt: runBound ? iso(row.runFinishedAt) : null,
      attemptFinishedAt: iso(row.finishedAt),
    },
  }
}
