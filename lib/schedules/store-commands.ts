import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { CancelledAutomationRun } from './automation-view'
import { definitionSchema, ScheduleError, type Actor, type Command, type Definition, type DispatchTask, type EventTrigger } from './contract'
import { newWebhookKey, webhookKeyHash } from './webhook'
import { nextTime, runsOnSchedule, timezone } from './time'
import {
  AUTHORITY_LOST, cancellableRun, SCHEDULE_COLUMNS, scheduleOperationId, scheduleView,
  type Occurrence, type Schedule, type StoreHost, type WorkspaceAccess,
} from './store-types'
import { provisionComposioForDefinition } from './trigger-eval'

// Page dispatches report to the same Bot checked by permission(). Chat
// commands keep their source conversation. Unassigned schedules retain
// their workspace default without acquiring a Factory assignment.
function pageBot(def: Definition, fallback: string | null) {
  return def.task.kind === 'dispatch_task' ? def.task.botId ?? fallback : fallback
}

export async function createSchedule(
  host: StoreHost,
  tx: PoolClient,
  actor: Actor,
  cmd: Extract<Command, { action: 'create' }>,
) {
  if (!actor.workspaceId) throw new ScheduleError('scheduleWorkspaceRequired', 400)
  await host.source(tx, actor, actor.workspaceId)
  const def = definitionSchema.parse(cmd.definition)
  def.timezone = timezone(def.timezone)
  // A page request has its own identity space: a chat's tool call IDs never collide with it.
  const origin = actor.direct ? 'page' : actor.botId ? `bot:${actor.botId}` : 'coordinator'
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(['schedule', actor.ownerId, origin, cmd.requestId])])
  const old = (await tx.query<Schedule>(`SELECT ${SCHEDULE_COLUMNS} FROM user_schedules WHERE owner_id=$1 AND request_origin=$2 AND request_id=$3`, [actor.ownerId, origin, cmd.requestId])).rows[0]
  if (old) {
    if (!isDeepStrictEqual(old.request_definition, def) || old.workspace_id !== actor.workspaceId) throw new ScheduleError('scheduleRequestConflict')
    return { schedule: old, replayed: true }
  }
  await host.permission(tx, actor.ownerId, actor.botId, actor.workspaceId, def, { provision: true })
  const next = nextTime(def, host.clock(), true)
  const botId = actor.direct ? pageBot(def, actor.botId) : actor.botId
  const { rows } = await tx.query<Schedule>(`INSERT INTO user_schedules(id,owner_id,workspace_id,bot_id,visibility,source_event_id,request_id,definition,request_definition,status,next_at,request_origin) VALUES($1,$2,$3,$4,'workspace',$5,$6,$7,$7,'active',$8,$9) RETURNING ${SCHEDULE_COLUMNS}`, [randomUUID(), actor.ownerId, actor.workspaceId, botId, actor.direct ? null : actor.sourceEventId, cmd.requestId, def, next, origin])
  await host.listChanged(tx, actor.workspaceId)
  return { schedule: rows[0], replayed: false }
}

export async function cancelQueuedRun(
  host: StoreHost,
  tx: PoolClient,
  actor: Actor,
  access: WorkspaceAccess,
  row: Schedule,
  cmd: Extract<Command, { action: 'cancel_run' }>,
) {
  if (row.owner_id !== actor.ownerId && access.role === 'member') throw new ScheduleError('scheduleAdminRequired', 403)
  await host.source(tx, actor, row.workspace_id)
  if (row.version !== cmd.version) throw new ScheduleError('scheduleVersionConflict')
  const run = (await tx.query<Occurrence & { can_cancel: boolean; finished_at: Date | null }>(`SELECT *,${cancellableRun} AS can_cancel
    FROM schedule_occurrences WHERE id=$1 AND schedule_id=$2 FOR UPDATE`, [cmd.runId, row.id])).rows[0]
  if (!run) throw new ScheduleError('scheduleRunNotFound', 404)
  if (run.version !== row.version) throw new ScheduleError('scheduleVersionConflict')
  let completedAt = run.finished_at
  if (run.status !== 'cancelled' || run.error !== 'scheduleRunCancelled') {
    if (!run.can_cancel) throw new ScheduleError('scheduleRunNotQueued')
    const { rows: [updated] } = await tx.query<{ finished_at: Date }>(`UPDATE schedule_occurrences
      SET status='cancelled',error='scheduleRunCancelled',finished_at=$2 WHERE id=$1 RETURNING finished_at`, [run.id, host.clock()])
    completedAt = updated!.finished_at
    await host.lockChat(tx, row)
    await host.report(tx, row, run, 'cancelled', null, 'scheduleRunCancelled')
  }
  return {
    runId: run.id, id: run.id, automationId: run.schedule_id, status: 'cancelled',
    jamId: null, failure: null, createdAt: run.created_at, startedAt: run.started_at, completedAt,
  } satisfies CancelledAutomationRun
}

