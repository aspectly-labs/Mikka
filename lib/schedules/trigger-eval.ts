import type { Pool } from 'pg'
import { definitionSchema, ScheduleError, type Actor, type Command, type ComposioEventTrigger, type Definition, type EventTrigger } from './contract'
import { describeComposioEvent, resolveComposioTriggerAccount } from './composio-events'
import { describeGitHubEvent } from './github-events'
import { describeLinearEvent } from './linear-events'
import { describeSlackEvent } from './slack-events'
import type { AutomationSeams, DispatchInput, Occurrence, OccurrenceTrigger, Schedule } from './store-types'
import { describeWebhook } from './webhook'

const REPOSITORY_SYNC_ACTIONS = new Set(['create', 'update', 'resume', 'restore', 'run_now', 'duplicate'])

/** Warms GitHub repository installation caches BEFORE ScheduleStore opens DB locks. */
export async function prepareCommandRepositories(
  pool: Pool,
  automation: AutomationSeams,
  actor: Actor,
  cmd: Command,
): Promise<void> {
  if (!automation.prepareRepositories || !REPOSITORY_SYNC_ACTIONS.has(cmd.action)) return
  const workspaceId = cmd.action === 'duplicate' ? (cmd.targetWorkspaceId ?? actor.workspaceId) : actor.workspaceId
  if (!workspaceId) return
  let def: Definition | null = null
  if (cmd.action === 'create' || cmd.action === 'update') {
    const parsed = definitionSchema.safeParse(cmd.definition)
    if (!parsed.success) return
    def = parsed.data
  } else if ('scheduleId' in cmd && actor.workspaceId) {
    const { rows: [row] } = await pool.query<{ definition: Definition }>(
      'SELECT definition FROM user_schedules WHERE id=$1 AND workspace_id=$2::uuid',
      [cmd.scheduleId, actor.workspaceId],
    )
    def = row?.definition ?? null
  }
  if (!def || def.task.kind !== 'dispatch_task') return
  const repositories = [...new Set((def.events ?? []).flatMap(trigger => trigger.source === 'github' ? trigger.repositories : []))]
  await automation.prepareRepositories(actor.ownerId, workspaceId, repositories, def.task)
}

export async function checkTriggerPermissions(
  automation: AutomationSeams,
  owner: string,
  workspaceId: string,
  def: Definition,
  options?: { provision?: boolean },
): Promise<void> {
  for (const repository of new Set((def.events ?? []).flatMap(trigger => trigger.source === 'github' ? trigger.repositories : []))) {
    if (!automation.repository || !await automation.repository(workspaceId, repository)) throw new ScheduleError('scheduleRepositoryUnavailable', 403)
  }
  const teams = new Set((def.events ?? []).flatMap(trigger => trigger.source === 'linear' ? trigger.teams : []))
  if (teams.size) {
    // A Linear trigger names teams the creator's own Linear connection can see.
    const visible = automation.linearTeams ? await automation.linearTeams(owner) : null
    if (!visible || [...teams].some(team => !visible.has(team))) throw new ScheduleError('scheduleLinearUnavailable', 403)
  }
  const channels = new Set([...(def.events ?? []).flatMap(trigger => trigger.source === 'slack' ? trigger.channels : []), ...(def.notify?.slack ? [def.notify.slack.channel] : [])])
  if (channels.size) {
    // A Slack trigger names channels of the workspace's Slack installation, which the creator is a member of.
    const visible = automation.slackChannels ? await automation.slackChannels(owner, workspaceId) : null
    if (!visible || [...channels].some(channel => !visible.has(channel))) throw new ScheduleError('scheduleSlackUnavailable', 403)
  }
  const composioTriggers = (def.events ?? []).filter((trigger): trigger is ComposioEventTrigger => trigger.source === 'composio')
  if (composioTriggers.length) {
    const accounts = automation.composioAccounts ? await automation.composioAccounts(owner) : null
    if (!accounts || composioTriggers.some(trigger => !resolveComposioTriggerAccount(trigger, accounts))) {
      throw new ScheduleError('scheduleComposioUnavailable', 403)
    }
    if (options?.provision && automation.provisionComposioTriggers) {
      await automation.provisionComposioTriggers(owner, composioTriggers, accounts)
    }
  }
}

export async function provisionComposioForDefinition(
  automation: AutomationSeams,
  owner: string,
  def: Definition,
): Promise<void> {
  const composioTriggers = (def.events ?? []).filter((trigger): trigger is ComposioEventTrigger => trigger.source === 'composio')
  if (!composioTriggers.length || !automation.provisionComposioTriggers) return
  const accounts = automation.composioAccounts ? await automation.composioAccounts(owner) : null
  if (!accounts || composioTriggers.some(trigger => !resolveComposioTriggerAccount(trigger, accounts))) {
    throw new ScheduleError('scheduleComposioUnavailable', 403)
  }
  await automation.provisionComposioTriggers(owner, composioTriggers, accounts)
}

export function describeOccurrenceTrigger(trigger: OccurrenceTrigger): { source: NonNullable<DispatchInput['source']>; event: string } {
  if ('webhook' in trigger) {
    return { source: 'webhook', event: describeWebhook(trigger.webhook.requests) }
  }
  const event = trigger.event
  switch (event.source) {
    case 'linear': return { source: 'linear', event: describeLinearEvent(event) }
    case 'slack': return { source: 'slack', event: describeSlackEvent(event) }
    case 'composio': return { source: 'composio', event: describeComposioEvent(event) }
    case 'github': return { source: 'github', event: describeGitHubEvent(event) }
  }
}

function runWhenConditions(o: Occurrence): string[] | null {
  if (!o.trigger) return null
  if ('webhook' in o.trigger) {
    const condition = o.definition.webhook?.runWhen
    return condition ? [condition] : null
  }
  const triggers = o.trigger.triggers
    .map(index => o.definition.events?.[index])
    .filter((trigger): trigger is EventTrigger => Boolean(trigger))
  if (!triggers.length || triggers.some(trigger => !trigger.runWhen)) return null
  return triggers.map(trigger => trigger.runWhen!)
}

/**
 * 满足任一条件就运行: the run goes ahead when any trigger that took the event has no condition, or one of their
 * conditions holds. Webhook deliveries evaluate `definition.webhook.runWhen` when configured.
 * No answer from the Decision model is a retryable failure, never a silent pass or skip.
 */
export async function evaluateRunWhen(automation: AutomationSeams, row: Schedule, o: Occurrence, event: string): Promise<boolean> {
  const conditions = runWhenConditions(o)
  if (!conditions) return true
  if (!automation.runWhen || !row.workspace_id) throw new ScheduleError('scheduleRunWhenUnavailable', 503)
  // runWhen judgments for one occurrence share admission/billing reads (decisionBatchCache).
  const { decisionBatchCache } = await import('@/lib/abuse/context')
  const workspaceId = row.workspace_id
  const runOwnerId = row.run_as_user_id ?? row.owner_id
  return decisionBatchCache.run(new Map(), async () => {
    for (const condition of conditions) {
      const holds = await automation.runWhen!({ ownerId: runOwnerId, workspaceId, condition, event })
      if (holds === null) throw new ScheduleError('scheduleRunWhenUnavailable', 503)
      if (holds) return true
    }
    return false
  })
}
