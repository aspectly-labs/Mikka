import { FACTORY_STAGES, type FactoryStage } from '../factory/contract'
import { hasNativeThreadGoal, type ThreadGoalDefinition } from '@mikka/protocol/run'
import { readRunFailure, type RunFailure } from '@mikka/protocol/run-failure'
import { readCompactRunFailure, type CompactRunFailure } from '../run-failure-view'

export interface RunAttempt {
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
export const selectAttempts = (ownerDetail = false) => `a."depthExceeded", a.root::text AS "rootRunId", x.id::text AS "runId", x.status, x.outcome, x."pauseReason",
  x.thread_id AS "threadId", x."stopRequestedAt", x."createdAt", x."finishedAt", ${ownerDetail ? 'x."failureDetails"' : COMPACT_FAILURE} AS "failureDetails",
  (SELECT fa.stage FROM factory_attempts fa WHERE fa."runId" = x.id) AS "factoryStage"${ownerDetail ? `,
  jsonb_build_object('harness', x."agentDefinition"->'harness', 'followUpControl', x."agentDefinition"->'followUpControl',
    'codexGoal', x."agentDefinition"->>'codexGoal' IS NOT NULL) AS "goalDefinition"` : ''}`

export class LegacyChainDepthError extends Error {
  constructor() { super('runChainDepthExceeded') }
}

export function foldChains(rows: Record<string, unknown>[]): RunChain[] {
  if (rows.some(row => row.depthExceeded)) throw new LegacyChainDepthError()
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
