import type { PoolClient } from 'pg'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { AutomationView, WebhookBatch } from './automation-view'
import { issues } from '../db/schema'
import { issueVisibilityPredicate } from '../issue-visibility-policy'
import { jsonbSafeUuidSql } from '../primitives/jsonb-predicates'
import { ScheduleError, SCHEDULE_PAGE_MAX, type Actor, type Command } from './contract'
import {
  cancellableRun, COUNTED, publicBatch, SCHEDULE_COLUMNS, WEBHOOK_BATCH, WEBHOOK_BATCH_COLUMNS,
  type Schedule, type WorkspaceAccess,
} from './store-types'

export async function recordScheduleSource(tx: PoolClient, issueId: string, userId: string, workspaceId: string, scheduleId: string) {
  await drizzle(tx).update(issues).set({ sourceScheduleId: scheduleId })
    .where(and(eq(issues.id, issueId), eq(issues.userId, userId), eq(issues.workspaceId, workspaceId), isNull(issues.sourceScheduleId)))
}

export async function listSchedules(
  tx: PoolClient,
  actor: Actor,
  access: WorkspaceAccess,
  cmd: Extract<Command, { action: 'list' }>,
) {
  const limit = cmd.limit ?? SCHEDULE_PAGE_MAX
  const [at, id] = cmd.cursor?.split('/') ?? []
  // The report chat (bot_id) may be the default even for an unassigned reminder.
  // Match the explicit dispatch destination before counting and paginating.
  const visible = `workspace_id IS NOT DISTINCT FROM $1::uuid
      AND ((visibility = 'workspace' AND $1::uuid IS NOT NULL)
        OR (visibility = 'owner' AND owner_id = $2 AND bot_id IS NOT DISTINCT FROM $3::uuid))
      AND ($4::boolean IS FALSE OR owner_id = $2)
      AND ($5::boolean IS FALSE OR definition->'timing'->>'kind' <> 'manual')
      AND (status_before_delete IS NOT NULL)=$6::boolean
      AND ($7::uuid IS NULL OR (definition#>>'{task,kind}'='dispatch_task'
        AND lower(definition#>>'{task,botId}')=$7::uuid::text))`
  const scope = [actor.workspaceId, actor.ownerId, actor.botId, cmd.owner === 'me', cmd.trigger === 'schedule', cmd.deleted ?? false, cmd.botId ?? null]
  const { rows } = await tx.query<Schedule & Pick<AutomationView, 'code_review'> & { page_cursor: string; last_run_at: Date | null }>(`
    SELECT ${SCHEDULE_COLUMNS},
      COALESCE((SELECT jsonb_build_object('repository',r.repository,'enabled',r.enabled)
        FROM workspace_code_review_repositories r
        WHERE r."scheduleId"=user_schedules.id AND r."workspaceId"=user_schedules.workspace_id),
        CASE WHEN request_id LIKE 'code-review:%' THEN to_jsonb('unavailable'::text) END) AS code_review,
      (SELECT max(o.started_at) FROM schedule_occurrences o WHERE o.schedule_id=user_schedules.id) AS last_run_at,
      EXISTS(SELECT 1 FROM schedule_pins p WHERE p.schedule_id=user_schedules.id AND p.user_id=$2) AS pinned, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '/' || id AS page_cursor
    FROM user_schedules
    WHERE ${visible}
      AND ($8::uuid IS NULL OR id = $8::uuid)
      AND ($9::timestamptz IS NULL OR (created_at, id) < ($9::timestamptz, $10::uuid))
    ORDER BY created_at DESC, id DESC
    LIMIT $11`, [...scope, cmd.scheduleId ?? null, at ?? null, id ?? null, limit + 1])
  const page = rows.slice(0, limit)
  // 运行中 N / 已暂停 N: the whole filtered list's sizes, read with its first page (the rows arrive 100 at a time).
  const counts = cmd.cursor || cmd.scheduleId ? undefined : (await tx.query<{ active: number; paused: number }>(`
    SELECT count(*) FILTER (WHERE status = 'active')::int AS active, count(*) FILTER (WHERE status = 'paused')::int AS paused
    FROM user_schedules WHERE ${visible}`, scope)).rows[0]
  return {
    ...(counts ? { counts } : {}),
    // 接手 is offered to an owner or admin on another person's workspace automation.
    schedules: page.map(({ page_cursor: _cursor, ...schedule }) => ({ ...schedule, can_take_over: schedule.visibility === 'workspace' && schedule.owner_id !== actor.ownerId && access.role !== 'member' })),
    nextCursor: rows.length > limit ? page[limit - 1]!.page_cursor : null,
  }
}

