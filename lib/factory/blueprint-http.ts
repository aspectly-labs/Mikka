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
  blueprintDigest,
  blueprintToYaml,
  type factoryBlueprintSchema,
} from './blueprint-spec'
import { FACTORY_STAGES, FACTORY_STATUSES, factoryOutcome, type FactoryStage, type FactoryStatus } from './contract'
import { visibleDirectAttempt } from '../tenant-data/thread-bindings'
import { directTurnOffline } from './direct-turn-sql'
import { ISSUE_TURN_STATES, issueFactoryTurn, issueTurnState } from './issue-subject-sql'
import { activeFactoryQuestion, factoryAccepted, factoryMerged, factorySourceAllowed, factoryStagesSql, publicFactoryStage, publicFactoryState, type FactoryPublicStage } from './public-flow'
import { resolveWorkerForStage } from './worker-contract'
import { evaluateBlueprintNextStage } from './blueprint-engine'

type BlueprintQuery = Pick<Pool, 'query'>
type CoreBlueprintStageId = Exclude<FactoryPublicStage, 'completed' | 'cancelled'>
interface StageCountBucket { active: number; waiting: number; failed: number; total: number }
interface BlueprintStageRun {
  id: string; issueId: string | null; threadId: string | null; title: string; stage: CoreBlueprintStageId
  internalStage: FactoryStage; status: FactoryStatus; workStatus: UserWorkStatus; workerId: string | null; updatedAt: string
  transitionIds: string[]
}
type BlueprintDocumentView = z.infer<typeof factoryBlueprintSchema> & { digest: string; yaml: string }
interface WorkspaceBlueprintsResponse {
  blueprint: BlueprintDocumentView; stageCounts: Record<CoreBlueprintStageId, StageCountBucket>
  recentRuns: BlueprintStageRun[]; needsYouCount: number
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
  turnKind: z.enum(ISSUE_TURN_STATES).nullable(), turnSince: timestamp.nullable(),
})
const count = { cnt: z.number().int().positive() }
const stageAggRowSchema = flowFacts.extend(count)
const recentFields = {
  id: z.uuid(), issueId: z.uuid().nullable(), threadId: z.uuid().nullable(), title: z.string(),
  workerId: z.string().max(64).nullable(), updatedAt: timestamp,
  transitionIds: z.array(z.string().max(80)).max(64),
}
const recentRunRowSchema = flowFacts.extend(recentFields)

const dialect = new PgDialect()

