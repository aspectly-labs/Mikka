import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { commandSchema, ScheduleError, type Actor, type Command, type Definition, type EventTrigger, type ScheduledRead } from './contract'
import { describeGitHubEvent, type GitHubAutomationEvent } from './github-events'
import { describeLinearEvent, type LinearAutomationEvent } from './linear-events'
import { describeSlackEvent, type SlackAutomationEvent } from './slack-events'
import { describeWebhook } from './webhook'
import { nextTime } from './time'
import { botChatChanged } from '../live/chats'
import { observePoolCommits } from '../db/commit-effects'
import { coordinatorSessionChanged } from '../live/coordinator-session'
import { wakeCoordinatorAfterCommit } from '../coordinator/wake-after-commit'
import { scheduleChatMessage } from './chat-result'
import {
  AUTHORITY_LOST, COUNTED, MAX_ATTEMPTS, nextScheduleDue, SCHEDULE_DUE_SQL, SCHEDULE_LEASE_MS,
  scheduledInbox, scheduleOperationId, UUID,
  type AutomationSeams, type DispatchInput, type DispatchResult, type DispatchRun, type IssueReader,
  type MessageGuard, type Occurrence, type RunNotice, type RunWhenInput,
  type Schedule, type StoreHost, type WorkspaceAccess, type WorkspaceGuard,
} from './store-types'
import { listSchedules, scheduleHistory, scheduleUsage } from './store-queries'
import { closeWebhookBatch, fireGitHubEvents, fireLinearEvents, fireSlackEvents, receiveWebhook } from './store-ingress'
import {
  cancelQueuedRun, createSchedule, duplicateSchedule, mutateScheduleState,
  organizeSchedule, pinSchedule, restoreSchedule, rotateWebhookKey,
  runAsSchedule, runNowSchedule, takeOverSchedule,
} from './store-commands'

export {
  nextScheduleDue, SCHEDULE_DUE_SQL, SCHEDULE_LEASE_MS, scheduledInbox, scheduleOperationId,
  type AutomationSeams, type DispatchInput, type DispatchResult, type DispatchRun, type IssueReader,
  type MessageGuard, type Occurrence, type RunNotice, type RunWhenInput,
  type Schedule, type WorkspaceAccess, type WorkspaceGuard,
}

const ADMIN_OR_RUNNER_ACTIONS = new Set(['update', 'restore', 'resume', 'run_now', 'flush_batch', 'cancel_batch'])

/** Definitions, due slots and original-chat publication share PostgreSQL commits.
 * Model reads use the existing inbox; no external write permission is created. */
export class ScheduleStore {
  constructor(
    private pool: Pool,
    private workspace: WorkspaceGuard,
    private issue: IssueReader,
    private safeMessage: MessageGuard,
    private agentAvailable: (ownerId: string, botId: string | null) => boolean | Promise<boolean>,
    private clock: () => Date = () => new Date(),
    private automation: AutomationSeams = {},
  ) {}

  private getHost(): StoreHost {
    return {
      pool: this.pool,
      workspace: this.workspace,
      clock: this.clock,
      automation: this.automation,
      transaction: (work, existing) => this.transaction(work, existing),
      listChanged: (tx, workspaceId) => this.listChanged(tx, workspaceId),
      conversation: (tx, actor) => this.conversation(tx, actor),
      runner: (access, row, def) => this.runner(access, row, def),
      consented: (actor, access, row) => this.consented(actor, access, row),
      postAsConsented: (actor, before, def, runner) => this.postAsConsented(actor, before, def, runner),
      source: (tx, actor, workspaceId) => this.source(tx, actor, workspaceId),
      permission: (tx, owner, botId, workspaceId, def) => this.permission(tx, owner, botId, workspaceId, def),
      lockChat: (tx, row) => this.lockChat(tx, row),
      report: (tx, row, o, status, result, error, streamId) => this.report(tx, row, o, status, result, error, streamId),
      cancelPendingOccurrences: (tx, row) => this.cancelPendingOccurrences(tx, row),
      dailyFull: (tx, row, except) => this.dailyFull(tx, row, except),
    }
  }