export async function scheduleHistory(
  tx: PoolClient,
  actor: Actor,
  access: WorkspaceAccess,
  row: Schedule,
  cmd: Extract<Command, { action: 'history' }>,
) {
  // Seeing that a workspace schedule ran is collaboration; reading what it returned is not. Only the
  // creator, and an owner/admin, get result, error and the operation identity; any other active member
  // sees only their own thread links plus the run's status and timestamps. A member of a workspace that has no
  // roles runs as 'member'. Visibility is unchanged: an owner-only row is already 404 above.
  const privileged = row.owner_id === actor.ownerId || access.role !== 'member'
  if (cmd.batches) {
    if (!privileged) throw new ScheduleError('scheduleAdminRequired', 403)
    const { status, limit = SCHEDULE_PAGE_MAX, cursor } = cmd.batches
    const [at, id] = cursor?.split('/') ?? []
    const { rows } = await tx.query<WebhookBatch & { page_cursor: string }>(`WITH batches AS (
        SELECT ${WEBHOOK_BATCH_COLUMNS}
        FROM schedule_occurrences
        WHERE schedule_id=$1 AND ${WEBHOOK_BATCH}
      )
      SELECT *, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '/' || id AS page_cursor
      FROM batches WHERE ($3::text IS NULL OR status=$3)
        AND ($4::timestamptz IS NULL OR (created_at, id) < ($4::timestamptz, $5::uuid))
      ORDER BY created_at DESC, id DESC LIMIT $6`,
    [row.id, row.version, status ?? null, at ?? null, id ?? null, limit + 1])
    const page = rows.slice(0, limit)
    return {
      batches: page.map(({ page_cursor: _cursor, ...batch }) => publicBatch(batch)),
      nextCursor: rows.length > limit ? page[limit - 1]!.page_cursor : null,
    }
  }
  // A run remains part of its Workspace's history when the Task it
  // produced or read changes audience. Its stored Task snapshot follows
  // the current content ACL, including for the schedule creator/admin.
  const taskVisible = issueVisibilityPredicate(actor.ownerId, row.workspace_id ? [row.workspace_id] : [])
  const ownThread = sql`o.result ? 'threadId' AND o.result->>'requestedBy'=${actor.ownerId} AND EXISTS (
    SELECT 1 FROM threads t WHERE t.id=CASE WHEN pg_input_is_valid(o.result->>'threadId','uuid') THEN (o.result->>'threadId')::uuid END
      AND t.owner_id=${actor.ownerId} AND t.workspace_id=${row.workspace_id} AND t.kind='work' AND t.archived_at IS NULL
      AND (t.issue_id IS NULL OR EXISTS (SELECT 1 FROM ${issues} WHERE ${issues.id}=t.issue_id AND ${taskVisible})))`
  const result = sql`CASE
    WHEN o.definition#>>'{task,kind}' NOT IN ('dispatch_task','issue_snapshot') THEN o.result
    WHEN ${ownThread} THEN o.result - 'turnRequestId'
    WHEN EXISTS (SELECT 1 FROM ${issues} WHERE ${issues.id}=CASE
      WHEN pg_input_is_valid(o.result->>'id','uuid') THEN (o.result->>'id')::uuid END
      AND ${taskVisible}) THEN o.result
    END`
  // Composio triggers carry personal external payloads (mail, calendar, docs); expose metadata only to every history reader.
  const composioTrigger = sql`jsonb_build_object('event', jsonb_build_object(
    'source', 'composio',
    'toolkit', o.trigger->'event'->'toolkit',
    'trigger', o.trigger->'event'->'trigger',
    'accountId', o.trigger->'event'->'accountId'
  ))`
  // Only the operator page reads the original webhook. Bot history carries ordered receipt times.
  const trigger = actor.direct
    ? sql`CASE WHEN o.trigger->'event'->>'source'='composio' THEN ${composioTrigger} ELSE o.trigger END`
    : sql`CASE
        WHEN o.trigger->'event'->>'source'='composio' THEN ${composioTrigger}
        WHEN o.trigger ? 'webhook' THEN
          jsonb_build_object('webhook', jsonb_build_object('requests', ARRAY(
            SELECT jsonb_build_object('at', receipt.at)
            FROM jsonb_path_query(o.trigger, '$.webhook.requests[*].at ? (@.type() == "string")')
              WITH ORDINALITY AS receipt(at, position) ORDER BY position
          )))
        ELSE o.trigger END`
  const details = privileged ? sql`operation_id,event_id,${result} AS result,error,${trigger} AS trigger,
    (${sql.raw(cancellableRun)} AND version=${row.version}) AS can_cancel`
    : sql`NULL AS operation_id,NULL AS event_id,CASE WHEN ${ownThread} THEN o.result - 'turnRequestId' END AS result,
      NULL AS error,NULL AS trigger,false AS can_cancel`
  // drizzle(tx).execute returns raw PG timestamptz text ("YYYY-MM-DD HH:MM:SS+00"); format as UTC ISO-8601 for wire clients.
  const { rows } = await drizzle(tx).execute(sql`SELECT id,schedule_id,version,
    to_char(o.due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS due_at,
    status,attempts,
    to_char(o.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS started_at,
    to_char(o.finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS finished_at,
    to_char(o.reported_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS reported_at,
    ${details}
    FROM schedule_occurrences o WHERE schedule_id=${row.id} ORDER BY o.due_at DESC LIMIT 100`)
  return { occurrences: rows }
}

