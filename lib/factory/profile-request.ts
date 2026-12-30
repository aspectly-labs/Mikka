import 'server-only'
import type { Pool, PoolClient } from 'pg'
import type { FactoryTask } from './store'
import { readOwnedBotSettings } from '../bot-settings-store'
import { ActionFailureError } from '../action-error'
import { factoryEventId } from './event-id'
import { AgentProfileError, profileStage } from './agent-profile-definition'
import { agentProfileReferenceSchema, BUILTIN_AGENT_PROFILE_ID } from './agent-profile-reference'
import { readProfileRow } from './agent-profile-store'
import { taskDestinationSchema, type TaskDestination } from '../task-destination'
import { storedRunSettings, type TaskRunSettings } from '../task-run-settings'
import { readBotTaskRequest } from '../tenant-data/bot-ownership'

export type TaskDispatchCommand = {
  workspaceId: string; botId: string; key: string
} & ({ creation: true; eventId: string } | { creation: false; eventId?: string; fingerprint: string; suggestionId?: string })

type Proposal = {
  key?: string; desktop?: boolean; repo?: string; suggestionId?: string
  note?: string; readOnly?: boolean; needsSpec?: boolean
}

export type TaskSelection = { dispatch?: TaskDispatchCommand; profileId?: string; plannerId?: string; taskDestination?: TaskDestination; model?: TaskRunSettings['model'] }

/** The authenticated source owns the selection. A tool supplies only work,
 * never a Worker, account or machine. Missing choices use the stage assignment. */
export async function requestedTaskSelection(pool: Pick<Pool, 'query'>, scope: { ownerId: string; workspaceId: string; botId: string; issueId: string },
  eventId: string | undefined, proposal: Proposal = {}): Promise<TaskSelection> {
  const source = eventId ? await readBotTaskRequest(pool, scope, eventId) : undefined
  const event = source?.system || source?.activeBot === false ? undefined : source
  // Reuse the authenticated source read. Placement must not depend on the
  // model repeating the person's choice in its tool arguments.
  const pin = taskDestinationSchema.safeParse(event?.payload?.taskDestination).data
  const selection: TaskSelection = pin ? { taskDestination: pin } : {}
  const command = source?.payload.taskCommand
  const explicit = command?.intent === 'create_and_dispatch'
  if (explicit) {
    if (!event?.commandIssueId) throw new AgentProfileError('factorySourceMismatch')
    if (event.commandIssueId !== scope.issueId) throw new ActionFailureError('issueNotFound')
  }
  const invalidPin = source && Object.hasOwn(source.payload, 'taskDestination') &&
    (!pin || !event?.deliveredAt || event.issueId !== scope.issueId)
  if ((eventId && !source?.activeBot) || invalidPin || (pin?.kind === 'device' && proposal.desktop))
    throw new ActionFailureError('runInvalid', { reason: 'taskDestinationMismatch' })
  const { workspaceId, botId } = scope
  if (explicit && eventId) selection.dispatch = { workspaceId, botId, eventId, key: `task-command:${eventId}`, creation: true }
  else if (proposal.key) {
    // Bind the tool input before defaults, repository resolution and placement.
    const fingerprint = factoryEventId('host-command', JSON.stringify([scope.issueId, eventId, proposal.desktop, proposal.repo,
      proposal.note, proposal.readOnly, proposal.needsSpec]))
    selection.dispatch = { workspaceId, botId, eventId, key: proposal.key, fingerprint, suggestionId: proposal.suggestionId, creation: false }
  }
  if (event && (!event.issueId || event.issueId === scope.issueId)) {
    const model = storedRunSettings(event.payload.threadRunSettings, eventId).model
    if (model) selection.model = model
    for (const field of ['profileId', 'plannerId'] as const) {
      if (event.payload[field] === undefined) continue
      const selected = agentProfileReferenceSchema.safeParse(event.payload[field])
      if (!selected.success) throw new AgentProfileError('agentProfilePinConflict')
      selection[field] = selected.data
    }
  }
  return selection
}

/** The first plan owns the implementer choice for this request, including an
 * explicit built-in. A revised plan or approval never re-reads Bot defaults. */
export async function plannedImplementer(tx: Pick<PoolClient, 'query'>, task: Pick<FactoryTask, 'id' | 'sourceEventId'>) {
  const { rows: [plan] } = await tx.query<{ id: string }>(
    `SELECT output#>>'{workerRoute,implementerId}' AS id FROM factory_attempts
     WHERE "taskId"=$1 AND stage='spec' AND output->>'requestEpoch'=$2 AND output ? 'workerRoute'
     ORDER BY position LIMIT 1`, [task.id, task.sourceEventId])
  return plan ? agentProfileReferenceSchema.parse(plan.id) : undefined
}

export async function planningWorkerRoute(tx: PoolClient, task: FactoryTask) {
  const previous = await plannedImplementer(tx, task)
  if (previous) return { implementerId: previous }
  const { userId: ownerId, workspaceId, botId } = task
  const scope = workspaceId && botId ? { ownerId, workspaceId, botId } : undefined
  const event = scope ? await readBotTaskRequest(tx, scope, task.sourceEventId) : undefined
  const explicit = event?.activeBot && !event.system && (!event.issueId || event.issueId === task.issueId)
    ? event.payload.profileId : undefined
  const implementerId = agentProfileReferenceSchema.parse(explicit ??
    (scope && (await readOwnedBotSettings(tx, scope, scope.botId))?.defaultProfileId) ?? BUILTIN_AGENT_PROFILE_ID)
  if (implementerId !== BUILTIN_AGENT_PROFILE_ID && (!workspaceId ||
    profileStage((await readProfileRow(tx, { ownerId, workspaceId }, implementerId, 'share')).definition) !== 'execute'))
    throw new AgentProfileError('agentProfilePinConflict')
  return { implementerId }
}