  private async listChanged(tx: PoolClient, workspaceId: string | null) { if (workspaceId) await this.automation.changed?.(tx, workspaceId) }
  private async transaction<T>(work: (tx: PoolClient) => Promise<T>, existing?: PoolClient): Promise<T> {
    if (existing) return work(existing)
    observePoolCommits(this.pool)
    const tx = await this.pool.connect()
    try { await tx.query('BEGIN'); await tx.query("SET LOCAL lock_timeout='5s'"); const value = await work(tx); await tx.query('COMMIT'); return value }
    catch (error) { await tx.query('ROLLBACK'); throw error }
    finally { tx.release() }
  }
  private async conversation(tx: PoolClient, actor: Pick<Actor, 'ownerId' | 'workspaceId' | 'botId'>) {
    if (!(await tx.query('SELECT id FROM "user" WHERE id=$1 FOR SHARE', [actor.ownerId])).rowCount) throw new ScheduleError('scheduleOwnerUnavailable', 403)
    if (actor.botId && !(await tx.query('SELECT id FROM bots WHERE id=$1 AND "ownerId"=$2 AND "workspaceId"=$3 FOR SHARE', [actor.botId, actor.ownerId, actor.workspaceId])).rowCount) throw new ScheduleError('scheduleConversationUnavailable', 403)
  }
  /**
   * Runs as: who a dispatched task runs, is billed and posts as — the named member, else the creator. The named person
   * must still be an active member of the workspace; a person who is not stops the automation with that reason.
   */
  private async runner(access: WorkspaceAccess, row: Pick<Schedule, 'owner_id' | 'run_as_user_id'>, def: Definition) {
    const runAs = def.task.kind === 'dispatch_task' ? row.run_as_user_id ?? null : null
    if (!runAs || runAs === row.owner_id) return row.owner_id
    if (!access.requireActiveMember) throw new ScheduleError('scheduleRunAsUnavailable', 403)
    try { await access.requireActiveMember(runAs) } catch (error) { throw new ScheduleError('scheduleRunAsUnavailable', 403, { cause: error }) }
    return runAs
  }
  /**
   * While an automation runs as someone else, only that person or an owner/admin may start or resume its runs: what it
   * spends and acts with is theirs.
   */
  private consented(actor: Actor, access: WorkspaceAccess, row: Pick<Schedule, 'run_as_user_id'>) {
    if (row.run_as_user_id && row.run_as_user_id !== actor.ownerId && access.role === 'member') throw new ScheduleError('scheduleRunAsConsentRequired', 403)
  }
  /** Posting under a person's name and picture is turned on only by that person (the run-as person, else the creator). */
  private postAsConsented(actor: Actor, before: Pick<Schedule, 'owner_id' | 'run_as_user_id' | 'definition'>, def: Definition, runner: string) {
    if (!def.notify?.slack?.postAsRunner || actor.ownerId === runner) return
    const kept = before.definition.notify?.slack?.postAsRunner === true && (before.run_as_user_id ?? before.owner_id) === runner
    if (!kept) throw new ScheduleError('scheduleRunAsConsentRequired', 403)
  }
  private async source(tx: PoolClient, actor: Actor, workspaceId: string | null) {
    // The 自动化 page's server action authenticated the person; a chat command names their message instead.
    if (actor.direct) return
    if (!actor.sourceEventId || !(await tx.query(`SELECT 1 FROM coordinator_events e LEFT JOIN bots b ON b.id=e."botId" WHERE e.id=$1 AND e."userId"=$2 AND e.kind='user_message' AND (e."botId" IS NULL OR b."workspaceId" IS NOT DISTINCT FROM $3::uuid)`, [actor.sourceEventId, actor.ownerId, workspaceId])).rowCount) throw new ScheduleError('scheduleUserSourceRequired', 403)
  }
  private async permission(tx: PoolClient, owner: string, botId: string | null, workspaceId: string | null, def: Definition) {
    if (def.task.kind === 'agent_read' && !await this.agentAvailable(owner, botId)) throw new ScheduleError('scheduleAgentReadUnavailable', 503)
    if (def.task.kind === 'dispatch_task') {
      if (!workspaceId || !this.automation.check) throw new ScheduleError('scheduleDispatchUnavailable', 503)
      await this.automation.check(tx, owner, workspaceId, def.task)
      if (def.environmentId && (!this.automation.environment || !await this.automation.environment(workspaceId, def.environmentId, owner))) throw new ScheduleError('scheduleEnvironmentUnavailable', 403)
      if (def.singleThreadId && (!this.automation.thread || !await this.automation.thread(owner, workspaceId, def.singleThreadId))) throw new ScheduleError('scheduleThreadUnavailable', 403)
      for (const repository of new Set((def.events ?? []).flatMap(trigger => trigger.source === 'github' ? trigger.repositories : []))) {
        if (!this.automation.repository || !await this.automation.repository(workspaceId, repository)) throw new ScheduleError('scheduleRepositoryUnavailable', 403)
      }
      const teams = new Set((def.events ?? []).flatMap(trigger => trigger.source === 'linear' ? trigger.teams : []))
      if (teams.size) {
        // A Linear trigger names teams the creator's own Linear connection can see.
        const visible = this.automation.linearTeams ? await this.automation.linearTeams(owner) : null
        if (!visible || [...teams].some(team => !visible.has(team))) throw new ScheduleError('scheduleLinearUnavailable', 403)
      }
      const channels = new Set([...(def.events ?? []).flatMap(trigger => trigger.source === 'slack' ? trigger.channels : []), ...(def.notify?.slack ? [def.notify.slack.channel] : [])])
      if (channels.size) {
        // A Slack trigger names channels of the workspace's Slack installation, which the creator is a member of.
        const visible = this.automation.slackChannels ? await this.automation.slackChannels(owner, workspaceId) : null
        if (!visible || [...channels].some(channel => !visible.has(channel))) throw new ScheduleError('scheduleSlackUnavailable', 403)
      }
      return null
    }
    if (def.task.kind !== 'issue_snapshot') return null
    const issue = await this.issue(tx, owner, def.task.issueId)
    if (!issue) throw new ScheduleError('scheduleTaskAccessDenied', 403)
    return issue
  }

