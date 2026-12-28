import type { Pool } from 'pg'
import { z } from 'zod'
import { routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
import {
  CORE_FACTORY_BLUEPRINT,
  OPEN_FACTORY_SPEC_VERSION,
  blueprintDigest,
  blueprintToYaml,
  type factoryBlueprintSchema,
} from './blueprint-spec'
import { resolveBlueprintStageId, resolveTaskBlueprint, stageRequiresGate } from './blueprint-engine'
import { FACTORY_STAGES, FACTORY_STATUSES, factoryOutcome, type FactoryStage, type FactoryStatus } from './contract'
import { factoryAccepted, factoryMerged, factorySourceAllowed, publicFactoryState } from './public-flow'
import { resolveWorkerForStage } from './worker-contract'

type BlueprintQuery = Pick<Pool, 'query'>
type CoreBlueprintStageId = 'research' | 'triage' | 'spec' | 'implement' | 'review' | 'handoff'
interface StageCountBucket { active: number; waiting: number; failed: number; total: number }
interface BlueprintStageRun {
  id: string; issueId: string; threadId: string | null; title: string; stage: CoreBlueprintStageId
  internalStage: FactoryStage; status: FactoryStatus; workStatus: string; workerId: string | null; updatedAt: string
}
type BlueprintDocumentView = z.infer<typeof factoryBlueprintSchema> & { digest: string; yaml: string }
interface WorkspaceBlueprintsResponse {
  version: 1; specVersion: typeof OPEN_FACTORY_SPEC_VERSION; activeBlueprintId: string
  blueprints: BlueprintDocumentView[]; stageCounts: Record<CoreBlueprintStageId, StageCountBucket>
  recentRuns: BlueprintStageRun[]; humanReviewCount: number
}

class BlueprintScopeError extends Error {
  constructor(cause: unknown) {
    super('Invalid blueprint scope', { cause })
    this.name = 'BlueprintScopeError'
  }
}

const MAX_RECENT_RUNS = 25
const scopeSchema = z.strictObject({ ownerId: z.string().min(1).max(256), workspaceId: z.uuid() })
const stageAggRowSchema = z.object({
  stage: z.enum(FACTORY_STAGES), status: z.enum(FACTORY_STATUSES), flowVersion: z.union([z.literal(1), z.literal(2)]),
  outcome: z.string().nullable(), blueprintId: z.string().nullable(),
  hasPendingQuestion: z.boolean(), merged: z.boolean(), accepted: z.boolean(), cnt: z.number().int().nonnegative(),
})
const recentRunRowSchema = z.object({
  id: z.uuid(), issueId: z.uuid(), threadId: z.uuid().nullable(), title: z.string().max(200).nullable(),
  stage: z.enum(FACTORY_STAGES), status: z.enum(FACTORY_STATUSES), flowVersion: z.union([z.literal(1), z.literal(2)]),
  outcome: z.string().nullable(), blueprintId: z.string().nullable(), workerId: z.string().max(64).nullable(),
  hasPendingQuestion: z.boolean(), merged: z.boolean(), accepted: z.boolean(), updatedAt: z.union([z.string(), z.date()]),
})

const WORKSPACE_BLUEPRINTS_SQL = `
WITH scoped_tasks AS (
  SELECT t.id, t."issueId", t.stage, t.status,
    CASE WHEN (t.route->>'flowVersion') = '2' THEN 2 ELSE 1 END AS "flowVersion",
    t.route->>'outcome' AS outcome, t.route->>'blueprintId' AS "blueprintId",
    t."updatedAt", i.title, r.thread_id AS "threadId", a.output->'eveFactory'->>'workerId' AS "workerId",
    EXISTS (
      SELECT 1 FROM factory_questions q
      WHERE q."taskId" = t.id AND q."userId" = t."userId"
        AND q.status = 'waiting_user'
        AND q."candidateId" IS NOT DISTINCT FROM t."candidateId"
        AND q."answerId" IS NULL
        AND (q."expiresAt" IS NULL OR q."expiresAt" > now())
    ) AS "hasPendingQuestion",
    ${factoryMerged} AS merged,
    ${factoryAccepted} AS accepted
  FROM factory_tasks t
  INNER JOIN issues i ON i.id = t."issueId" AND i."workspaceId" = t."workspaceId" AND i."ownershipState" = 'bound'
  LEFT JOIN factory_candidates candidate ON candidate.id = t."candidateId" AND candidate."taskId" = t.id
  LEFT JOIN factory_attempts a ON a.id = t."attemptId" AND a."taskId" = t.id
  LEFT JOIN agent_runs r ON r.id = a."runId" AND r."userId" = t."userId" AND r."deletedAt" IS NULL
  WHERE t."userId" = $1 AND t."workspaceId" = $2
    AND t.status NOT IN ('cancelled', 'revoked')
    AND coalesce(i.content->'attrs'->'mikka', i.content->'attrs'->'orvilo')->>'deletedAt' IS NULL
    AND i.status NOT IN ('done', 'canceled', 'duplicate')
    AND mikka_resource_acl_allowed('account', $1, i."workspaceId", 'task', i.id, 'canReadContent')
    AND ${factorySourceAllowed}
),
stage_agg AS (
  SELECT stage, status, "flowVersion", outcome, "blueprintId", "hasPendingQuestion", merged, accepted, count(*)::integer AS cnt
  FROM scoped_tasks GROUP BY stage, status, "flowVersion", outcome, "blueprintId", "hasPendingQuestion", merged, accepted
),
recent AS (
  SELECT id, "issueId", "threadId", title, stage, status, "flowVersion", outcome, "blueprintId",
    "workerId", "hasPendingQuestion", merged, accepted, "updatedAt"
  FROM scoped_tasks ORDER BY "updatedAt" DESC, id DESC LIMIT ${MAX_RECENT_RUNS}
)
SELECT (SELECT COALESCE(json_agg(stage_agg), '[]'::json) FROM stage_agg) AS "stageRows",
  (SELECT COALESCE(json_agg(recent), '[]'::json) FROM recent) AS "recentRows"`

const CORE_BLUEPRINT_VIEW: BlueprintDocumentView = {
  ...CORE_FACTORY_BLUEPRINT,
  digest: blueprintDigest(CORE_FACTORY_BLUEPRINT),
  yaml: blueprintToYaml(CORE_FACTORY_BLUEPRINT),
}

function mapInternalToDiagramStage(internalStage: FactoryStage): CoreBlueprintStageId {
  const direct = resolveBlueprintStageId(CORE_FACTORY_BLUEPRINT, internalStage)
  if (direct) return direct as CoreBlueprintStageId
  return 'implement'
}

function emptyStageCounts(): Record<CoreBlueprintStageId, StageCountBucket> {
  return {
    research: { active: 0, waiting: 0, failed: 0, total: 0 },
    triage: { active: 0, waiting: 0, failed: 0, total: 0 },
    spec: { active: 0, waiting: 0, failed: 0, total: 0 },
    implement: { active: 0, waiting: 0, failed: 0, total: 0 },
    review: { active: 0, waiting: 0, failed: 0, total: 0 },
    handoff: { active: 0, waiting: 0, failed: 0, total: 0 },
  }
}

/** Single scoped SQL read projecting Blueprint definitions, stage counts, recent runs (<= 25), and humanReviewCount. */
export async function readWorkspaceBlueprints(
  pool: BlueprintQuery,
  rawScope: { ownerId: string; workspaceId: string },
): Promise<WorkspaceBlueprintsResponse> {
  const parsedScope = scopeSchema.safeParse(rawScope)
  if (!parsedScope.success) throw new BlueprintScopeError(parsedScope.error)
  const { rows: [result] } = await pool.query<{ stageRows: unknown; recentRows: unknown }>(
    WORKSPACE_BLUEPRINTS_SQL,
    [parsedScope.data.ownerId, parsedScope.data.workspaceId],
  )
  const stageRows = z.array(stageAggRowSchema).parse(result?.stageRows ?? [])
  const recentRows = z.array(recentRunRowSchema).max(MAX_RECENT_RUNS).parse(result?.recentRows ?? [])

  const stageCounts = emptyStageCounts()
  let humanReviewCount = 0
  for (const row of stageRows) {
    const routeMeta = { flowVersion: row.flowVersion, outcome: row.outcome, blueprintId: row.blueprintId }
    const outcome = factoryOutcome({ route: routeMeta })
    const blueprint = resolveTaskBlueprint({ route: routeMeta })
    const stageId = mapInternalToDiagramStage(row.stage)
    const bucket = stageCounts[stageId]
    bucket.total += row.cnt

    const completed = row.merged || row.accepted || (row.status === 'passed' && outcome === 'answer' && row.stage === 'execute')
    if (completed) continue

    const gate = stageRequiresGate(blueprint, row.stage, outcome)
    const waitingHuman = row.hasPendingQuestion || row.status === 'waiting'
      || (row.stage === 'spec' && row.status === 'passed' && gate === 'spec_approval')
      || gate === 'human_review'

    if (row.status === 'failed' || row.status === 'blocked') {
      bucket.failed += row.cnt
      humanReviewCount += row.cnt
    } else if (waitingHuman) {
      bucket.waiting += row.cnt
      humanReviewCount += row.cnt
    } else if (row.status === 'pending' || row.status === 'running') {
      bucket.active += row.cnt
    }
  }

  const recentRuns: BlueprintStageRun[] = recentRows.map(row => {
    const routeMeta = { flowVersion: row.flowVersion, outcome: row.outcome, blueprintId: row.blueprintId }
    const outcome = factoryOutcome({ route: routeMeta })
    const stageId = mapInternalToDiagramStage(row.stage)
    const flow = publicFactoryState(
      { stage: row.stage, status: row.status, route: routeMeta },
      { merged: row.merged, accepted: row.accepted, outcome, createdAt: row.updatedAt, finishedAt: row.updatedAt, questionSince: row.hasPendingQuestion ? row.updatedAt : null },
    )
    return {
      id: row.id, issueId: row.issueId, threadId: row.threadId, title: row.title ?? '',
      stage: stageId, internalStage: row.stage, status: row.status, workStatus: flow.workStatus,
      workerId: row.workerId ?? resolveWorkerForStage(stageId)?.id ?? null,
      updatedAt: new Date(row.updatedAt).toISOString(),
    }
  })

  return {
    version: 1, specVersion: OPEN_FACTORY_SPEC_VERSION, activeBlueprintId: CORE_FACTORY_BLUEPRINT.id,
    blueprints: [CORE_BLUEPRINT_VIEW], stageCounts, recentRuns, humanReviewCount,
  }
}

export function formatBlueprintsError(error: unknown, requestId: string): Response {
  if (error instanceof BlueprintScopeError) {
    return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' })
  }
  throw error
}
