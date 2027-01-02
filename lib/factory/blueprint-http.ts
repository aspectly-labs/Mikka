import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { Pool } from 'pg'
import { z } from 'zod'
import { factoryAgentProfiles } from '@/lib/db/agent-profile-schema'
import { agentRuns, bots, factoryAttempts, factoryTasks, issues, threads } from '@/lib/db/schema'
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
import { workThreadTitle } from '../tenant-data/work-thread-state'
import { visibleDirectAttempt } from '../tenant-data/thread-bindings'
import { workForemanForTask } from '../threads/foreman-directory'
import { foremanFlowSubquery } from './foreman'
import { directTurnOffline } from './direct-turn-sql'
import { ISSUE_TURN_STATES, issueFactoryTurn, issueTurnState } from './issue-subject-sql'
import { activeFactoryQuestion, FACTORY_MERGE_ISSUES, factoryCandidateEvidence, factoryCompletionFacts, factorySourceAllowed, factoryStagesSql, publicFactoryStage, publicFactoryState, type FactoryPublicStage } from './public-flow'
import { BUILTIN_AGENT_PROFILE_ID } from './agent-profile-reference'
import { resolveWorkerForStage } from './worker-contract'

type BlueprintQuery = Pick<Pool, 'query'>
type CoreBlueprintStageId = Exclude<FactoryPublicStage, 'completed' | 'cancelled'>
interface StageCountBucket { active: number; waiting: number; failed: number; total: number }
interface BlueprintStageRun {
  id: string; issueId: string | null; threadId: string | null; homeBotId: string | null; title: string; stage: CoreBlueprintStageId
  internalStage: FactoryStage; status: FactoryStatus; workStatus: UserWorkStatus; workerId: string | null; updatedAt: string
  transitionIds: string[]
}
type BlueprintDocumentView = z.infer<typeof factoryBlueprintSchema> & { digest: string; yaml: string }
interface WorkspaceBlueprintsResponse {
  blueprint: BlueprintDocumentView; stageCounts: Record<CoreBlueprintStageId, StageCountBucket>
  recentRuns: BlueprintStageRun[]; needsYouCount: number
  workerAssignments?: { spec: string; implement: string; review: string }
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
  threadOnly: z.boolean(), delegated: z.boolean(), entrypoint: z.string().nullable(), questionSince: timestamp.nullable(),
  merged: z.boolean(), mergeIssue: z.enum(FACTORY_MERGE_ISSUES).nullable(), accepted: z.boolean(),
  turnKind: z.enum(ISSUE_TURN_STATES).nullable(), turnSince: timestamp.nullable(),
})
const count = { cnt: z.number().int().positive() }
const stageAggRowSchema = flowFacts.extend(count)
const recentFields = {
  id: z.uuid(), issueId: z.uuid().nullable(), threadId: z.uuid().nullable(), homeBotId: z.uuid().nullable(), title: z.string(),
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
    stage, status, reason, reason='direct_turn' AND route ? 'eventId' AS delegated, "updatedAt", ${jsonbText(sql`route`, 'outcome')} AS outcome,
    ${jsonbText(jsonbPath(sql`route`, 'factoryExecution'), 'entrypoint')} AS entrypoint
  FROM ${factoryTasks}
  WHERE "userId" = ${ownerId} AND "workspaceId" = ${workspaceId}
  ORDER BY "issueId", CASE WHEN "issueId" IS NULL THEN "threadId" END, "updatedAt" DESC, id DESC
),
authorized AS (
  SELECT t.id, t."userId", t."workspaceId", t."botId", coalesce(t."issueId",fm.issue_id) AS "issueId", t."threadId", t."attemptId",
    t."sourceEventId", CASE WHEN t."issueId" IS NOT NULL THEN i.status END AS "issueStatus",
    t.stage, CASE WHEN ${sql.raw(directTurnOffline)} THEN 'blocked' ELSE t.status END AS status,
    t.outcome, t.entrypoint, t.delegated, t."issueId" IS NULL AS "threadOnly",
    CASE WHEN th.kind='bot_home' THEN th.bot_id END AS "homeBotId",
    t."updatedAt", th.title AS "threadTitle", i.title AS "issueTitle",
    ${sql.raw(issueTurnState)} AS "turnKind", turn."updatedAt" AS "turnSince",
    (SELECT min(q."updatedAt") FROM factory_questions q
      WHERE q."taskId" = t.id AND q."userId" = t."userId" AND q."issueId" = t."issueId"
        AND q."candidateId" IS NOT DISTINCT FROM t."candidateId" AND ${sql.raw(activeFactoryQuestion)}
    ) AS "questionSince",
    ${sql.raw(factoryCompletionFacts)}
  FROM latest_tasks t
  ${sql.raw(issueFactoryTurn)}
  ${sql.raw(workForemanForTask)}
  LEFT JOIN ${issues} i ON i.id=coalesce(t."issueId",fm.issue_id) AND i."workspaceId"=t."workspaceId" AND i."ownershipState"='bound'
  LEFT JOIN ${threads} th ON th.id=t."threadId" AND th.owner_id=t."userId" AND th.workspace_id=t."workspaceId"
    AND th.issue_id IS NOT DISTINCT FROM coalesce(t."issueId",fm.issue_id) AND th.bot_id IS NOT DISTINCT FROM t."botId"
    AND (th.kind='work' OR (th.kind='bot_home' AND t.reason='foreman')) AND th.archived_at IS NULL
  ${sql.raw(factoryCandidateEvidence)}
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
    AND CASE WHEN fm.id IS NOT NULL THEN fm.task_id=t.id AND fm.hidden_at IS NULL
      WHEN t.reason='foreman' THEN th.kind='bot_home' AND ${foremanFlowSubquery(ownerId, sql`t."threadId"`, 'overview')} IS NOT NULL
      ELSE ${sql.raw(factorySourceAllowed)} END
),
scoped_tasks AS (
  SELECT * FROM authorized
  WHERE "issueStatus" IS DISTINCT FROM 'done' OR merged OR accepted
    OR (stage='execute' AND outcome='answer' AND status='passed')
),
stage_agg AS (
  SELECT stage, status, outcome, "threadOnly", entrypoint, delegated, merged, "mergeIssue", accepted,
    min("questionSince") AS "questionSince", "turnKind", min("turnSince") AS "turnSince", count(*)::integer AS cnt
  FROM scoped_tasks GROUP BY stage, status, outcome, "threadOnly", entrypoint, delegated, merged, "mergeIssue", accepted, ("questionSince" IS NULL), "turnKind"
),
recent AS (
  SELECT t.id, t."issueId", t."homeBotId", coalesce(t."threadId", work.thread_id) AS "threadId",
    left(coalesce(work.title, nullif(t."threadTitle",''), t."issueTitle", ''), 200) AS title,
    t.stage, t.status, t.outcome, t."threadOnly", t.entrypoint, t.delegated, t.merged, t."mergeIssue", t.accepted, t."questionSince", t."turnKind", t."turnSince", t."updatedAt",
    ARRAY(
      SELECT edge.id FROM ${factoryAttempts} visit
      CROSS JOIN LATERAL jsonb_array_elements_text(${jsonbPath(sql`visit.output`, 'blueprint', 'transitionIds')}) WITH ORDINALITY AS edge(id, position)
      WHERE visit."taskId"=t.id AND visit.stage IN (${sql.raw(factoryStagesSql)})
        AND ${jsonbText(jsonbPath(sql`visit.output`, 'blueprint'), 'digest')}=${CORE_BLUEPRINT_VIEW.digest}
        AND CASE WHEN t."threadOnly" THEN visit.id=t."attemptId"
          ELSE ${jsonbText(sql`visit.output`, 'requestEpoch')}=t."sourceEventId"::text END
      ORDER BY visit.position, edge.position
    ) AS "transitionIds",
    coalesce(profile.id::text,
      CASE WHEN ${jsonbText(jsonbPath(sql`assigned."agentDefinition"`, 'agentProfile'), 'profileId')}=${BUILTIN_AGENT_PROFILE_ID}
        THEN ${BUILTIN_AGENT_PROFILE_ID}::text END) AS "workerId"
  FROM (SELECT * FROM scoped_tasks ORDER BY "updatedAt" DESC, id DESC LIMIT ${MAX_RECENT_RUNS}) t
  JOIN ${factoryAttempts} a ON a.id=t."attemptId" AND a."taskId"=t.id
  LEFT JOIN ${agentRuns} assigned ON assigned.id=a."runId" AND assigned."deletedAt" IS NULL
    AND assigned."userId"=t."userId" AND assigned."workspaceId"=t."workspaceId"
    AND assigned."botId" IS NOT DISTINCT FROM t."botId" AND assigned."issueId" IS NOT DISTINCT FROM t."issueId"
    AND (t."issueId" IS NOT NULL OR assigned.thread_id=t."threadId")
  LEFT JOIN ${factoryAgentProfiles} profile ON profile."ownerId"=t."userId" AND profile."workspaceId"=t."workspaceId"
    AND profile.id=${jsonbSafeUuid(jsonbPath(sql`assigned."agentDefinition"`, 'agentProfile'), 'profileId')}
  LEFT JOIN LATERAL (
    SELECT r.thread_id, th.title
    FROM ${factoryAttempts} previous
    JOIN ${agentRuns} r ON r.id=previous."runId" AND r."userId"=t."userId" AND r."workspaceId"=t."workspaceId"
      AND r."issueId" IS NOT DISTINCT FROM t."issueId" AND r."botId" IS NOT DISTINCT FROM t."botId"
    JOIN (SELECT t.id,t.owner_id,t.workspace_id,t.issue_id,t.bot_id,${workThreadTitle} AS title
          FROM ${threads} t WHERE t.kind='work' AND t.archived_at IS NULL) th
      ON th.id=r.thread_id AND th.owner_id=t."userId" AND th.workspace_id=t."workspaceId"
      AND th.issue_id IS NOT DISTINCT FROM t."issueId" AND th.bot_id IS NOT DISTINCT FROM t."botId"
    WHERE previous."taskId"=t.id AND (t."threadId" IS NULL OR r.thread_id=t."threadId")
      AND ${sql.raw(currentTaskThreadRunSql)} AND r."threadRelation" IS DISTINCT FROM 'subagent'
      AND r."threadReplacedBy" IS NULL
    ORDER BY previous.position DESC LIMIT 1
  ) work ON true
)
SELECT (SELECT COALESCE(jsonb_agg(stage_agg), '[]'::jsonb) FROM stage_agg) AS "stageRows",
  (SELECT COALESCE(jsonb_agg(recent ORDER BY "updatedAt" DESC, id DESC), '[]'::jsonb) FROM recent) AS "recentRows",
  (SELECT jsonb_build_object('spec',coalesce(b."defaultPlannerId"::text,'planner'),
    'implement',coalesce(b."defaultProfileId"::text,'implementer'),
    'review',coalesce(b."defaultReviewerId"::text,'reviewer'))
    FROM ${bots} b WHERE b.id=${botId ?? null}::uuid AND b."ownerId"=${ownerId}
    AND b."workspaceId"=${workspaceId} AND b."archivedAt" IS NULL) AS "workerAssignments"`)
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
  const { workStatus } = publicFactoryState(task, { ...row, outcome })
  // Completed work stays on its last visited node. Terminal states aren't diagram nodes.
  const stage = publicFactoryStage(row.stage, 'pending', false, row.threadOnly && !row.delegated && outcome === 'answer') as CoreBlueprintStageId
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
  const { rows: [result] } = await pool.query<{ stageRows: unknown; recentRows: unknown; workerAssignments?: WorkspaceBlueprintsResponse['workerAssignments'] | null }>(statement.sql, statement.params)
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
      id: row.id, issueId: row.issueId, threadId: row.threadId, homeBotId: row.homeBotId, title: row.title,
      stage, internalStage: row.stage, status: row.status, workStatus,
      transitionIds: row.transitionIds,
      workerId: row.workerId === BUILTIN_AGENT_PROFILE_ID || (!row.workerId && !row.threadOnly && workStatus === 'working')
        ? resolveWorkerForStage(row.stage)?.id ?? null : row.workerId,
      updatedAt: new Date(row.updatedAt).toISOString(),
    }
  })

  return {
    blueprint: CORE_BLUEPRINT_VIEW, stageCounts, recentRuns, needsYouCount,
    ...(result.workerAssignments && { workerAssignments: result.workerAssignments }),
  }
}

export function formatBlueprintsError(error: unknown, requestId: string): Response {
  if (error instanceof BlueprintScopeError) {
    return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: error.param })
  }
  throw error
}