export async function scheduleUsage(
  tx: PoolClient,
  actor: Actor,
  access: WorkspaceAccess,
  row: Schedule,
  cmd: Extract<Command, { action: 'usage' }>,
) {
  // Days in the automation's own time zone. Cost is what the tasks it made spent through hosted models, billed
  // to the day the run started; like a run's result it is shown to the creator and owners/admins only.
  const days = cmd.days ?? 14
  const zone = row.definition.timezone
  const runs = await tx.query<{ day: string; runs: number; skipped: number; tasks: number }>(`SELECT to_char((created_at AT TIME ZONE $2)::date,'YYYY-MM-DD') AS day,
    count(*) FILTER (WHERE ${COUNTED})::int runs,count(*) FILTER (WHERE status='skipped')::int skipped,count(*) FILTER (WHERE result ? 'eventId' OR result ? 'threadId')::int tasks
    FROM schedule_occurrences WHERE schedule_id=$1 AND created_at>=(date_trunc('day',now() AT TIME ZONE $2)-($3::int-1)*interval '1 day') AT TIME ZONE $2 GROUP BY 1 ORDER BY 1 DESC`, [row.id, zone, days])
  const privileged = row.owner_id === actor.ownerId || access.role !== 'member'
  // A private thread may contain unrelated interactive work. Attribute
  // only the Worker that this specific Foreman turn actually delegated.
  const cost = privileged ? (await tx.query<{ day: string; cost: string }>(`SELECT to_char((u."createdAt" AT TIME ZONE $2)::date,'YYYY-MM-DD') AS day,COALESCE(sum(u."costMicroUsd"),0)::text cost
    FROM agent_runs r JOIN hosted_usage u ON u."usageRunId"=r.id
    WHERE EXISTS (SELECT 1 FROM schedule_occurrences o WHERE o.schedule_id=$1 AND o.definition#>>'{task,kind}'='dispatch_task'
      AND ((o.result ? 'eventId' AND r."issueId"=${jsonbSafeUuidSql('o.result', 'id')})
        OR EXISTS (SELECT 1 FROM factory_thread_turns f WHERE f.request_id=${jsonbSafeUuidSql('o.result','turnRequestId')}
          AND f.thread_id=${jsonbSafeUuidSql('o.result','threadId')} AND f.owner_id=o.result->>'requestedBy'
          AND f.owner_id=r."userId" AND f.workspace_id=r."workspaceId" AND f.worker_run_id=r.id)))
    AND COALESCE(u."billingSource",'credits')='credits'
    AND u."createdAt">=(date_trunc('day',now() AT TIME ZONE $2)-($3::int-1)*interval '1 day') AT TIME ZONE $2 GROUP BY 1`, [row.id, zone, days])).rows : []
  const spent = new Map(cost.map(item => [item.day, Number(item.cost)]))
  const byDay = new Map(runs.rows.map(item => [item.day, item]))
  for (const day of spent.keys()) if (!byDay.has(day)) byDay.set(day, { day, runs: 0, skipped: 0, tasks: 0 })
  return { timezone: zone, maxRunsPerDay: row.definition.maxRunsPerDay ?? null, days: [...byDay.values()].sort((a, b) => b.day.localeCompare(a.day)).map(item => ({ ...item, costMicroUsd: privileged ? spent.get(item.day) ?? 0 : null })) }
}
