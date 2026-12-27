import type { PoolClient } from 'pg'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { WebhookBatch } from './automation-view'
import { issues } from '../db/schema'
import { issueVisibilityPredicate } from '../issue-visibility-policy'
import { jsonbSafeUuidSql } from '../primitives/jsonb-predicates'
import { ScheduleError, SCHEDULE_PAGE_MAX, type Actor, type Command } from './contract'
import {
  cancellableRun, COUNTED, publicBatch, SCHEDULE_COLUMNS, WEBHOOK_BATCH, WEBHOOK_BATCH_COLUMNS,
  type Schedule, type WorkspaceAccess,
} from './store-types'

export async function listSchedules(
  tx: PoolClient,
  actor: Actor,
  access: WorkspaceAccess,
  cmd: Extract<Command, { action: 'list' }>,
) {
  const limit = cmd.limit ?? SCHEDULE_PAGE_MAX
  const [at, id] = cmd.cursor?.split('/') ?? []
  // 我的自动化 (owner) and 定时 (trigger) narrow the same visible set; the counts below follow them too.
  const visible = `workspace_id IS NOT DISTINCT FROM $1::uuid
      AND ((visibility = 'workspace' AND $1::uuid IS NOT NULL)
        OR (visibility = 'owner' AND owner_id = $2 AND bot_id IS NOT DISTINCT FROM $3::uuid))
      AND ($4::boolean IS FALSE OR owner_id = $2)
      AND ($5::boolean IS FALSE OR definition->'timing'->>'kind' <> 'manual')
      AND (status_before_delete IS NOT NULL)=$6::boolean`
  const scope = [actor.workspaceId, actor.ownerId, actor.botId, cmd.owner === 'me', cmd.trigger === 'schedule', cmd.deleted ?? false]
  const { rows } = await tx.query<Schedule & { page_cursor: string }>(`
    SELECT ${SCHEDULE_COLUMNS}, EXISTS(SELECT 1 FROM schedule_pins p WHERE p.schedule_id=user_schedules.id AND p.user_id=$2) AS pinned, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '/' || id AS page_cursor
    FROM user_schedules
    WHERE ${visible}
      AND ($7::uuid IS NULL OR id = $7::uuid)
      AND ($8::timestamptz IS NULL OR (created_at, id) < ($8::timestamptz, $9::uuid))
    ORDER BY created_at DESC, id DESC
    LIMIT $10`, [...scope, cmd.scheduleId ?? null, at ?? null, id ?? null, limit + 1])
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
  // sees the run's status and timestamps with those fields blank. A member of a workspace that has no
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
  const result = sql`CASE
    WHEN o.definition#>>'{task,kind}' NOT IN ('dispatch_task','issue_snapshot') THEN o.result
    WHEN EXISTS (SELECT 1 FROM ${issues} WHERE ${issues.id}=CASE
      WHEN pg_input_is_valid(o.result->>'id','uuid') THEN (o.result->>'id')::uuid END
      AND ${taskVisible}) THEN o.result
    END`
  // Only the operator page reads the original webhook. Bot history carries ordered receipt times.
  const trigger = actor.direct ? sql`o.trigger` : sql`CASE WHEN o.trigger ? 'webhook' THEN
    jsonb_build_object('webhook', jsonb_build_object('requests', ARRAY(
      SELECT jsonb_build_object('at', receipt.at)
      FROM jsonb_path_query(o.trigger, '$.webhook.requests[*].at ? (@.type() == "string")')
        WITH ORDINALITY AS receipt(at, position) ORDER BY position
    ))) ELSE o.trigger END`
  const details = privileged ? sql`operation_id,event_id,${result} AS result,error,${trigger} AS trigger,
    (${sql.raw(cancellableRun)} AND version=${row.version}) AS can_cancel`
    : sql`NULL AS operation_id,NULL AS event_id,NULL AS result,NULL AS error,NULL AS trigger,false AS can_cancel`
  const { rows } = await drizzle(tx).execute(sql`SELECT id,schedule_id,version,due_at,status,attempts,started_at,finished_at,reported_at,${details}
    FROM schedule_occurrences o WHERE schedule_id=${row.id} ORDER BY due_at DESC LIMIT 100`)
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
    count(*) FILTER (WHERE ${COUNTED})::int runs,count(*) FILTER (WHERE status='skipped')::int skipped,count(*) FILTER (WHERE result ? 'eventId')::int tasks
    FROM schedule_occurrences WHERE schedule_id=$1 AND created_at>=(date_trunc('day',now() AT TIME ZONE $2)-($3::int-1)*interval '1 day') AT TIME ZONE $2 GROUP BY 1 ORDER BY 1 DESC`, [row.id, zone, days])
  const privileged = row.owner_id === actor.ownerId || access.role !== 'member'
  // Each task the automation made counts once, whether a run made it or added to it ('single'), on the day it spent.
  const cost = privileged ? (await tx.query<{ day: string; cost: string }>(`SELECT to_char((u."createdAt" AT TIME ZONE $2)::date,'YYYY-MM-DD') AS day,COALESCE(sum(u."costMicroUsd"),0)::text cost
    FROM (SELECT DISTINCT ${jsonbSafeUuidSql('result', 'id')} task FROM schedule_occurrences WHERE schedule_id=$1 AND definition#>>'{task,kind}'='dispatch_task' AND result ? 'id') t
    JOIN agent_runs r ON r."issueId"=t.task JOIN hosted_usage u ON u."usageRunId"=r.id
    WHERE COALESCE(u."billingSource",'credits')='credits'
    AND u."createdAt">=(date_trunc('day',now() AT TIME ZONE $2)-($3::int-1)*interval '1 day') AT TIME ZONE $2 GROUP BY 1`, [row.id, zone, days])).rows : []
  const spent = new Map(cost.map(item => [item.day, Number(item.cost)]))
  const byDay = new Map(runs.rows.map(item => [item.day, item]))
  for (const day of spent.keys()) if (!byDay.has(day)) byDay.set(day, { day, runs: 0, skipped: 0, tasks: 0 })
  return { timezone: zone, maxRunsPerDay: row.definition.maxRunsPerDay ?? null, days: [...byDay.values()].sort((a, b) => b.day.localeCompare(a.day)).map(item => ({ ...item, costMicroUsd: privileged ? spent.get(item.day) ?? 0 : null })) }
}