export async function pinSchedule(
  host: StoreHost,
  tx: PoolClient,
  actor: Actor,
  row: Schedule,
  cmd: Extract<Command, { action: 'pin' }>,
) {
  const result = cmd.pinned
    ? await tx.query('INSERT INTO schedule_pins(user_id,schedule_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [actor.ownerId, row.id])
    : await tx.query('DELETE FROM schedule_pins WHERE user_id=$1 AND schedule_id=$2', [actor.ownerId, row.id])
  if (result.rowCount) await host.listChanged(tx, row.workspace_id)
  return { pinned: cmd.pinned }
}

export async function organizeSchedule(
  host: StoreHost,
  tx: PoolClient,
  actor: Actor,
  access: WorkspaceAccess,
  row: Schedule,
  cmd: Extract<Command, { action: 'organize' }>,
) {
  if (row.visibility === 'workspace' && row.owner_id !== actor.ownerId && access.role === 'member') throw new ScheduleError('scheduleAdminRequired', 403)
  const tags = [...new Set(cmd.tags.map(tag => tag.normalize('NFC')))]
  const folder = cmd.folder?.normalize('NFC') ?? null
  const updated = (await tx.query<Schedule>(`UPDATE user_schedules SET folder=$2,tags=$3,updated_at=$4
    WHERE id=$1 AND (folder IS DISTINCT FROM $2 OR tags IS DISTINCT FROM $3) RETURNING ${SCHEDULE_COLUMNS}`,
    [row.id, folder, tags, host.clock()])).rows[0]
  if (updated) {
    await host.listChanged(tx, row.workspace_id)
    return { schedule: updated }
  }
  return { schedule: (await tx.query<Schedule>(`SELECT ${SCHEDULE_COLUMNS} FROM user_schedules WHERE id=$1`, [row.id])).rows[0] }
}

export async function restoreSchedule(host: StoreHost, tx: PoolClient, actor: Actor, access: WorkspaceAccess, row: Schedule) {
  if (!row.status_before_delete) throw new ScheduleError('scheduleNotDeleted')
  host.consented(actor, access, row)
  let status = row.status_before_delete
  let next: Date | null = null
  if (status === 'active') {
    if (row.owner_id !== actor.ownerId) {
      if (!access.requireActiveMember) throw new ScheduleError('scheduleWorkspaceAccessDenied', 403)
      await access.requireActiveMember(row.owner_id)
    }
    await host.conversation(tx, { ownerId: row.owner_id, workspaceId: row.workspace_id, botId: row.bot_id })
    await host.permission(tx, await host.runner(access, row, row.definition), row.bot_id, row.workspace_id, row.definition, { provision: true })
    next = nextTime(row.definition, host.clock())
    if (!next && runsOnSchedule(row.definition)) status = 'completed'
  }
  const updated = await tx.query<Schedule>(`UPDATE user_schedules SET status=$2,status_before_delete=NULL,next_at=$3,
    version=version+1,updated_at=$4 WHERE id=$1 RETURNING ${SCHEDULE_COLUMNS}`, [row.id, status, next, host.clock()])
  await host.listChanged(tx, row.workspace_id)
  return { schedule: updated.rows[0] }
}

export async function rotateWebhookKey(host: StoreHost, tx: PoolClient, actor: Actor, access: WorkspaceAccess, row: Schedule) {
  // The URL is a secret: it is made on the page and shown to the person, never handed to a chat model.
  if (!actor.direct) throw new ScheduleError('scheduleWebhookPageOnly', 403)
  if (row.visibility === 'workspace' && row.owner_id !== actor.ownerId && access.role === 'member') throw new ScheduleError('scheduleAdminRequired', 403)
  // The URL starts runs as the run-as person: making one is theirs (or an owner/admin's) to do.
  host.consented(actor, access, row)
  if (!row.definition.webhook || row.status === 'completed') throw new ScheduleError('scheduleWebhookOff', 409)
  const key = newWebhookKey()
  const updated = (await tx.query<Schedule>(`UPDATE user_schedules SET webhook_key_hash=$2,updated_at=$3 WHERE id=$1 RETURNING ${SCHEDULE_COLUMNS}`, [row.id, webhookKeyHash(key), host.clock()])).rows[0]
  await host.listChanged(tx, row.workspace_id)
  return { schedule: updated, key }
}

type StateMutationCommand =
  | Extract<Command, { action: 'update' }>
  | { action: 'pause' | 'cancel' | 'delete' | 'resume'; scheduleId: string; version: number }

export async function mutateScheduleState(
  host: StoreHost,
  tx: PoolClient,
  actor: Actor,
  access: WorkspaceAccess,
  row: Schedule,
  cmd: StateMutationCommand,
) {
  let def = row.definition
  let status = row.status
  let next = row.next_at
  let reportBot = row.bot_id
  let metadataOnly = false
  if (cmd.action === 'update') {
    def = cmd.definition
    def.timezone = timezone(def.timezone)
    const { title: _title, description: _description, ...before } = row.definition
    const { title: _nextTitle, description: _nextDescription, ...after } = def
    metadataOnly = isDeepStrictEqual(before, after)
    // Only the explicit Run as command may change who executes and pays.
    // The runner consented to these instructions, timing and destinations.
    if (row.run_as_user_id && row.run_as_user_id !== actor.ownerId &&
        (!metadataOnly || def.notify?.slack.postAsRunner && def.title !== row.definition.title))
      throw new ScheduleError('scheduleRunAsConsentRequired', 403)
    const runner = await host.runner(access, row, def)
    host.postAsConsented(actor, row, def, runner)
    await host.permission(tx, runner, row.bot_id, row.workspace_id, def, { provision: !metadataOnly })
    if (def.task.kind === 'dispatch_task' && actor.direct && !row.source_event_id && row.visibility === 'workspace' && runner === row.owner_id) {
      reportBot = pageBot(def, actor.ownerId === runner ? actor.botId : row.bot_id)
    }
    if (!isDeepStrictEqual(def.timing, row.definition.timing) || def.timezone !== row.definition.timezone) {
      const current = row.definition.timing
      const sameStart = current.kind === 'interval' && def.timing.kind === 'interval' && Date.parse(current.start) === Date.parse(def.timing.start)
      const due = nextTime(def, host.clock(), !sameStart)
      next = status === 'paused' ? null : due
      if (status === 'completed') status = 'active'
    }
  } else if (cmd.action === 'pause') {
    status = 'paused'; next = null
  } else if (cmd.action === 'cancel' || cmd.action === 'delete') {
    status = 'cancelled'; next = null
  } else {
    if (status !== 'paused') throw new ScheduleError('scheduleNotPaused')
    host.consented(actor, access, row)
    await host.permission(tx, await host.runner(access, row, def), row.bot_id, row.workspace_id, def, { provision: true })
    next = nextTime(def, host.clock())
    status = next || !runsOnSchedule(def) ? 'active' : 'completed'
  }
  if (metadataOnly) {
    // Renaming a schedule must not cancel a claimed or pending occurrence.
    await tx.query(`UPDATE schedule_occurrences SET version=$2 WHERE schedule_id=$1 AND version=$3 AND status IN ('pending','running')`,
      [row.id, row.version + 1, row.version])
  } else await host.cancelPendingOccurrences(tx, row)
  const updated = (await tx.query<Schedule>(`UPDATE user_schedules SET definition=$2,status=$3,next_at=$4,version=version+1,updated_at=$5,bot_id=$7,status_before_delete=CASE WHEN $6 THEN status END,disabled_reason=CASE WHEN $3='paused' OR $6 THEN disabled_reason END WHERE id=$1 RETURNING ${SCHEDULE_COLUMNS}`, [row.id, def, status, next, host.clock(), cmd.action === 'delete', reportBot])).rows[0]
  await host.listChanged(tx, row.workspace_id)
  return { schedule: updated }
}

/**
 * Duplicate to: a copy of an automation the person can see, created as theirs in a workspace they are an active
 * member of (this one or another). Everything it uses is checked again there; what the target cannot use is cleared
 * (the Bot falls back to the Coordinator, triggers and channels are dropped) and named in `cleared`, and such a copy
 * starts paused. The webhook key, pins and run history stay with the original. The request ID makes a retry return
 * the first copy.
 */
export async function duplicateSchedule(host: StoreHost, actor: Actor, cmd: Extract<Command, { action: 'duplicate' }>) {
  if (!actor.direct) throw new ScheduleError('scheduleUserSourceRequired', 403)
  const source = await host.workspace(actor.ownerId, actor.workspaceId, () => host.transaction(async tx => {
    await host.conversation(tx, actor)
    const row = (await tx.query<Schedule & { folder: string | null; tags: string[] }>('SELECT * FROM user_schedules WHERE id=$1 AND workspace_id IS NOT DISTINCT FROM $2::uuid AND status_before_delete IS NULL', [cmd.scheduleId, actor.workspaceId])).rows[0]
    if (!row || (row.visibility === 'owner' && (row.owner_id !== actor.ownerId || row.bot_id !== actor.botId)) || (row.visibility === 'workspace' && !actor.workspaceId)) throw new ScheduleError('scheduleNotFound', 404)
    return row
  }))
  return host.workspace(actor.ownerId, cmd.targetWorkspaceId, () => host.transaction(async tx => {
    // Check the destination workspace before fitting the copy to its available Bots.
    const target: Actor = { ownerId: actor.ownerId, workspaceId: cmd.targetWorkspaceId, botId: await host.automation.chat?.(actor.ownerId, cmd.targetWorkspaceId) ?? null, direct: true }
    await host.conversation(tx, target)
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(['schedule', actor.ownerId, 'page', cmd.requestId])])
    const old = (await tx.query<Schedule>(`SELECT ${SCHEDULE_COLUMNS} FROM user_schedules WHERE owner_id=$1 AND request_origin='page' AND request_id=$2`, [actor.ownerId, cmd.requestId])).rows[0]
    if (old) {
      if (old.workspace_id !== target.workspaceId) throw new ScheduleError('scheduleRequestConflict')
      return { schedule: old, cleared: [] as string[], replayed: true }
    }
    let { definition, cleared } = await fitDefinition(host, tx, target, source.definition)
    let paused = cleared.length > 0
    let next = paused ? null : nextTime(definition, host.clock(), true)
    let startsPaused = paused || (!next && runsOnSchedule(definition))
    if (!startsPaused && definition.events?.some(trigger => trigger.source === 'composio')) {
      try {
        await provisionComposioForDefinition(host.automation, target.ownerId, definition)
      } catch (error) {
        if (!(error instanceof ScheduleError) || error.code !== 'scheduleComposioUnavailable') throw error
        const events = (definition.events ?? []).filter(trigger => trigger.source !== 'composio')
        const { events: _events, ...rest } = definition
        definition = definitionSchema.parse(JSON.parse(JSON.stringify(events.length ? { ...rest, events } : rest)))
        if (!cleared.includes('composio')) cleared.push('composio')
        paused = true
        next = null
        startsPaused = true
      }
    }
    const { rows } = await tx.query<Schedule>(`INSERT INTO user_schedules(id,owner_id,workspace_id,bot_id,visibility,source_event_id,request_id,definition,request_definition,status,next_at,request_origin,folder,tags)
      VALUES($1,$2,$3,$10,'workspace',NULL,$4,$5,$5,$6,$7,'page',$8,$9) RETURNING ${SCHEDULE_COLUMNS}`,
      [randomUUID(), actor.ownerId, target.workspaceId, cmd.requestId, definition, startsPaused ? 'paused' : 'active', next, source.folder, source.tags, pageBot(definition, target.botId)])
    await host.listChanged(tx, target.workspaceId)
    return { schedule: rows[0], cleared, replayed: false }
  }))
}