  async command(actor: Actor, raw: unknown, existing?: PoolClient) {
    const parsed = commandSchema.safeParse(raw)
    if (!parsed.success) throw new ScheduleError('invalidScheduleCommand', 400)
    const cmd = parsed.data
    const host = this.getHost()
    if (cmd.action === 'duplicate') return duplicateSchedule(host, actor, cmd)
    return this.workspace(actor.ownerId, actor.workspaceId, access => this.transaction(tx => this.runCommandInTx(host, tx, actor, access, cmd), existing))
  }

  private async runCommandInTx(host: StoreHost, tx: PoolClient, actor: Actor, access: WorkspaceAccess, cmd: Exclude<Command, { action: 'duplicate' }>) {
    await this.conversation(tx, actor)
    await this.safeMessage(tx, actor.ownerId, cmd)
    if (cmd.action === 'list') return listSchedules(tx, actor, access, cmd)
    if (cmd.action === 'create') return createSchedule(host, tx, actor, cmd)
    const row = (await tx.query<Schedule>('SELECT * FROM user_schedules WHERE id=$1 AND workspace_id IS NOT DISTINCT FROM $2::uuid FOR UPDATE', [cmd.scheduleId, actor.workspaceId])).rows[0]
    if (!row) throw new ScheduleError('scheduleNotFound', 404)
    if (row.visibility === 'owner' && (row.owner_id !== actor.ownerId || row.bot_id !== actor.botId)) throw new ScheduleError('scheduleNotFound', 404)
    if (row.visibility === 'workspace' && !actor.workspaceId) throw new ScheduleError('scheduleNotFound', 404)
    // The run-as person may start and resume what they agreed to run, not change it.
    const runsAsActor = Boolean(row.run_as_user_id) && row.run_as_user_id === actor.ownerId && cmd.action !== 'update'
    if (ADMIN_OR_RUNNER_ACTIONS.has(cmd.action) && row.visibility === 'workspace' && row.owner_id !== actor.ownerId && !runsAsActor && access.role === 'member') {
      throw new ScheduleError('scheduleAdminRequired', 403)
    }
    if (cmd.action === 'history') return scheduleHistory(tx, actor, access, row, cmd)
    if (cmd.action === 'cancel_run') return cancelQueuedRun(host, tx, actor, access, row, cmd)
    if (row.status_before_delete && (cmd.action === 'pin' || cmd.action === 'organize')) throw new ScheduleError('scheduleCancelled')
    if (cmd.action === 'pin') return pinSchedule(host, tx, actor, row, cmd)
    if (cmd.action === 'organize') return organizeSchedule(host, tx, actor, access, row, cmd)
    if (cmd.action === 'usage') return scheduleUsage(tx, actor, access, row, cmd)
    await this.source(tx, actor, row.workspace_id)
    // A schedule a workspace setting owns is that setting's: an ordinary member cannot pause,
    // delete or otherwise change it from 自动化 and so turn an administrator's policy off.
    if (access.role === 'member' && await this.automation.settingsOwned?.(tx, row.id)) throw new ScheduleError('scheduleAdminRequired', 403)
    if (row.version !== cmd.version) throw new ScheduleError('scheduleVersionConflict')
    if (cmd.action === 'restore') return restoreSchedule(host, tx, actor, access, row)
    if (row.status === 'cancelled') throw new ScheduleError('scheduleCancelled')
    if (cmd.action === 'flush_batch') this.consented(actor, access, row)
    if (cmd.action === 'flush_batch' || cmd.action === 'cancel_batch') return closeWebhookBatch(host, tx, row, cmd.batchId, cmd.action, access)
    if (cmd.action === 'run_now') { this.consented(actor, access, row); return runNowSchedule(host, tx, row, cmd.requestId, access) }
    if (cmd.action === 'run_as') return runAsSchedule(host, tx, actor, access, row, cmd.userId)
    if (cmd.action === 'take_over') return takeOverSchedule(host, tx, actor, access, row)
    if (cmd.action === 'webhook_key') return rotateWebhookKey(host, tx, actor, access, row)
    if (cmd.action === 'update') return mutateScheduleState(host, tx, actor, access, row, cmd)
    return mutateScheduleState(host, tx, actor, access, row, { ...cmd, action: cmd.action })
  }

  private async cancelPendingOccurrences(tx: PoolClient, row: Schedule) {
    const stale = await tx.query<Occurrence>(`UPDATE schedule_occurrences SET status='cancelled',error='scheduleChanged',lease_token=NULL,lease_until=NULL,finished_at=$2 WHERE schedule_id=$1 AND status IN ('pending','running') RETURNING *`, [row.id, this.clock()])
    if (!stale.rows.length) return
    await this.lockChat(tx, row)
    for (const item of stale.rows) {
      await this.retireEvent(tx, item.event_id)
      await this.report(tx, row, item, 'cancelled', null, 'scheduleChanged')
    }
  }