// Select the latest subject before checking its source, status or Bot. A denied
// or cancelled task must never expose a previous task on the same issue.
function blueprintQuery({ ownerId, workspaceId, botId }: BlueprintScope) {
  return dialect.sqlToQuery(sql`
WITH latest_tasks AS (
  SELECT DISTINCT ON ("issueId", CASE WHEN "issueId" IS NULL THEN "threadId" END)
    id, "userId", "workspaceId", "botId", "issueId", "threadId", "sourceEventId", "attemptId", "candidateId",
    stage, status, reason, "updatedAt", ${jsonbText(sql`route`, 'outcome')} AS outcome,
    ${jsonbText(jsonbPath(sql`route`, 'factoryExecution'), 'entrypoint')} AS entrypoint
  FROM ${factoryTasks}
  WHERE "userId" = ${ownerId} AND "workspaceId" = ${workspaceId}
  ORDER BY "issueId", CASE WHEN "issueId" IS NULL THEN "threadId" END, "updatedAt" DESC, id DESC
),
authorized AS (
  SELECT t.id, t."userId", t."workspaceId", t."botId", t."issueId", t."threadId", t."attemptId",
    t."sourceEventId", i.status AS "issueStatus",
    t.stage, CASE WHEN ${sql.raw(directTurnOffline)} THEN 'blocked' ELSE t.status END AS status,
    t.outcome, t.entrypoint, t."issueId" IS NULL AS "threadOnly",
    t."updatedAt", th.title AS "threadTitle", i.title AS "issueTitle",
    ${sql.raw(issueTurnState)} AS "turnKind", turn."updatedAt" AS "turnSince",
    (SELECT min(q."updatedAt") FROM factory_questions q
      WHERE q."taskId" = t.id AND q."userId" = t."userId" AND q."issueId" = t."issueId"
        AND q."candidateId" IS NOT DISTINCT FROM t."candidateId" AND ${sql.raw(activeFactoryQuestion)}
    ) AS "questionSince",
    ${sql.raw(factoryMerged)} AS merged, ${sql.raw(factoryAccepted)} AS accepted
  FROM latest_tasks t
  ${sql.raw(issueFactoryTurn)}
  LEFT JOIN ${issues} i ON i.id=t."issueId" AND i."workspaceId"=t."workspaceId" AND i."ownershipState"='bound'
  LEFT JOIN ${threads} th ON th.id=t."threadId" AND th.owner_id=t."userId" AND th.workspace_id=t."workspaceId"
    AND th.issue_id IS NOT DISTINCT FROM t."issueId" AND th.bot_id IS NOT DISTINCT FROM t."botId"
    AND th.kind='work' AND th.archived_at IS NULL
  LEFT JOIN ${factoryCandidates} candidate ON candidate.id=t."candidateId" AND candidate."taskId"=t.id
  WHERE t.status NOT IN ('cancelled', 'revoked')
    ${botId ? sql`AND t."botId"=${botId}` : sql``}
    AND (t."threadId" IS NULL OR th.id IS NOT NULL)
    AND (t."issueId" IS NOT NULL OR t.reason IS DISTINCT FROM 'direct_turn' OR ${visibleDirectAttempt(ownerId, workspaceId, {
      id: sql`t.id`, threadId: sql`t."threadId"`, attemptId: sql`t."attemptId"`,
    })})
    AND (t."issueId" IS NULL OR (
      i.id IS NOT NULL AND i.status NOT IN ('canceled', 'duplicate')
      AND ${jsonbText(sql`coalesce(i.content->'attrs'->'mikka', i.content->'attrs'->'orvilo')`, 'deletedAt')} IS NULL
      AND mikka_resource_acl_allowed('account',t."userId",i."workspaceId",'task',i.id,'canReadContent')
      AND (t."botId" IS NULL OR EXISTS (SELECT 1 FROM ${bots} b WHERE b.id=t."botId" AND b."archivedAt" IS NULL))
    ))
    AND ${sql.raw(factorySourceAllowed)}
),
scoped_tasks AS (
  SELECT * FROM authorized
  WHERE "issueStatus" IS DISTINCT FROM 'done' OR merged OR accepted
    OR (stage='execute' AND outcome='answer' AND status='passed')
),
stage_agg AS (
  SELECT stage, status, outcome, "threadOnly", entrypoint, merged, accepted,
    min("questionSince") AS "questionSince", "turnKind", min("turnSince") AS "turnSince", count(*)::integer AS cnt
  FROM scoped_tasks GROUP BY stage, status, outcome, "threadOnly", entrypoint, merged, accepted, ("questionSince" IS NULL), "turnKind"
),
recent AS (
  SELECT t.id, t."issueId", coalesce(t."threadId", work.thread_id) AS "threadId",
    left(coalesce(nullif(t."threadTitle",''), work.title, t."issueTitle", ''), 200) AS title,
    t.stage, t.status, t.outcome, t."threadOnly", t.entrypoint, t.merged, t.accepted, t."questionSince", t."turnKind", t."turnSince", t."updatedAt",
    ARRAY(
      SELECT edge.id FROM ${factoryAttempts} visit
      CROSS JOIN LATERAL jsonb_array_elements_text(${jsonbPath(sql`visit.output`, 'blueprint', 'transitionIds')}) WITH ORDINALITY AS edge(id, position)
      WHERE visit."taskId"=t.id AND visit.stage IN (${sql.raw(factoryStagesSql)})
        AND ${jsonbText(jsonbPath(sql`visit.output`, 'blueprint'), 'digest')}=${CORE_BLUEPRINT_VIEW.digest}
        AND CASE WHEN t."threadOnly" THEN visit.id=t."attemptId"
          ELSE ${jsonbText(sql`visit.output`, 'requestEpoch')}=t."sourceEventId"::text END
      ORDER BY visit.position, edge.position
    ) AS "transitionIds",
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
SELECT (SELECT COALESCE(jsonb_agg(stage_agg), '[]'::jsonb) FROM stage_agg) AS "stageRows",
  (SELECT COALESCE(jsonb_agg(recent ORDER BY "updatedAt" DESC, id DESC), '[]'::jsonb) FROM recent) AS "recentRows"`)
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
    turnKind: row.turnKind, turnSince: row.turnSince,
  })
  // Completed work stays on its last visited node. Terminal states aren't diagram nodes.
  const stage = publicFactoryStage(row.stage, 'pending', false, row.threadOnly && outcome === 'answer') as CoreBlueprintStageId
  return { stage, workStatus }
}

/** Once a result is committed we can include the final edge. Never infer it
 * from a completed run, a missing pull request, or a different request. */
function recordedTransitions(row: z.infer<typeof recentRunRowSchema>, workStatus: UserWorkStatus) {
  const ids = row.transitionIds
  if (!ids.length || row.threadOnly || workStatus !== 'done') return ids
  const outcome = factoryOutcome({ route: { outcome: row.outcome } })
  const closed = row.accepted || row.merged
  if (!closed && (outcome !== 'answer' || row.stage !== 'execute' || row.status !== 'passed')) return ids
  const exit = evaluateBlueprintNextStage(CORE_FACTORY_BLUEPRINT, {
    currentInternalStage: closed ? 'publish' : 'execute', outcome,
  })
  return [...ids, ...exit.transitionIds]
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
  let needsYouCount = 0
  for (const row of stageRows) {
    const { stage, workStatus } = projectStage(row)
    const bucket = stageCounts[stage]
    bucket.total += row.cnt
    if (workStatus === 'working') bucket.active += row.cnt
    if (workStatus === 'blocked') bucket.failed += row.cnt
    if (workStatus === 'waiting' || workStatus === 'needs_you') bucket.waiting += row.cnt
    if (workStatus === 'needs_you') needsYouCount += row.cnt
  }

  const recentRuns: BlueprintStageRun[] = recentRows.map(row => {
    const { stage, workStatus } = projectStage(row)
    return {
      id: row.id, issueId: row.issueId, threadId: row.threadId, title: row.title,
      stage, internalStage: row.stage, status: row.status, workStatus,
      transitionIds: recordedTransitions(row, workStatus),
      workerId: row.workerId ?? (!row.threadOnly && workStatus === 'working' ? resolveWorkerForStage(stage)?.id ?? null : null),
      updatedAt: new Date(row.updatedAt).toISOString(),
    }
  })

  return {
    blueprint: CORE_BLUEPRINT_VIEW, stageCounts, recentRuns, needsYouCount,
  }
}

export function formatBlueprintsError(error: unknown, requestId: string): Response {
  if (error instanceof BlueprintScopeError) {
    return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: error.param })
  }
  throw error
}
