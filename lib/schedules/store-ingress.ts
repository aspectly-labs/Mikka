import { createHash, randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { WebhookBatch, WebhookBatchClosure } from './automation-view'
import { ScheduleError } from './contract'
import { composioTriggerMatches, type ComposioAutomationEvent } from './composio-events'
import { triggerMatches, type GitHubAutomationEvent } from './github-events'
import { linearTriggerMatches, type LinearAutomationEvent } from './linear-events'
import { slackTriggerMatches, type SlackAutomationEvent } from './slack-events'
import { WEBHOOK_BATCH_BYTES, WEBHOOK_BATCH_REQUESTS, type WebhookRequest } from './webhook'
import {
  COLLECTING_WINDOW, OPEN_WEBHOOK_WINDOW, publicBatch, scheduleOperationId,
  WEBHOOK_BATCH, WEBHOOK_BATCH_COLUMNS, WEBHOOK_BODY_BYTES,
  type OccurrenceTrigger, type Schedule, type StoreHost, type WorkspaceAccess,
} from './store-types'

/** Close only a collecting window under the same schedule lock used by ingress. The normal worker owns dispatch. */
export async function closeWebhookBatch(
  host: StoreHost,
  tx: PoolClient,
  row: Schedule,
  batchId: string,
  action: 'flush_batch' | 'cancel_batch',
  access: WorkspaceAccess,
) {
  if (row.status !== 'active') throw new ScheduleError('scheduleNotActive')
  const batch = (await tx.query<{ closedBy: string | null }>(`SELECT trigger#>>'{webhook,closedBy}' AS "closedBy"
    FROM schedule_occurrences WHERE schedule_id=$1 AND version=$2 AND id=$3 AND ${WEBHOOK_BATCH} FOR UPDATE`,
  [row.id, row.version, batchId])).rows[0]
  if (!batch) throw new ScheduleError('scheduleBatchNotFound', 404)
  const status: 'queued' | 'cancelled' = action === 'flush_batch' ? 'queued' : 'cancelled'
  const replayed = batch.closedBy === action
  if (!replayed) {
    const open = await tx.query(`SELECT 1 WHERE $3::uuid=(${COLLECTING_WINDOW})`, [row.id, row.version, batchId])
    if (!open.rowCount) throw new ScheduleError('scheduleBatchClosed')
    if (action === 'flush_batch') {
      await host.permission(tx, await host.runner(access, row, row.definition), row.bot_id, row.workspace_id, row.definition)
      await tx.query(`UPDATE schedule_occurrences SET next_retry_at=LEAST(statement_timestamp(),$2::timestamptz),
        trigger=jsonb_set(trigger,'{webhook}',(trigger->'webhook') || jsonb_build_object('closedBy','flush_batch','closedAt',statement_timestamp())) WHERE id=$1`, [batchId, host.clock()])
    } else {
      // Retain the aggregate payload size, timestamps and deduplication hashes while erasing every body.
      await tx.query(`UPDATE schedule_occurrences SET status='cancelled',finished_at=statement_timestamp(),reported_at=statement_timestamp(),
        trigger=jsonb_build_object('webhook',jsonb_build_object('closedBy','cancel_batch','closedAt',statement_timestamp(),'byteCount',${WEBHOOK_BODY_BYTES},'requests',(
          SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('at',r->'at','keyHash',
            encode(sha256(convert_to(r->>'key','UTF8')),'hex'))) ORDER BY n)
          FROM jsonb_array_elements(trigger->'webhook'->'requests') WITH ORDINALITY AS requests(r,n)
        ))) WHERE id=$1`, [batchId])
    }
    await host.listChanged(tx, row.workspace_id)
  }
  const { rows: [record] } = await tx.query<WebhookBatch>(`SELECT ${WEBHOOK_BATCH_COLUMNS}
    FROM schedule_occurrences WHERE schedule_id=$1 AND version=$2 AND id=$3`, [row.id, row.version, batchId])
  return { ...publicBatch(record!), batchId, status, replayed } satisfies WebhookBatchClosure
}

/** One event run for an automation, once per delivery; over maxConcurrent or the daily cap it is a skipped run. */
async function queueEvent(host: StoreHost, candidate: Schedule, deliveryKey: string, trigger: OccurrenceTrigger) {
  return host.transaction(async tx => {
    const row = (await tx.query<Schedule>(`SELECT * FROM user_schedules WHERE id=$1 AND status='active' FOR UPDATE`, [candidate.id])).rows[0]
    if (!row || row.version !== candidate.version) return 0
    const operation = scheduleOperationId(row.id, `event:${deliveryKey}`)
    if ((await tx.query('SELECT 1 FROM schedule_occurrences WHERE operation_id=$1', [operation])).rowCount) return 0
    const { rows: [busy] } = await tx.query<{ n: number }>(`SELECT count(*)::int n FROM schedule_occurrences WHERE schedule_id=$1 AND status IN ('pending','running')`, [row.id])
    const reason = busy.n >= (row.definition.maxConcurrent ?? 1) ? 'concurrencyLimit' : await host.dailyFull(tx, row) ? 'dailyRunLimit' : null
    const limited = reason !== null
    const inserted = await tx.query(`INSERT INTO schedule_occurrences(id,schedule_id,version,due_at,definition,status,operation_id,next_retry_at,execution_decision,trigger,error,finished_at,reported_at)
      VALUES($1,$2,$3,clock_timestamp(),$4,$5,$6,$9::timestamptz,'execute',$7,$8,CASE WHEN $5='skipped' THEN $9::timestamptz END,CASE WHEN $5='skipped' THEN $9::timestamptz END) ON CONFLICT DO NOTHING`,
      [randomUUID(), row.id, row.version, row.definition, limited ? 'skipped' : 'pending', operation, trigger, reason, host.clock()])
    if (inserted.rowCount) await host.listChanged(tx, row.workspace_id)
    return inserted.rowCount && !limited ? 1 : 0
  })
}

/**
 * A verified GitHub delivery: one run for each active automation that has a trigger taking any of its events, keyed
 * by the delivery so a redelivery adds nothing. The repository must still be usable in the automation's workspace.
 * Over the concurrency limit the event is recorded as skipped. Returns how many runs were queued.
 */
export async function fireGitHubEvents(host: StoreHost, deliveryKey: string, events: readonly GitHubAutomationEvent[]) {
  if (!events.length) return 0
  const repositories = [...new Set(events.map(event => event.repository))]
  const names = [...new Set(events.map(event => event.event))]
  const candidates = (await host.pool.query<Schedule>(`SELECT * FROM user_schedules s WHERE status='active' AND definition ? 'events' AND workspace_id IS NOT NULL
    AND EXISTS(SELECT 1 FROM jsonb_array_elements(s.definition->'events') t WHERE t->>'event'=ANY($1::text[]) AND (t->'repositories') ?| $2::text[])`, [names, repositories])).rows
  let queued = 0
  const usable = new Map<string, boolean>()
  for (const candidate of candidates) {
    const matched = events.flatMap(event => (candidate.definition.events ?? []).flatMap((trigger, index) => triggerMatches(trigger, event) ? [{ event, index }] : []))
    if (!matched.length) continue
    const event = matched[0]!.event
    const key = `${candidate.workspace_id}:${event.repository}`
    if (!usable.has(key)) {
      // Propagate real DB/lookup errors so GitHub redelivers instead of silently dropping events.
      usable.set(key, host.automation.repository ? await host.automation.repository(candidate.workspace_id!, event.repository) : false)
    }
    if (!usable.get(key)) continue
    queued += await queueEvent(host, candidate, deliveryKey, { event, triggers: [...new Set(matched.filter(item => item.event === event).map(item => item.index))] })
  }
  return queued
}

/**
 * A verified Linear delivery, the same way: one run per automation whose Linear trigger takes one of its events, while
 * the creator still has a Linear connection to the event's organization (that is what lets them see its teams).
 */
export async function fireLinearEvents(host: StoreHost, deliveryKey: string, events: readonly LinearAutomationEvent[]) {
  if (!events.length) return 0
  const names = [...new Set(events.map(event => event.event))]
  const teams = [...new Set(events.map(event => event.teamId))]
  const candidates = (await host.pool.query<Schedule>(`SELECT s.* FROM user_schedules s JOIN linear_connections c ON c."userId"=COALESCE(s.run_as_user_id,s.owner_id) AND c."organizationId"=$3 AND c."revokedAt" IS NULL
    WHERE s.status='active' AND s.definition ? 'events' AND s.workspace_id IS NOT NULL
    AND EXISTS(SELECT 1 FROM jsonb_array_elements(s.definition->'events') t WHERE t->>'source'='linear' AND t->>'event'=ANY($1::text[]) AND (t->'teams') ?| $2::text[])`, [names, teams, events[0]!.organizationId])).rows
  let queued = 0
  for (const candidate of candidates) {
    const matched = events.flatMap(event => (candidate.definition.events ?? []).flatMap((trigger, index) => trigger.source === 'linear' && linearTriggerMatches(trigger, event) ? [{ event, index }] : []))
    if (!matched.length) continue
    const event = matched[0]!.event
    queued += await queueEvent(host, candidate, deliveryKey, { event, triggers: [...new Set(matched.filter(item => item.event === event).map(item => item.index))] })
  }
  return queued
}

/**
 * A signed Slack event, the same way: one run per automation whose Slack trigger takes it, in a workspace whose Slack
 * installation is this app's install in this team, while the creator is still a member of that installation.
 */
export async function fireSlackEvents(host: StoreHost, deliveryKey: string, events: readonly SlackAutomationEvent[]) {
  if (!events.length) return 0
  const first = events[0]!
  const names = [...new Set(events.map(event => event.event))]
  const channels = [...new Set(events.map(event => event.channel))]
  const candidates = (await host.pool.query<Schedule>(`SELECT s.* FROM user_schedules s
    JOIN mikka_slack_installations i ON i.workspace_id=s.workspace_id AND i.app_id=$3 AND i.team_id=$4 AND NOT i.revoking
    JOIN mikka_slack_members m ON m.installation_id=i.id AND m.user_id=COALESCE(s.run_as_user_id,s.owner_id)
    WHERE s.status='active' AND s.definition ? 'events'
    AND EXISTS(SELECT 1 FROM jsonb_array_elements(s.definition->'events') t WHERE t->>'source'='slack' AND t->>'event'=ANY($1::text[]) AND (t->'channels') ?| $2::text[])`, [names, channels, first.appId, first.teamId])).rows
  let queued = 0
  for (const candidate of candidates) {
    const matched = events.flatMap(event => (candidate.definition.events ?? []).flatMap((trigger, index) => trigger.source === 'slack' && slackTriggerMatches(trigger, event) ? [{ event, index }] : []))
    if (!matched.length) continue
    const event = matched[0]!.event
    queued += await queueEvent(host, candidate, deliveryKey, { event, triggers: [...new Set(matched.filter(item => item.event === event).map(item => item.index))] })
  }
  return queued
}

/**
 * A verified Composio trigger delivery: one run per active automation whose Composio trigger takes one of its events,
 * scoped to the runner (`COALESCE(run_as_user_id, owner_id)`), keyed by the delivery so a redelivery adds nothing.
 */
export async function fireComposioEvents(host: StoreHost, deliveryKey: string, events: readonly ComposioAutomationEvent[]) {
  if (!events.length) return 0
  const userIds = [...new Set(events.map(event => event.userId))]
  const triggers = [...new Set(events.map(event => event.trigger.toUpperCase()))]
  const candidates = (await host.pool.query<Schedule>(`SELECT * FROM user_schedules s
    WHERE s.status='active' AND s.definition ? 'events' AND s.workspace_id IS NOT NULL
      AND COALESCE(s.run_as_user_id,s.owner_id)=ANY($1::text[])
      AND EXISTS(SELECT 1 FROM jsonb_array_elements(s.definition->'events') t
        WHERE t->>'source'='composio' AND upper(t->>'trigger')=ANY($2::text[]))`, [userIds, triggers])).rows
  if (!candidates.length) return 0
  const resolvedConfigs = new Map<string, Record<string, unknown> | null>()
  const readConfig = async (triggerId: string | null): Promise<Record<string, unknown> | null> => {
    if (!triggerId || !host.automation.composioTriggerConfig) return null
    if (!resolvedConfigs.has(triggerId)) {
      resolvedConfigs.set(triggerId, await host.automation.composioTriggerConfig(triggerId))
    }
    return resolvedConfigs.get(triggerId) ?? null
  }
  let queued = 0
  for (const candidate of candidates) {
    const runner = candidate.run_as_user_id ?? candidate.owner_id
    const preMatched = events.flatMap(event =>
      event.userId !== runner
        ? []
        : (candidate.definition.events ?? []).flatMap((trigger, index) =>
          trigger.source === 'composio'
          && trigger.trigger.toUpperCase() === event.trigger.toUpperCase()
          && (!trigger.accountId || event.accountId === trigger.accountId)
            ? [{ event, trigger, index }]
            : []))
    if (!preMatched.length) continue
    const matched: { event: ComposioAutomationEvent; index: number }[] = []
    for (const item of preMatched) {
      const instanceConfig = await readConfig(item.event.triggerId)
      if (composioTriggerMatches(item.trigger, item.event, instanceConfig)) {
        matched.push({ event: item.event, index: item.index })
      }
    }
    if (!matched.length) continue
    const event = matched[0]!.event
    queued += await queueEvent(host, candidate, deliveryKey, { event, triggers: [...new Set(matched.filter(item => item.event === event).map(item => item.index))] })
  }
  return queued
}

/**
 * A request to an automation's webhook URL. With batchMinutes 0 it is a run now; otherwise it joins the run that is
 * still gathering requests, or starts one due batchMinutes from now. Over maxConcurrent or the daily cap the request
 * is recorded as a skipped run, with its body, and no chat report. The sender's request ID is taken once.
 */
export async function receiveWebhook(
  host: StoreHost,
  keyHash: string,
  body: string,
  requestKey?: string,
): Promise<{ status: 'queued' | 'batched' | 'duplicate' | 'skipped'; reason?: string; dueAt?: string }> {
  return host.transaction(async tx => {
    const row = (await tx.query<Schedule>('SELECT * FROM user_schedules WHERE webhook_key_hash=$1 FOR UPDATE', [keyHash])).rows[0]
    if (!row || !row.definition.webhook || row.status === 'cancelled' || row.status === 'completed' || !row.workspace_id) throw new ScheduleError('scheduleNotFound', 404)
    if (row.status !== 'active') throw new ScheduleError('scheduleNotActive', 409)
    if (requestKey && (await tx.query(`SELECT 1 FROM schedule_occurrences WHERE schedule_id=$1
      AND (trigger->'webhook'->'requests' @> $2::jsonb OR trigger->'webhook'->'requests' @> $3::jsonb) LIMIT 1`,
    [row.id, JSON.stringify([{ key: requestKey }]), JSON.stringify([{ keyHash: createHash('sha256').update(requestKey).digest('hex') }])])).rowCount) return { status: 'duplicate' as const }
    const now = (await tx.query<{ now: Date }>('SELECT clock_timestamp() now')).rows[0]!.now
    const request: WebhookRequest = { at: now.toISOString(), body, ...(requestKey ? { key: requestKey } : {}) }
    const batch = row.definition.webhook.batchMinutes
    if (batch > 0) {
      const open = (await tx.query<{ id: string; n: number; bytes: number; due: Date }>(`SELECT id,jsonb_array_length(trigger->'webhook'->'requests')::int n,octet_length(trigger::text)::int bytes,next_retry_at due
        ${OPEN_WEBHOOK_WINDOW} FOR UPDATE`, [row.id, row.version])).rows[0]
      if (open && open.n < WEBHOOK_BATCH_REQUESTS && open.bytes + Buffer.byteLength(body) <= WEBHOOK_BATCH_BYTES) {
        await tx.query(`UPDATE schedule_occurrences SET trigger=jsonb_set(trigger,'{webhook,requests}',(trigger->'webhook'->'requests')||$2::jsonb) WHERE id=$1`, [open.id, JSON.stringify([request])])
        await host.listChanged(tx, row.workspace_id)
        return { status: 'batched' as const, dueAt: open.due.toISOString() }
      }
    }
    const { rows: [busy] } = await tx.query<{ n: number }>(`SELECT count(*)::int n FROM schedule_occurrences WHERE schedule_id=$1 AND status IN ('pending','running')`, [row.id])
    const reason = busy.n >= (row.definition.maxConcurrent ?? 1) ? 'concurrencyLimit' : await host.dailyFull(tx, row) ? 'dailyRunLimit' : null
    const due = new Date(now.getTime() + batch * 60_000)
    const operation = requestKey ? scheduleOperationId(row.id, `webhook:${requestKey}`) : randomUUID()
    await tx.query(`INSERT INTO schedule_occurrences(id,schedule_id,version,due_at,definition,status,operation_id,next_retry_at,execution_decision,trigger,error,finished_at,reported_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$4,'execute',$8,$9,CASE WHEN $6='skipped' THEN $10::timestamptz END,CASE WHEN $6='skipped' THEN $10::timestamptz END)`,
      [randomUUID(), row.id, row.version, due, row.definition, reason ? 'skipped' : 'pending', operation, { webhook: { requests: [request] } }, reason, now])
    await host.listChanged(tx, row.workspace_id)
    return reason ? { status: 'skipped' as const, reason } : { status: 'queued' as const, dueAt: due.toISOString() }
  })
}
