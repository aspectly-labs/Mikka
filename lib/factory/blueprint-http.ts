import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { Pool } from 'pg'
import { z } from 'zod'
import { factoryAgentProfiles } from '@/lib/db/agent-profile-schema'
import { agentRuns, bots, factoryAttempts, factoryCandidates, factoryTasks, issues, threads } from '@/lib/db/schema'
import { routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
import { jsonbPath, jsonbSafeUuid, jsonbText } from '@/lib/primitives/jsonb-predicates'
import { currentTaskThreadRunSql } from '@/lib/task-thread-run'
import type { UserWorkStatus } from '@/lib/user-work-status'
import {
  CORE_FACTORY_BLUEPRINT,
  OPEN_FACTORY_SPEC_VERSION,
  blueprintDigest,
  blueprintToYaml,
  type factoryBlueprintSchema,
} from './blueprint-spec'
import { FACTORY_STAGES, FACTORY_STATUSES, factoryOutcome, type FactoryStage, type FactoryStatus } from './contract'
import { directBlueprintTurns, directTurnFacts } from './blueprint-turns'
import { activeFactoryQuestion, factoryAccepted, factoryMerged, factorySourceAllowed, publicFactoryStage, publicFactoryState, type FactoryPublicStage } from './public-flow'
import { resolveWorkerForStage } from './worker-contract'

type BlueprintQuery = Pick<Pool, 'query'>
type CoreBlueprintStageId = Exclude<FactoryPublicStage, 'completed' | 'cancelled'>
interface StageCountBucket { active: number; waiting: number; failed: number; total: number }
interface BlueprintStageRun {
  id: string; issueId: string | null; threadId: string | null; title: string; stage: CoreBlueprintStageId
  internalStage: FactoryStage; status: FactoryStatus; workStatus: UserWorkStatus; workerId: string | null; updatedAt: string
}
type BlueprintDocumentView = z.infer<typeof factoryBlueprintSchema> & { digest: string; yaml: string }
interface WorkspaceBlueprintsResponse {
  version: 1; specVersion: typeof OPEN_FACTORY_SPEC_VERSION; activeBlueprintId: string
  blueprints: BlueprintDocumentView[]; stageCounts: Record<CoreBlueprintStageId, StageCountBucket>
  recentRuns: BlueprintStageRun[]; humanReviewCount: number
}

class BlueprintScopeError extends Error {
  readonly param: string
  constructor(cause: z.ZodError) {
    super('Invalid blueprint scope', { cause })
    this.name = 'BlueprintScopeError'
    this.param = cause.issues[0]?.path[0] === 'botId' ? 'botId' : 'workspaceId'
  }
}

const MAX_RECENT_RUNS = 25
const scopeSchema = z.strictObject({ ownerId: z.string().min(1).max(256), workspaceId: z.uuid(), botId: z.uuid().optional() })
type BlueprintScope = z.infer<typeof scopeSchema>
const timestamp = z.union([z.string(), z.date()])
const flowFacts = z.object({
  stage: z.enum(FACTORY_STAGES), status: z.enum(FACTORY_STATUSES), outcome: z.string().nullable(),
  threadOnly: z.boolean(), entrypoint: z.string().nullable(), questionSince: timestamp.nullable(),
  merged: z.boolean(), accepted: z.boolean(),
})
const count = { cnt: z.number().int().positive() }
const stageAggRowSchema = z.union([flowFacts.extend(count),
  z.object({ turn: directTurnFacts, ...count }).transform(({ turn, cnt }) => ({ ...turn, cnt }))])
const recentFields = {
  id: z.uuid(), issueId: z.uuid().nullable(), threadId: z.uuid().nullable(), title: z.string(),
  workerId: z.string().max(64).nullable(), updatedAt: timestamp,
}
const recentRunRowSchema = z.union([flowFacts.extend(recentFields),
  z.object({ turn: directTurnFacts, ...recentFields }).transform(({ turn, ...row }) => ({ ...turn, ...row, direct: true }))])

const dialect = new PgDialect()

// Select the latest subject before checking its source, status or Bot. A denied
// or cancelled task must never expose a previous task on the same issue.
function blueprintQuery({ ownerId, workspaceId, botId }: BlueprintScope) {
  return dialect.sqlToQuery(sql`
WITH latest_tasks AS (
  SELECT DISTINCT ON ("issueId", CASE WHEN "issueId" IS NULL THEN "threadId" END)
    id, "userId", "workspaceId", "botId", "issueId", "threadId", "sourceEventId", "attemptId", "candidateId",
    stage, status, "updatedAt", ${jsonbText(sql`route`, 'outcome')} AS outcome,
    ${jsonbText(jsonbPath(sql`route`, 'factoryExecution'), 'entrypoint')} AS entrypoint
  FROM ${factoryTasks}
  WHERE "userId" = ${ownerId} AND "workspaceId" = ${workspaceId}
  ORDER BY "issueId", CASE WHEN "issueId" IS NULL THEN "threadId" END, "updatedAt" DESC, id DESC
),
scoped_tasks AS (
  SELECT t.id, t."userId", t."workspaceId", t."botId", t."issueId", t."threadId", t."attemptId",
    t.stage, t.status, t.outcome, t.entrypoint, t."issueId" IS NULL AS "threadOnly",
    t."updatedAt", th.title AS "threadTitle", i.title AS "issueTitle",
    (SELECT min(q."updatedAt") FROM factory_questions q
      WHERE q."taskId" = t.id AND q."userId" = t."userId" AND q."issueId" = t."issueId"
        AND q."candidateId" IS NOT DISTINCT FROM t."candidateId" AND ${sql.raw(activeFactoryQuestion)}
    ) AS "questionSince",
    ${sql.raw(factoryMerged)} AS merged, ${sql.raw(factoryAccepted)} AS accepted
  FROM latest_tasks t
  LEFT JOIN ${issues} i ON i.id=t."issueId" AND i."workspaceId"=t."workspaceId" AND i."ownershipState"='bound'
  LEFT JOIN ${threads} th ON th.id=t."threadId" AND th.owner_id=t."userId" AND th.workspace_id=t."workspaceId"
    AND th.issue_id IS NOT DISTINCT FROM t."issueId" AND th.bot_id IS NOT DISTINCT FROM t."botId"
    AND th.kind='work' AND th.archived_at IS NULL
  LEFT JOIN ${factoryCandidates} candidate ON candidate.id=t."candidateId" AND candidate."taskId"=t.id
  WHERE t.status NOT IN ('cancelled', 'revoked')
    ${botId ? sql`AND t."botId"=${botId}` : sql``}
    AND (t."threadId" IS NULL OR th.id IS NOT NULL)
    AND (t."issueId" IS NULL OR (
      i.id IS NOT NULL AND i.status NOT IN ('done', 'canceled', 'duplicate')
      AND ${jsonbText(sql`coalesce(i.content->'attrs'->'mikka', i.content->'attrs'->'orvilo')`, 'deletedAt')} IS NULL
      AND mikka_resource_acl_allowed('account',t."userId",i."workspaceId",'task',i.id,'canReadContent')
      AND (t."botId" IS NULL OR EXISTS (SELECT 1 FROM ${bots} b WHERE b.id=t."botId" AND b."archivedAt" IS NULL))
    ))
    AND ${sql.raw(factorySourceAllowed)}
),
stage_agg AS (
  SELECT stage, status, outcome, "threadOnly", entrypoint, merged, accepted,
    min("questionSince") AS "questionSince", count(*)::integer AS cnt
  FROM scoped_tasks GROUP BY stage, status, outcome, "threadOnly", entrypoint, merged, accepted, ("questionSince" IS NULL)
),
recent AS (
  SELECT t.id, t."issueId", coalesce(t."threadId", work.thread_id) AS "threadId",
    left(coalesce(nullif(t."threadTitle",''), work.title, t."issueTitle", ''), 200) AS title,
    t.stage, t.status, t.outcome, t."threadOnly", t.entrypoint, t.merged, t.accepted, t."questionSince", t."updatedAt",
    coalesce(${jsonbText(jsonbPath(sql`a.output`, 'eveFactory'), 'workerId')}, profile.id::text) AS "workerId"
  FROM (SELECT * FROM scoped_tasks ORDER BY "updatedAt" DESC, id DESC LIMIT ${MAX_RECENT_RUNS}) t
  JOIN ${factoryAttempts} a ON a.id=t."attemptId" AND a."taskId"=t.id
  LEFT JOIN ${agentRuns} assigned ON assigned.id=a."runId" AND assigned."deletedAt" IS NULL
    AND assigned."userId"=t."userId" AND assigned."workspaceId"=t."workspaceId"
    AND assigned."botId" IS NOT DISTINCT FROM t."botId" AND assigned."issueId" IS NOT DISTINCT FROM t."issueId"
    AND (t."issueId" IS NOT NULL OR assigned.thread_id=t."threadId")
  LEFT JOIN ${factoryAgentProfiles} profile ON profile."ownerId"=t."userId" AND profile."workspaceId"=t."workspaceId"
    AND profile.id=${jsonbSafeUuid(jsonbPath(sql`assigned."agentDefinition"`, 'agentProfile'), 'profileId')}
  LEFT JOIN LATERAL (
    SELECT r.thread_id, coalesce(nullif(th.title,''), nullif(r.title,'')) AS title
    FROM ${factoryAttempts} previous
    JOIN ${agentRuns} r ON r.id=previous."runId" AND r."userId"=t."userId" AND r."workspaceId"=t."workspaceId"
      AND r."issueId" IS NOT DISTINCT FROM t."issueId" AND r."botId" IS NOT DISTINCT FROM t."botId"
    JOIN ${threads} th ON th.id=r.thread_id AND th.owner_id=t."userId" AND th.workspace_id=t."workspaceId"
      AND th.issue_id IS NOT DISTINCT FROM t."issueId" AND th.bot_id IS NOT DISTINCT FROM t."botId"
      AND th.kind='work' AND th.archived_at IS NULL
    WHERE previous."taskId"=t.id AND (t."threadId" IS NULL OR r.thread_id=t."threadId")
      AND ${sql.raw(currentTaskThreadRunSql)} AND r."threadRelation" IS DISTINCT FROM 'subagent'
      AND r."threadReplacedBy" IS NULL
    ORDER BY previous.position DESC LIMIT 1
  ) work ON true
)
, direct AS (${directBlueprintTurns({ ownerId, workspaceId, botId })}),
all_counts AS (
  SELECT to_jsonb(stage_agg) AS facts FROM stage_agg
  UNION ALL
  SELECT jsonb_build_object('turn', turn, 'cnt', count(*)::integer) FROM direct GROUP BY turn
), all_recent AS (
  SELECT id, "updatedAt", to_jsonb(recent) AS facts FROM recent
  UNION ALL
  SELECT id, "updatedAt", to_jsonb(direct) || jsonb_build_object('threadId',id,'issueId',null,'workerId',null) FROM direct
  ORDER BY "updatedAt" DESC, id DESC LIMIT ${MAX_RECENT_RUNS}
)
SELECT (SELECT COALESCE(jsonb_agg(facts), '[]'::jsonb) FROM all_counts) AS "stageRows",
  (SELECT COALESCE(jsonb_agg(facts ORDER BY "updatedAt" DESC, id DESC), '[]'::jsonb) FROM all_recent) AS "recentRows"`)
}

const CORE_BLUEPRINT_VIEW: BlueprintDocumentView = {
  ...CORE_FACTORY_BLUEPRINT,
  digest: blueprintDigest(CORE_FACTORY_BLUEPRINT),
  yaml: blueprintToYaml(CORE_FACTORY_BLUEPRINT),
}

function projectStage(row: z.infer<typeof flowFacts>) {
  const route = { outcome: row.outcome, factoryExecution: { entrypoint: row.entrypoint } }
  const task = { stage: row.stage, status: row.status, route, issueId: row.threadOnly ? null : undefined }
  const outcome = factoryOutcome(task)
  const { workStatus } = publicFactoryState(task, {
    outcome, merged: row.merged, accepted: row.accepted, questionSince: row.questionSince,
  })
  // Completed work stays on its last visited node. Terminal states aren't diagram nodes.
  const stage = publicFactoryStage(row.stage, 'pending', false, outcome) as CoreBlueprintStageId
  return { stage, workStatus }
}

function emptyStageCounts(): Record<CoreBlueprintStageId, StageCountBucket> {
  return {
    triage: { active: 0, waiting: 0, failed: 0, total: 0 },
    spec: { active: 0, waiting: 0, failed: 0, total: 0 },
    implement: { active: 0, waiting: 0, failed: 0, total: 0 },
    review: { active: 0, waiting: 0, failed: 0, total: 0 },
    handoff: { active: 0, waiting: 0, failed: 0, total: 0 },
  }
}

/** One authorized snapshot for the entire graph and its 25 most recently updated subjects. */
export async function readWorkspaceBlueprints(pool: BlueprintQuery, rawScope: BlueprintScope): Promise<WorkspaceBlueprintsResponse> {
  const parsedScope = scopeSchema.safeParse(rawScope)
  if (!parsedScope.success) throw new BlueprintScopeError(parsedScope.error)
  const statement = blueprintQuery(parsedScope.data)
  const { rows: [result] } = await pool.query<{ stageRows: unknown; recentRows: unknown }>(statement.sql, statement.params)
  const stageRows = z.array(stageAggRowSchema).parse(result.stageRows)
  const recentRows = z.array(recentRunRowSchema).max(MAX_RECENT_RUNS).parse(result.recentRows)

  const stageCounts = emptyStageCounts()
  let humanReviewCount = 0
  for (const row of stageRows) {
    const { stage, workStatus } = projectStage(row)
    const bucket = stageCounts[stage]
    bucket.total += row.cnt
    if (workStatus === 'working') bucket.active += row.cnt
    if (workStatus === 'blocked') bucket.failed += row.cnt
    if (workStatus === 'waiting' || workStatus === 'needs_you') bucket.waiting += row.cnt
    if (workStatus === 'needs_you') humanReviewCount += row.cnt
  }

  const recentRuns: BlueprintStageRun[] = recentRows.map(row => {
    const { stage, workStatus } = projectStage(row)
    return {
      id: row.id, issueId: row.issueId, threadId: row.threadId, title: row.title,
      stage, internalStage: row.stage, status: row.status, workStatus,
      workerId: row.workerId ?? (!('direct' in row) && workStatus === 'working' ? resolveWorkerForStage(stage)?.id ?? null : null),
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
    return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: error.param })
  }
  throw error
}