/** The definition with what `actor` cannot use in its workspace cleared, and the names of the cleared fields. */
async function fitDefinition(host: StoreHost, tx: PoolClient, actor: Actor, original: Definition): Promise<{ definition: Definition; cleared: string[] }> {
  let definition: Definition = structuredClone(original)
  const cleared: string[] = []
  const drop = (source: EventTrigger['source']) => {
    const events = (definition.events ?? []).filter(trigger => trigger.source !== source)
    const { events: _events, ...rest } = definition
    definition = events.length ? { ...rest, events } : rest
  }
  for (let attempt = 0; attempt < 12; attempt++) {
    try { await host.permission(tx, actor.ownerId, actor.botId, actor.workspaceId, definition); return { definition, cleared } }
    catch (error) {
      if (!(error instanceof ScheduleError) || definition.task.kind !== 'dispatch_task') throw error
      const task: DispatchTask = definition.task
      const field = ({
        scheduleBotUnavailable: () => task.botId ? (definition = { ...definition, task: { ...task, botId: null } }, 'bot') : null,
        scheduleEnvironmentUnavailable: () => { const { environmentId: _id, ...rest } = definition; definition = rest; return 'environment' },
        scheduleThreadUnavailable: () => { const { singleThreadId: _id, ...rest } = definition; definition = { ...rest, eachRun: 'new_task' }; return 'thread' },
        scheduleLinearUnavailable: () => (drop('linear'), 'linear'),
        scheduleSlackUnavailable: () => { drop('slack'); const { notify: _notify, ...rest } = definition; definition = rest; return 'slack' },
        scheduleComposioUnavailable: () => (drop('composio'), 'composio'),
        // A Bot's repository, or a repository a GitHub trigger names.
        scheduleRepositoryUnavailable: () => definition.events?.some(trigger => trigger.source === 'github') ? (drop('github'), 'github') : task.botId ? (definition = { ...definition, task: { ...task, botId: null } }, 'bot') : null,
      } as Record<string, () => string | null>)[error.code]?.()
      if (!field) throw error
      // Undefined keys are not part of a stored definition.
      definition = definitionSchema.parse(JSON.parse(JSON.stringify(definition)))
      if (!cleared.includes(field)) cleared.push(field)
    }
  }
  throw new ScheduleError('scheduleDispatchUnavailable', 503)
}

