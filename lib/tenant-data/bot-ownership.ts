import 'server-only'
import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { PoolClient, QueryResultRow } from 'pg'
import type { WorkVisibility } from '@mikka/protocol/work-visibility'
import { agentRuns, agents, bots, botModelChoices, deviceRepos, devices, issues, coordinatorMessages, threads } from '../db/schema'
import type { projectOwnedBotSettings } from '../bot-projection'
import type { DispatchTaskIntent } from '../task-create-command'

type Query = Pick<PoolClient, 'query'>
type Actor = {userId: string; workspaceId: string}
type Owner = {ownerId: string; workspaceId: string}
const dialect = new PgDialect()
function rows<T extends QueryResultRow>(q: Query, statement: SQL) {
  const compiled = dialect.sqlToQuery(statement)
  return q.query<T>(compiled.sql, compiled.params)
}

// The caller supplies the same authenticated scope and, when locking, the same
// transaction as the write. No Bot name or first-Bot marker confers authority.

export function archiveBotInScope(q: Query, owner: Owner, botId: string, archived: boolean) {
  return rows<{id: string}>(q, sql`UPDATE ${bots} SET "archivedAt"=CASE WHEN ${archived}::boolean THEN COALESCE("archivedAt", now()) ELSE NULL END, "updatedAt"=now()
      WHERE id=${botId}::uuid AND "ownerId"=${owner.ownerId} AND "workspaceId"=${owner.workspaceId}::uuid
      RETURNING id`)
}

export function lockOwnedBot(q: Query, owner: Owner, botId: string) {
  return rows<{id: string}>(q, sql`SELECT id FROM ${bots} WHERE id=${botId}::uuid AND "ownerId"=${owner.ownerId} AND "workspaceId"=${owner.workspaceId}::uuid FOR UPDATE`)
}

export async function readOwnedBotConfiguration(q: Query, owner: Owner, botId: string) {
  const { rows: [bot] } = await rows<ReturnType<typeof projectOwnedBotSettings>>(q, sql`
    SELECT b.alias,b."environmentId",b."crewTarget",b."defaultAgent",b."defaultProfileId",b."defaultPlannerId",b."runsOn",b.instructions,c.effort
    FROM ${bots} b LEFT JOIN ${botModelChoices} c
      ON c."ownerId"=b."ownerId" AND c."workspaceId"=b."workspaceId" AND c."botKey"=b.id::text
    WHERE b.id=${botId}::uuid AND b."ownerId"=${owner.ownerId} AND b."workspaceId"=${owner.workspaceId}::uuid`)
  return bot
}

export async function readOwnedBotEnvironment(q: Query, owner: Owner, botId: string, lock?: 'share') {
  const { rows: [bot] } = await rows<{environmentId: string | null; repository: string | null}>(q, sql`SELECT "environmentId",repository FROM ${bots}
    WHERE id=${botId}::uuid AND "ownerId"=${owner.ownerId} AND "workspaceId"=${owner.workspaceId}::uuid AND "archivedAt" IS NULL${lock === 'share' ? sql` FOR SHARE` : sql``}`)
  return bot
}

export async function readOwnedBotForEnvironment(q: Query, owner: Owner, environmentId: string) {
  const { rows: [bot, another] } = await rows<{id: string; environmentId: string}>(q, sql`SELECT id, "environmentId" FROM ${bots}
    WHERE "ownerId"=${owner.ownerId} AND "workspaceId"=${owner.workspaceId}::uuid
      AND "environmentId"=${environmentId}::uuid AND "archivedAt" IS NULL
    LIMIT 2`)
  return another ? undefined : bot
}

