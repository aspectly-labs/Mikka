import 'server-only'
import type { Pool } from 'pg'
import { ActionFailureError } from '../action-error'
import type { DispatchTarget } from '../dispatch-target'
import { factoryEventId } from './event-id'
import { AgentProfileError } from './agent-profile-definition'
import { agentProfileReferenceSchema, BUILTIN_AGENT_PROFILE_ID } from './agent-profile-reference'
import { readProfileRow } from './agent-profile-store'
import { taskDestinationSchema, type TaskDestination } from '../task-destination'
import { taskAgentSchema, type TaskAgent } from '../task-create-command'
import { storedRunSettings, type TaskRunSettings } from '../task-run-settings'
import { readBotTaskRequest } from '../tenant-data/bot-ownership'

export type TaskDispatchCommand = {
  workspaceId: string; botId: string; key: string
} & ({ creation: true; eventId: string } | { creation: false; eventId?: string; fingerprint: string; suggestionId?: string })

type Proposal = {
  key?: string; botId?: string; target?: DispatchTarget; agentId?: string; repo?: string; suggestionId?: string
  harness?: TaskAgent; model?: string; note?: string; newThread?: boolean; readOnly?: boolean; needsSpec?: boolean
}

type TaskSelection = { dispatch?: TaskDispatchCommand; profileId?: string; taskDestination?: TaskDestination; commandIssueId?: string; agent?: TaskAgent; model?: TaskRunSettings['model'] }

/** A selection from the owner's task form is authoritative. Otherwise the
 * Coordinator may choose one of the owner's Agent 配置 itself (decision
 * 2026-11-15-1630): a Profile is content only and grants no permission. */
export async function requestedTaskSelection(pool: Pick<Pool, 'query'>, scope: { ownerId: string; workspaceId: string; botId: string; issueId?: string },
  eventId: string | undefined, offered: string | undefined, proposal?: Proposal): Promise<TaskSelection> {
  const source = eventId ? await readBotTaskRequest(pool, scope, eventId) : undefined
  const event = source?.system || source?.activeBot === false ? undefined : source
  // Reuse the authenticated source read. Placement must not depend on the
  // model repeating the person's task-form choice in its tool arguments.
  const destination = taskDestinationSchema.safeParse(event?.payload?.taskDestination)
  const selection: TaskSelection = destination.success ? { taskDestination: destination.data } : {}
  const command = source?.payload.taskCommand
  const explicit = command?.intent === 'create_and_dispatch'
  if (explicit) {
    if (!event?.commandIssueId) throw new AgentProfileError('factorySourceMismatch')
    selection.commandIssueId = event.commandIssueId
    // Only a bound command can inherit the source Bot's Agent.
    const agent = taskAgentSchema.safeParse(command.agent ?? event.defaultAgent)
    if (agent.success) selection.agent = agent.data
  }
  if (proposal) {
    if (selection.commandIssueId && selection.commandIssueId !== scope.issueId) throw new ActionFailureError('issueNotFound')
    const pin = selection.taskDestination
    const { target, agentId } = proposal
    const invalidPin = source && Object.hasOwn(source.payload, 'taskDestination') &&
      (!pin || !event?.deliveredAt || event.issueId !== scope.issueId)
    const conflict = pin?.kind === 'device'
      ? target === 'cloud' || (target && target.deviceId !== pin.deviceId) || (pin.agentId && agentId && agentId !== pin.agentId)
      : pin && ((target && target !== 'cloud') || agentId)
    if ((eventId && !source?.activeBot) || invalidPin || conflict)
      throw new ActionFailureError('runInvalid', { reason: 'taskDestinationMismatch' })
    const { workspaceId, botId } = scope
    if (explicit && eventId) selection.dispatch = { workspaceId, botId, eventId, key: `task-command:${eventId}`, creation: true }
    else if (proposal.key) {
      // Bind the tool input before defaults, repository resolution and placement.
      const fingerprint = factoryEventId('host-command', JSON.stringify([scope.issueId, eventId, proposal.botId, proposal.repo, target, proposal.agentId,
        proposal.harness, proposal.model, offered, proposal.note, proposal.newThread, proposal.readOnly, proposal.needsSpec]))
      selection.dispatch = { workspaceId, botId, eventId, key: proposal.key, fingerprint, suggestionId: proposal.suggestionId, creation: false }
    }
  }
  const model = event && (event.issueId === null || event.issueId === scope.issueId)
    ? storedRunSettings(explicit ? command.run : event.payload.threadRunSettings, eventId).model : undefined
  if (model) selection.model = model
  const selected = agentProfileReferenceSchema.safeParse(event?.payload?.profileId)
  if (selected.success) return { ...selection, profileId: selected.data }
  if (!offered) return selection
  // The retired built-in route is never chosen by a model.
  if (offered === BUILTIN_AGENT_PROFILE_ID) throw new AgentProfileError('agentProfilePinConflict')
  return { ...selection, profileId: (await readProfileRow(pool, scope, agentProfileReferenceSchema.parse(offered))).id }
}