/**
 * Runs as, by consent: a person can make an automation run as themselves, and only themselves; it then acts, is
 * billed and posts as them. The creator, an owner/admin or that person can return it to the creator. Only a
 * dispatched task runs as someone, with that person's authority, checked now and at every run. Posting under a
 * person's name stays on only when the person it now runs as turned it on. Runs that had not started are cancelled.
 */
export async function runAsSchedule(host: StoreHost, tx: PoolClient, actor: Actor, access: WorkspaceAccess, row: Schedule, userId: string | null) {
  if (row.visibility !== 'workspace' || !row.workspace_id) throw new ScheduleError('scheduleNotFound', 404)
  const target = userId === row.owner_id ? null : userId
  if (target && target !== actor.ownerId) throw new ScheduleError('scheduleRunAsConsentRequired', 403)
  if (!target && row.owner_id !== actor.ownerId && row.run_as_user_id !== actor.ownerId && access.role === 'member') throw new ScheduleError('scheduleAdminRequired', 403)
  if (target && row.definition.task.kind !== 'dispatch_task') throw new ScheduleError('invalidScheduleCommand', 400)
  if ((row.run_as_user_id ?? null) === target) return { schedule: (await tx.query<Schedule>(`SELECT ${SCHEDULE_COLUMNS} FROM user_schedules WHERE id=$1`, [row.id])).rows[0] }
  // The person it now runs as did not turn on posting under their name unless they are the one changing it.
  const slack = row.definition.notify?.slack
  const def: Definition = slack?.postAsRunner && actor.ownerId !== (target ?? row.owner_id)
    ? { ...row.definition, notify: { slack: (({ postAsRunner: _off, ...rest }) => rest)(slack) } } : row.definition
  const next = { ...row, run_as_user_id: target }
  if (row.status === 'active') await host.permission(tx, await host.runner(access, next, def), row.bot_id, row.workspace_id, def, { provision: true })
  else if (target) await host.runner(access, next, def)
  await host.cancelPendingOccurrences(tx, row)
  const updated = (await tx.query<Schedule>(`UPDATE user_schedules SET run_as_user_id=$2,definition=$4,webhook_key_hash=NULL,version=version+1,updated_at=$3 WHERE id=$1 RETURNING ${SCHEDULE_COLUMNS}`, [row.id, target, host.clock(), def])).rows[0]
  await host.listChanged(tx, row.workspace_id)
  return { schedule: updated }
}