export async function readBotTaskRequest(q: Query, scope: Owner & {botId: string}, eventId: string) {
  const { rows: [event] } = await rows<{
    payload: Record<string, unknown> & {taskCommand?: DispatchTaskIntent}
    system: boolean; deliveredAt: Date | null; issueId: string | null; activeBot: boolean
    commandIssueId: string | null
  }>(q, sql`SELECT e.payload,e.kind<>'user_message' AS system,e."deliveredAt",e."issueId",c."taskId" AS "commandIssueId",b.id IS NOT NULL AS "activeBot"
    FROM coordinator_events e
    LEFT JOIN ${bots} b ON b.id=e."botId" AND b."ownerId"=e."userId" AND b."workspaceId"=${scope.workspaceId} AND b."archivedAt" IS NULL
    LEFT JOIN task_creation_receipts c ON c."taskId"=e."issueId" AND c."userId"=e."userId" AND c."workspaceId"=b."workspaceId"
      AND c."requestId"::text=e.payload->>'taskCreationRequestId' AND e."deliveredAt" IS NOT NULL AND e.kind='user_message'
      AND c.fingerprint=encode(sha256(convert_to(((e.payload->'taskCommand') ||
        jsonb_build_object('sourceEventId',e.id,'botId',e."botId"))::text,'UTF8')),'hex')
    WHERE e.id=${eventId} AND e."userId"=${scope.ownerId} AND e."botId"=${scope.botId}`)
  return event
}

export function readDefaultBot(q: Query, actor: Actor) {
  return rows<{botId: string}>(q, sql`SELECT b.id AS "botId" FROM ${bots} b
    LEFT JOIN coordinator_bots c ON c."botId"=b.id AND c."ownerId"=b."ownerId" AND c."workspaceId"=b."workspaceId"
    WHERE b."ownerId"=${actor.userId} AND b."workspaceId"=${actor.workspaceId} AND b."archivedAt" IS NULL
    ORDER BY (c."botId" IS NOT NULL) DESC, b."createdAt", b.id LIMIT 1`)
}

/** Continuations need an existing Agent before registration may move it to a replacement device. */
export async function readBotRuntimeAgent(q: Query, actor: Actor, botId: string, harness: string) {
  const { rows: [runtime] } = await rows<{agentId: string}>(q, sql`SELECT r."agentId" FROM bot_cloud_runtimes r
    JOIN ${agents} a ON a.id=r."agentId" AND a."userId"=r."ownerId" AND a.harness=r.harness
    WHERE r."botId"=${botId} AND r."ownerId"=${actor.userId} AND r."workspaceId"=${actor.workspaceId} AND r.harness=${harness}`)
  return runtime?.agentId
}

export async function readBotTaskRuntime(q: Query, actor: Actor, botId: string, harness: string) {
  const { rows: [runtime] } = await rows<{
    botId: string; harness: 'codex' | 'claude_code'; agentId: string; deviceId: string; repoId: string | null
  }>(q, sql`SELECT r."botId",r.harness,r."agentId",d.id AS "deviceId",repo.id AS "repoId" FROM bot_cloud_runtimes r
    JOIN ${bots} b ON b.id=r."botId" AND b."ownerId"=r."ownerId" AND b."workspaceId"=r."workspaceId" AND b."archivedAt" IS NULL
    JOIN bot_desktops desktop ON desktop."botId"=b.id AND desktop."ownerId"=b."ownerId" AND desktop."workspaceId"=b."workspaceId"
    JOIN ${agents} a ON a.id=r."agentId" AND a."userId"=r."ownerId" AND a.harness=r.harness
    JOIN cloud_machines m ON m."deviceId"=a."deviceId" AND m."ownerId"=r."ownerId" AND m."workspaceId"=r."workspaceId"
    JOIN ${devices} d ON d.id=m."deviceId" AND d."ownerId"=r."ownerId" AND d.kind='cloud' AND d.enabled=true
    LEFT JOIN ${deviceRepos} repo ON repo.id=r."repoId" AND repo."userId"=r."ownerId" AND repo."deviceId"=d.id
    WHERE r."botId"=${botId} AND r."ownerId"=${actor.userId} AND r."workspaceId"=${actor.workspaceId}
      AND (${harness}::text='auto' OR r.harness=${harness}) ORDER BY r.harness LIMIT 1`)
  return runtime
}