  async materialize(limit = 50) {
    return this.transaction(async tx => {
      const now = this.clock()
      const { rows } = await tx.query<Schedule>(`SELECT * FROM user_schedules WHERE status='active' AND next_at<=$1 ORDER BY next_at LIMIT $2 FOR UPDATE SKIP LOCKED`, [now, limit])
      for (const row of rows) {
        const late = now.getTime() - row.next_at!.getTime() > row.definition.maxLatenessMinutes * 60000
        const skip = late && row.definition.misfire === 'skip'
        const next = nextTime(row.definition, now)
        await tx.query(`INSERT INTO schedule_occurrences(id,schedule_id,version,due_at,definition,status,operation_id,next_retry_at,execution_decision) VALUES($1,$2,$3,$4,$5,'pending',$6,$7,$8) ON CONFLICT(schedule_id,version,due_at) DO NOTHING`, [randomUUID(), row.id, row.version, row.next_at, row.definition, randomUUID(), now, skip ? 'skip' : 'execute'])
        await tx.query('UPDATE user_schedules SET next_at=$2,status=$3,updated_at=$4 WHERE id=$1', [row.id, next, next ? 'active' : 'completed', now])
        await this.listChanged(tx, row.workspace_id)
      }
      return rows.length
    })
  }
  async claim() {
    return this.transaction(async tx => {
      const now = this.clock()
      const { rows } = await tx.query<Occurrence>(`WITH due AS(SELECT id FROM schedule_occurrences WHERE (status='pending' AND next_retry_at<=$1) OR(status='running' AND lease_until<=$1) ORDER BY next_retry_at,id LIMIT 1 FOR UPDATE SKIP LOCKED) UPDATE schedule_occurrences o SET status=CASE WHEN attempts >= 3 THEN 'failed' ELSE 'running' END,error=CASE WHEN attempts >= 3 THEN 'scheduleRecoveryExhausted' ELSE error END,finished_at=CASE WHEN attempts >= 3 THEN $1 ELSE finished_at END,lease_token=CASE WHEN attempts >= 3 THEN NULL ELSE $2::uuid END,lease_until=CASE WHEN attempts >= 3 THEN NULL ELSE $3::timestamptz END,attempts=LEAST(attempts+1,3),started_at=COALESCE(started_at,$1) FROM due WHERE o.id=due.id RETURNING o.*`, [now, randomUUID(), new Date(now.getTime() + SCHEDULE_LEASE_MS)])
      return rows[0] ?? null
    })
  }
  private async lockChat(tx: PoolClient, row: Schedule) { await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`bot-chat:${row.owner_id}:${row.bot_id ?? 'coordinator'}`]) }
  private async retireEvent(tx: PoolClient, id: string | null) { if (id) await tx.query(`UPDATE coordinator_events SET "deliveredAt"=COALESCE("deliveredAt",$2),tier='background' WHERE id=$1`, [id, this.clock()]) }
  /** Called with the original chat locked through the occurrence's event and report writes. */
  private async report(tx: PoolClient, row: Schedule, o: Occurrence, status: string, result: unknown, error: string | null, streamId?: string) {
    const message = scheduleChatMessage(o.definition.title, status, result)
    await this.safeMessage(tx, row.owner_id, message)
    const inserted = await tx.query(`INSERT INTO coordinator_messages(id,"userId","botId",position,message) SELECT $1,$2,$3,COALESCE(MAX(position),0)+1,$4 FROM coordinator_messages WHERE "userId"=$2 AND "botId" IS NOT DISTINCT FROM $3::uuid ON CONFLICT(id) DO NOTHING`, [o.operation_id, row.owner_id, row.bot_id, { ...message, ...(streamId ? { mikkaStreamId: streamId } : {}) }])
    if (inserted.rowCount) await botChatChanged(tx, row.owner_id, row.bot_id)
    if (inserted.rowCount) await coordinatorSessionChanged(tx, row.owner_id, row.bot_id)
    // A result is already in the chat. Whether it also needs the person (a failure, a skipped or cancelled run, a result they would want flagged)
    // is triage's call on the Decisions API, not a fixed background tier: the event is left untriaged and undelivered.
    await tx.query(`INSERT INTO coordinator_events(id,"userId","botId",kind,"dedupeKey",payload) VALUES($1,$2,$3,'run_report',$4,$5) ON CONFLICT("dedupeKey") DO NOTHING`, [o.id, row.owner_id, row.bot_id, `schedule_result:${o.id}`, { source: 'schedule_result', scheduleId: row.id, title: o.definition.title, occurrenceId: o.id, operationId: o.operation_id, status, error }])
    wakeCoordinatorAfterCommit(tx, row.owner_id)
    await tx.query('UPDATE schedule_occurrences SET reported_at=$2,report_attempts=report_attempts+1 WHERE id=$1', [o.id, this.clock()])
    await this.listChanged(tx, row.workspace_id)
  }
  private async concurrencyLimited(tx: PoolClient, o: Occurrence, max: number) {
    const started = o.started_at ?? o.created_at
    const { rows } = await tx.query<{ n: number }>(`SELECT count(*)::int n FROM schedule_occurrences r WHERE r.schedule_id=$1 AND r.status='running' AND r.id<>$2 AND (COALESCE(r.started_at,r.created_at)<$3 OR (COALESCE(r.started_at,r.created_at)=$3 AND r.id<$2))`, [o.schedule_id, o.id, started])
    return rows[0].n >= max
  }
  async execute(claim: Occurrence) {
    const row = (await this.pool.query<Schedule>('SELECT * FROM user_schedules WHERE id=$1', [claim.schedule_id])).rows[0]
    if (!row) return
    if (claim.status === 'failed') {
      if (claim.event_id) await this.transaction(async tx => { await this.lockChat(tx, row); await this.retireEvent(tx, claim.event_id) })
      await this.publishFailedReport(claim)
      return
    }
    try {
      const outcome = await this.workspace(row.owner_id, row.workspace_id, access => this.transaction(async (tx): Promise<string | { dispatch: Occurrence; runner: string } | undefined> => {
        const current = (await tx.query<Schedule>('SELECT * FROM user_schedules WHERE id=$1 FOR UPDATE', [row.id])).rows[0]
        const o = (await tx.query<Occurrence>(`SELECT * FROM schedule_occurrences WHERE id=$1 AND status='running' AND lease_token=$2 AND lease_until>$3 FOR UPDATE`, [claim.id, claim.lease_token, this.clock()])).rows[0]
        if (!o) return
        if (current.version !== o.version || ['paused', 'cancelled'].includes(current.status)) return
        await this.lockChat(tx, row)
        await this.retireEvent(tx, o.event_id)
        await this.conversation(tx, { ownerId: row.owner_id, workspaceId: row.workspace_id, botId: row.bot_id })
        if (o.attempts > MAX_ATTEMPTS) throw new ScheduleError('scheduleRecoveryExhausted')
        const misfireSkipped = o.execution_decision === 'skip'
        const concurrencyLimited = !misfireSkipped && await this.concurrencyLimited(tx, o, current.definition.maxConcurrent ?? 1)
        const dailyLimited = !misfireSkipped && !concurrencyLimited && await this.dailyFull(tx, current, o.id)
        const skipReason = misfireSkipped ? 'misfireSkipped' : concurrencyLimited ? 'concurrencyLimit' : dailyLimited ? 'dailyRunLimit' : null
        const runner = skipReason ? row.owner_id : await this.runner(access, current, o.definition)
        let issue = null
        if (!skipReason) {
          const permission = () => this.permission(tx, runner, row.bot_id, row.workspace_id, o.definition)
          if (row.workspace_id) {
            const { withWorkspaceFactorJob } = await import('@/lib/enterprise/workspace-factor-job')
            issue = await withWorkspaceFactorJob(runner, row.workspace_id, permission)
          } else issue = await permission()
        }
        const task = o.definition.task
        // The task is created and handed over after this commit, outside the schedule's locks; the lease fences it.
        if (!skipReason && task.kind === 'dispatch_task') return { dispatch: o, runner }
        if (!skipReason && task.kind === 'agent_read') {
          const eventId = randomUUID()
          await tx.query(`INSERT INTO coordinator_events(id,"userId","botId",kind,"dedupeKey",payload,tier) VALUES($1,$2,$3,'run_report',$4,$5,'attention')`, [eventId, row.owner_id, row.bot_id, `schedule_due:${o.id}:${o.attempts}`, { source: 'schedule_due', scheduleId: row.id, title: o.definition.title, occurrenceId: o.id, text: task.prompt }])
          await botChatChanged(tx, row.owner_id, row.bot_id)
          await tx.query('UPDATE schedule_occurrences SET event_id=$2 WHERE id=$1', [o.id, eventId])
          return row.owner_id
        }
        const result = skipReason ? null : task.kind === 'reminder' ? { text: task.text } : issue
        const status = skipReason ? 'skipped' : 'succeeded'
        await tx.query('UPDATE schedule_occurrences SET status=$2,result=$3,error=$4,finished_at=$5,lease_token=NULL,lease_until=NULL WHERE id=$1', [o.id, status, result, skipReason, this.clock()])
        await this.report(tx, row, o, status, result, skipReason)
      }))
      return typeof outcome === 'object' ? await this.finishDispatch(row, outcome.dispatch, outcome.runner) : outcome
    } catch (error) { await this.fail(claim, error) }
  }
  /** Creates and hands over the task as its creator, then records the run and posts its task line in the chat. */
  private async finishDispatch(row: Schedule, o: Occurrence, runner: string) {
    const d = o.definition
    const task = d.task
    if (!this.automation.dispatch || !row.workspace_id || task.kind !== 'dispatch_task') throw new ScheduleError('scheduleDispatchUnavailable', 503)
    const source = !o.trigger ? undefined : 'event' in o.trigger ? o.trigger.event.source : 'webhook' as const
    const event = !o.trigger ? undefined : 'event' in o.trigger ? (o.trigger.event.source === 'linear' ? describeLinearEvent(o.trigger.event) : o.trigger.event.source === 'slack' ? describeSlackEvent(o.trigger.event) : describeGitHubEvent(o.trigger.event)) : describeWebhook(o.trigger.webhook.requests)
    if (o.trigger && 'event' in o.trigger && event && !await this.runWhenHolds(row, o, event)) return this.skipQuietly(row, o, 'runWhenNotMet')
    const run: DispatchRun = { ...(d.environmentId ? { environmentId: d.environmentId } : {}), ...(d.model ? { model: d.model } : {}), ...(d.machineSize ? { machineSize: d.machineSize } : {}), ...(d.runs ? { runs: d.runs } : {}) }
    const result = await this.automation.dispatch({
      ownerId: runner, workspaceId: row.workspace_id, scheduleId: row.id, occurrenceId: o.id, task, ...(event && source ? { event, source } : {}),
      ...(d.eachRun === 'same_task' ? { single: true as const } : {}), ...(d.eachRun === 'existing_thread' && d.singleThreadId ? { thread: d.singleThreadId } : {}), ...(Object.keys(run).length ? { run } : {}),
    })
    const recorded = await this.workspace(row.owner_id, row.workspace_id, () => this.transaction(async tx => {
      await tx.query('SELECT id FROM user_schedules WHERE id=$1 FOR UPDATE', [row.id])
      // A lost lease means another worker owns this occurrence; it repeats the same idempotent dispatch.
      const done = (await tx.query<Occurrence>(`UPDATE schedule_occurrences SET status='succeeded',result=$3,error=NULL,finished_at=$4,lease_token=NULL,lease_until=NULL WHERE id=$1 AND status='running' AND lease_token=$2 RETURNING *`, [o.id, o.lease_token, result, this.clock()])).rows[0]
      if (!done) return false
      // 查看运行: only a task this run made (requestedBy, as the migration's backfill) remembers the automation; a run
      // that continued an existing task or thread (continued) leaves that task as it was.
      if (result.requestedBy && !result.continued && UUID.test(result.id)) await tx.query('UPDATE issues SET source_schedule_id=$2 WHERE id=$1::uuid AND source_schedule_id IS NULL', [result.id, row.id])
      await this.lockChat(tx, row)
      await this.report(tx, row, done, 'succeeded', result, null)
      return true
    }))
    if (recorded) await this.notice(o.id, 'succeeded')
    // The request event waits in the runner's Bot chat: waking their chats delivers it.
    return recorded ? runner : undefined
  }
  /**
   * 满足任一条件就运行: the run goes ahead when any trigger that took the event has no condition, or one of their
   * conditions holds. No answer from the Decision model is a retryable failure, never a silent pass or skip.
   */
  private async runWhenHolds(row: Schedule, o: Occurrence, event: string) {
    const triggers = (o.trigger && 'triggers' in o.trigger ? o.trigger.triggers : []).map(index => o.definition.events?.[index]).filter((trigger): trigger is EventTrigger => Boolean(trigger))
    if (!triggers.length || triggers.some(trigger => !trigger.runWhen)) return true
    if (!this.automation.runWhen || !row.workspace_id) throw new ScheduleError('scheduleRunWhenUnavailable', 503)
    // runWhen judgments for one occurrence share admission/billing reads (decisionBatchCache).
    const { decisionBatchCache } = await import('@/lib/abuse/context')
    const workspaceId = row.workspace_id
    const runOwnerId = row.run_as_user_id ?? row.owner_id
    return decisionBatchCache.run(new Map(), async () => {
      for (const trigger of triggers) {
        const holds = await this.automation.runWhen!({ ownerId: runOwnerId, workspaceId, condition: trigger.runWhen!, event })
        if (holds === null) throw new ScheduleError('scheduleRunWhenUnavailable', 503)
        if (holds) return true
      }
      return false
    })
  }
  /** An event that did not need a run: recorded in the history, not posted to the chat. */
  private async skipQuietly(row: Schedule, o: Occurrence, reason: string) {
    await this.transaction(async tx => {
      await tx.query(`UPDATE schedule_occurrences SET status='skipped',error=$3,finished_at=$4,reported_at=$4,lease_token=NULL,lease_until=NULL WHERE id=$1 AND status='running' AND lease_token=$2`, [o.id, o.lease_token, reason, this.clock()])
      await this.listChanged(tx, row.workspace_id)
    })
    return undefined
  }

  async fireEvents(deliveryKey: string, events: readonly GitHubAutomationEvent[]) { return fireGitHubEvents(this.getHost(), deliveryKey, events) }
  async fireLinearEvents(deliveryKey: string, events: readonly LinearAutomationEvent[]) { return fireLinearEvents(this.getHost(), deliveryKey, events) }
  async fireSlackEvents(deliveryKey: string, events: readonly SlackAutomationEvent[]) { return fireSlackEvents(this.getHost(), deliveryKey, events) }
  async receiveWebhook(keyHash: string, body: string, requestKey?: string) { return receiveWebhook(this.getHost(), keyHash, body, requestKey) }

  /**
   * 运行后发到 Slack: a finished run is claimed once (notified_at) and posted; a post that fails is logged, never retried
   * into a second post, and never changes the run.
   */
  private async notice(occurrenceId: string, status: 'succeeded' | 'failed') {
    if (!this.automation.notify) return
    try {
      const o = (await this.pool.query<Occurrence & { result: DispatchResult | null; runner: string; workspace_id: string | null; post_as_runner: boolean }>(`UPDATE schedule_occurrences o SET notified_at=clock_timestamp() FROM user_schedules s
        WHERE o.id=$1 AND s.id=o.schedule_id AND o.notified_at IS NULL AND o.definition ? 'notify' RETURNING o.*,COALESCE(s.run_as_user_id,s.owner_id) AS runner,s.workspace_id,
          (s.definition#>>'{notify,slack,postAsRunner}')='true' AS post_as_runner`, [occurrenceId])).rows[0]
      const slack = o?.definition.notify?.slack
      if (!o || !slack || !o.workspace_id) return
      // Posted through the current run-as person's Slack membership, else the creator's.
      await this.automation.notify({
        ownerId: o.runner, workspaceId: o.workspace_id, scheduleId: o.schedule_id, title: o.definition.title, channel: slack.channel, locale: slack.locale, status,
        task: o.result?.id ? { id: o.result.id, identifier: o.result.identifier, title: o.result.title } : null, error: o.error,
        // Posting as a person follows the automation as it is now (who it runs as, whether they still want it), not the
        // definition the run was queued with.
        ...(slack.postAsRunner && o.post_as_runner ? { postAsRunner: true as const } : {}), ...(slack.quiet ? { quiet: true as const } : {}),
      })
    } catch (error) { console.error('schedule_notice_failed', error instanceof ScheduleError ? error.code : error instanceof Error ? error.name : 'unknown') }
  }
  /** Whether maxRunsPerDay runs already started (or wait) today in the automation's time zone, not counting `except`. */
  private async dailyFull(tx: PoolClient, row: Schedule, except?: string) {
    const max = row.definition.maxRunsPerDay
    if (!max) return false
    const { rows: [today] } = await tx.query<{ n: number }>(`SELECT count(*)::int n FROM schedule_occurrences WHERE schedule_id=$1 AND ${COUNTED} AND id IS DISTINCT FROM $3::uuid
      AND created_at>=date_trunc('day',now() AT TIME ZONE $2) AT TIME ZONE $2`, [row.id, row.definition.timezone, except ?? null])
    return today.n >= max
  }
  async fail(claim: Pick<Occurrence, 'id' | 'lease_token'>, error: unknown) {
    const terminal = error instanceof ScheduleError && (error.status === 403 || error.code === 'scheduleRecoveryExhausted')
    const code = error instanceof ScheduleError ? error.code : 'scheduleExecutionUnavailable'
    const failed = await this.transaction(async tx => {
      const row = (await tx.query<Occurrence>(`UPDATE schedule_occurrences SET status=CASE WHEN $3 OR attempts >= $4 THEN 'failed' ELSE 'pending' END,error=$5,next_retry_at=$6,finished_at=CASE WHEN $3 OR attempts >= $4 THEN $7::timestamptz ELSE NULL END,lease_token=NULL,lease_until=NULL,report_next_at=$7 WHERE id=$1 AND status='running' AND lease_token=$2 RETURNING *`, [claim.id, claim.lease_token, terminal, MAX_ATTEMPTS, code, new Date(this.clock().getTime() + 30_000), this.clock()])).rows[0]
      // The creator's authority no longer holds: stop the automation and say why, rather than fail every run after.
      if (row && terminal && AUTHORITY_LOST.has(code)) {
        const paused = (await tx.query<Schedule>(`UPDATE user_schedules SET status='paused',next_at=NULL,disabled_reason=$2,version=version+1,updated_at=$3 WHERE id=$1 AND status='active' RETURNING *`, [row.schedule_id, code, this.clock()])).rows[0]
        if (paused) {
          await tx.query(`UPDATE schedule_occurrences SET status='cancelled',error='scheduleChanged',lease_token=NULL,lease_until=NULL,finished_at=$2,reported_at=$2 WHERE schedule_id=$1 AND id<>$3 AND status IN ('pending','running')`, [paused.id, this.clock(), row.id])
          await this.listChanged(tx, paused.workspace_id)
        }
      }
      if (row?.event_id) { const schedule = (await tx.query<Schedule>('SELECT * FROM user_schedules WHERE id=$1', [row.schedule_id])).rows[0]; if (schedule) await this.lockChat(tx, schedule); await this.retireEvent(tx, row.event_id) }
      return row?.status === 'failed' ? row : null
    })
    if (failed) await this.publishFailedReport(failed)
    if (failed) await this.notice(failed.id, 'failed')
  }
  private async publishFailedReport(o: Occurrence) {
    const row = (await this.pool.query<Schedule>('SELECT * FROM user_schedules WHERE id=$1', [o.schedule_id])).rows[0]
    if (!row) return
    const now = this.clock()
    try {
      await this.workspace(row.owner_id, row.workspace_id, () => this.transaction(async tx => {
        await tx.query('SELECT id FROM user_schedules WHERE id=$1 FOR UPDATE', [row.id])
        const current = (await tx.query<Occurrence>(`SELECT * FROM schedule_occurrences WHERE id=$1 AND status='failed' AND reported_at IS NULL AND report_next_at<=$2 FOR UPDATE SKIP LOCKED`, [o.id, now])).rows[0]
        if (current) {
          await this.conversation(tx, { ownerId: row.owner_id, workspaceId: row.workspace_id, botId: row.bot_id })
          await this.lockChat(tx, row)
          await this.report(tx, row, current, 'failed', null, current.error)
        }
      }))
    } catch { await this.pool.query(`UPDATE schedule_occurrences SET report_attempts=report_attempts+1,report_next_at=$2::timestamptz+LEAST(21600,60*power(2,LEAST(report_attempts,9)))*interval '1 second' WHERE id=$1 AND status='failed' AND reported_at IS NULL AND report_next_at<=$2`, [o.id, now]) }
  }
  async flushFailedReports(limit = 50) { for (const row of (await this.pool.query<Occurrence>(`SELECT * FROM schedule_occurrences WHERE status='failed' AND reported_at IS NULL AND report_next_at<=$2 ORDER BY report_next_at,finished_at,id LIMIT $1`, [limit, this.clock()])).rows) await this.publishFailedReport(row) }
  async tick(limit = 50, execute: (claim: Occurrence) => Promise<string | undefined> = claim => this.execute(claim)) { await this.flushFailedReports(limit); const materialized = await this.materialize(limit); let executed = 0; const started = performance.now(); const wakeOwners = new Set<string>(); for (; executed < limit && performance.now() - started < 5000; executed++) { const claim = await this.claim(); if (!claim) break; const owner = await execute(claim); if (owner) wakeOwners.add(owner) } return { materialized, executed, wakeOwners: [...wakeOwners] } }
  /** An event ID is accepted only through the persisted occurrence link. */
  async inbox(owner: string, botId: string | null, eventIds: readonly string[]): Promise<{ eventId: string; scope: ScheduledRead | null } | null> {
    if (!eventIds.length) return null
    const { rows } = await this.pool.query<Occurrence & { owner_id: string; bot_id: string | null }>(`SELECT o.*,s.owner_id,s.bot_id FROM schedule_occurrences o JOIN user_schedules s ON s.id=o.schedule_id WHERE o.event_id=ANY($1::uuid[]) AND s.owner_id=$2 AND s.bot_id IS NOT DISTINCT FROM $3::uuid ORDER BY o.due_at,o.id LIMIT 1`, [eventIds, owner, botId])
    return scheduledInbox(rows[0], this.clock())
  }
  async assertRead(owner: string, botId: string | null, scope: ScheduledRead) {
    const row = (await this.pool.query<Schedule & { occurrence_version: number; lease_token: string; lease_until: Date; occurrence_status: string; task: Definition['task'] }>(`SELECT s.*,o.version occurrence_version,o.lease_token,o.lease_until,o.status occurrence_status,o.definition->'task' task FROM schedule_occurrences o JOIN user_schedules s ON s.id=o.schedule_id WHERE o.id=$1 AND s.owner_id=$2 AND s.bot_id IS NOT DISTINCT FROM $3::uuid`, [scope.occurrenceId, owner, botId])).rows[0]
    if (!row || row.occurrence_status !== 'running' || row.lease_token !== scope.leaseToken || row.lease_until <= this.clock() || row.version !== row.occurrence_version || ['paused', 'cancelled'].includes(row.status) || row.task.kind !== 'agent_read' || !isDeepStrictEqual(row.task.allowedActions, scope.allowedActions) || row.task.prompt !== scope.prompt) throw new ScheduleError('scheduleReadAuthorityLost', 403)
    await this.workspace(owner, row.workspace_id, () => this.transaction(tx => this.conversation(tx, { ownerId: owner, workspaceId: row.workspace_id, botId })))
  }
  async completeRead(owner: string, botId: string | null, scope: ScheduledRead, text: string, streamId?: string) {
    await this.assertRead(owner, botId, scope)
    const row = (await this.pool.query<Schedule>('SELECT s.* FROM user_schedules s JOIN schedule_occurrences o ON o.schedule_id=s.id WHERE o.id=$1', [scope.occurrenceId])).rows[0]
    return this.workspace(owner, row.workspace_id, () => this.transaction(async tx => {
      await tx.query('SELECT id FROM user_schedules WHERE id=$1 FOR UPDATE', [row.id])
      await this.conversation(tx, { ownerId: owner, workspaceId: row.workspace_id, botId })
      const o = (await tx.query<Occurrence>(`UPDATE schedule_occurrences SET status='succeeded',result=$3,finished_at=$4,lease_token=NULL,lease_until=NULL WHERE id=$1 AND status='running' AND lease_token=$2 AND lease_until>$4 RETURNING *`, [scope.occurrenceId, scope.leaseToken, { text }, this.clock()])).rows[0]
      if (!o) throw new ScheduleError('scheduleReadAuthorityLost', 403)
      await this.lockChat(tx, row)
      await this.retireEvent(tx, o.event_id)
      await this.report(tx, row, o, 'succeeded', { text }, null, streamId)
    }))
  }
}