/**
 * 接手: the automation becomes the actor's. It runs as them from now on, reports to their chat, and its authority is
 * theirs, checked now. When something it uses is not theirs to use (another person's Bot, a repository outside the
 * workspace), it is taken over paused with that reason, so they can change it and turn it back on. Runs that had not
 * started are cancelled; a 追加到同一个任务 automation starts a new task of theirs on its next run.
 */
export async function takeOverSchedule(host: StoreHost, tx: PoolClient, actor: Actor, access: WorkspaceAccess, row: Schedule) {
  if (row.visibility !== 'workspace' || !row.workspace_id) throw new ScheduleError('scheduleNotFound', 404)
  if (row.owner_id === actor.ownerId) return { schedule: row }
  if (access.role === 'member') throw new ScheduleError('scheduleAdminRequired', 403)
  let status = row.status
  let next = row.next_at
  let reason: string | null = null
  if (status === 'active' || (status === 'paused' && row.disabled_reason)) {
    try {
      await host.permission(tx, actor.ownerId, actor.botId, row.workspace_id, row.definition, { provision: true })
      if (status === 'paused') { next = nextTime(row.definition, host.clock()); status = next || !runsOnSchedule(row.definition) ? 'active' : 'completed' }
    } catch (error) {
      if (!(error instanceof ScheduleError) || !AUTHORITY_LOST.has(error.code)) throw error
      status = 'paused'; next = null; reason = error.code
    }
  }
  await host.cancelPendingOccurrences(tx, row)
  const updated = (await tx.query<Schedule>(`UPDATE user_schedules SET owner_id=$2,webhook_key_hash=CASE WHEN run_as_user_id IS NULL THEN webhook_key_hash END,run_as_user_id=NULL,bot_id=$3,source_event_id=NULL,status=$4,next_at=$5,disabled_reason=$6,version=version+1,updated_at=$7 WHERE id=$1 RETURNING ${SCHEDULE_COLUMNS}`, [row.id, actor.ownerId, actor.botId, status, next, reason, host.clock()])).rows[0]
  await host.listChanged(tx, row.workspace_id)
  return { schedule: updated }
}