export function lockFreshBotOrRootThreadVisibility(q: Query, actor: Actor, resource: {kind: 'bot' | 'thread'; id: string}) {
  return rows<{visibility: WorkVisibility}>(q, sql`SELECT p.visibility FROM resource_access_policies p
    WHERE p.kind=${resource.kind} AND p.id=${resource.id} AND p."ownerId"=${actor.userId} AND p."workspaceId"=${actor.workspaceId}
      AND p.provenance='created' AND p.revision=1 AND p."createdAt"=transaction_timestamp()
      AND p.visibility IN ('private','shared') AND p."parentKind" IS DISTINCT FROM 'thread'
      AND ((p.kind='bot' AND EXISTS (SELECT 1 FROM ${bots} b WHERE b.id=p.id AND b."ownerId"=p."ownerId" AND b."workspaceId"=p."workspaceId"))
        OR (p.kind='thread' AND EXISTS (SELECT 1 FROM ${agentRuns} r WHERE r.id=p.id AND r."userId"=p."ownerId" AND r."workspaceId"=p."workspaceId"
          AND r.kind='implement' AND r."retryOf" IS NULL AND r."continuesRunId" IS NULL)))
    FOR UPDATE OF p`)
}

export function readBotsKeptAfterDeletion(q: Query, userId: string, solo: string[]) {
  return rows<{id: string}>(q, sql`select b.id from ${bots} b where b."ownerId" = ${userId} and not (b."workspaceId" = any(${sql.param(solo)}::uuid[]))
     order by b.id`)
}

export function lockRunsKeptAfterDeletion(q: Query, userId: string, solo: string[], keptIssueIds: string[], keptBotIds: string[]) {
  return rows<{id: string; agentId: string}>(q, sql`select r.id,r."agentId" from ${agentRuns} r
     where r."issueId" = any(${sql.param(keptIssueIds)}::uuid[])
        or (r."userId" = ${userId} and r."workspaceId" is not null and not (r."workspaceId" = any(${sql.param(solo)}::uuid[])))
        or r."botId" = any(${sql.param(keptBotIds)}::uuid[])
     order by r.id for update of r`)
}

// Detach the account before owner-based deletion can cascade into retained work.
export function releaseRetainedWorkThreads(q: Query, userId: string, runIds: string[]) {
  return rows(q, sql`UPDATE ${threads} t SET owner_id=NULL, title=NULL
    FROM ${agentRuns} r WHERE r.id=ANY(${sql.param(runIds)}::uuid[]) AND r.kind<>'group_chat'
      AND r.thread_id=t.id AND r."workspaceId"=t.workspace_id AND r."userId"=t.owner_id
      AND t.owner_id=${userId} AND t.kind='work'`)
}

export function readProjectedTelegramOutcome<T extends QueryResultRow>(q: Query, scope: {ownerId: string; workspaceId: string; botId: string | null}, input: {sessionId: string; turnId: string}, streamId: string) {
  return rows<T>(q, sql`SELECT e.id AS "sourceId",e."issueId",
      e.payload->'telegram' AS telegram,m.message,
      i."userId" AS "issueOwner",i."workspaceId" AS "issueWorkspace",i."ownershipState",
      jsonb_build_object('type', 'doc', 'attrs', i.content->'attrs') AS "issueContent"
      FROM eve_sessions s JOIN ${bots} b ON b.id=s.bot_id AND b."ownerId"=s.owner_id AND b."workspaceId"=s.workspace_id
      JOIN eve_turn_sources t ON t.session_id=s.session_id AND t.turn_id=${input.turnId}
      JOIN coordinator_events e ON e.id=t.source_event_id AND e."userId"=s.owner_id AND e."botId"=s.bot_id AND e."deliveredAt" IS NOT NULL
        AND e.kind='user_message' AND e.payload->'telegram' IS NOT NULL AND e.payload->>'source' IS DISTINCT FROM 'schedule_due'
      JOIN eve_projection_receipts p ON p.session_id=s.session_id AND p.event_key=t.turn_id
      JOIN ${coordinatorMessages} m ON m."userId"=s.owner_id AND m."botId"=s.bot_id AND m.message->>'mikkaStreamId'=${streamId} AND m.message->>'role'='assistant'
      LEFT JOIN ${issues} i ON i.id=e."issueId"
      WHERE s.session_id=${input.sessionId} AND s.owner_id=${scope.ownerId} AND s.bot_id=${scope.botId} AND s.workspace_id=${scope.workspaceId} AND s.surface='web'
      ORDER BY m.position DESC LIMIT 1`)
}