/**
 * 立即运行: one occurrence due now, run by the same claim and execute path as a timed one (so maxConcurrent, the
 * creator's authority and the report apply unchanged). Its operation ID derives from the request, so a repeated
 * request returns the first occurrence instead of adding another.
 */
export async function runNowSchedule(host: StoreHost, tx: PoolClient, row: Schedule & { request_id: string }, requestId: string, access: WorkspaceAccess) {
  const operation = scheduleOperationId(row.id, requestId)
  const prior = (await tx.query<Pick<Occurrence,'id'|'status'>>('SELECT id,status FROM schedule_occurrences WHERE operation_id=$1 AND schedule_id=$2', [operation, row.id])).rows[0]
  if (prior) return { schedule: scheduleView(row), occurrence: prior, replayed: true }
  // Managed reviews require a GitHub event, even after the repository setting is removed.
  if (row.request_id.startsWith('code-review:')) throw new ScheduleError('scheduleDispatchUnavailable', 403)
  if (row.status !== 'active') throw new ScheduleError('scheduleNotActive')
  await host.permission(tx, await host.runner(access, row, row.definition), row.bot_id, row.workspace_id, row.definition)
  const { rows: [busy] } = await tx.query<{ n: number }>(`SELECT count(*)::int n FROM schedule_occurrences WHERE schedule_id=$1 AND status IN ('pending','running')`, [row.id])
  if (busy.n >= (row.definition.maxConcurrent ?? 1)) throw new ScheduleError('scheduleConcurrencyLimit')
  if (await host.dailyFull(tx, row)) throw new ScheduleError('scheduleDailyRunLimit')
  const now = host.clock()
  const { rows: [occurrence] } = await tx.query<Pick<Occurrence,'id'|'status'>>(`INSERT INTO schedule_occurrences(id,schedule_id,version,due_at,definition,status,operation_id,next_retry_at,execution_decision)
    VALUES($1,$2,$3,$4,$5,'pending',$6,$4,'execute') ON CONFLICT DO NOTHING RETURNING id,status`, [randomUUID(), row.id, row.version, now, row.definition, operation])
  if (!occurrence) throw new ScheduleError('scheduleRunConflict')
  await host.listChanged(tx, row.workspace_id)
  return { schedule: scheduleView(row), occurrence, replayed: false }
}
