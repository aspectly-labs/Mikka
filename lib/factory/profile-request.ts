import 'server-only'
import type { Pool } from 'pg'
import { AgentProfileError } from './agent-profile-definition'
import { agentProfileReferenceSchema, BUILTIN_AGENT_PROFILE_ID } from './agent-profile-reference'
import { readProfileRow } from './agent-profile-store'
import { taskDestinationSchema, type TaskDestination } from '../task-destination'
import { taskAgentSchema, type TaskAgent } from '../task-create-command'
import { storedRunSettings, type TaskRunSettings } from '../task-run-settings'
import { readBotTaskRequest } from '../tenant-data/bot-ownership'

type TaskSelection = { profileId?: string; taskDestination?: TaskDestination; commandIssueId?: string; agent?: TaskAgent; model?: TaskRunSettings['model'] }

/** A selection from the owner's task form is authoritative. Otherwise the
 * Coordinator may choose one of the owner's Agent 配置 itself (decision
 * 2026-11-15-1630): a Profile is content only and grants no permission. */
export async function requestedTaskSelection(pool: Pick<Pool, 'query'>, scope: { ownerId: string; workspaceId: string; botId: string; issueId?: string },
  eventId: string | undefined, offered: string | undefined): Promise<TaskSelection> {
  const event = eventId ? await readBotTaskRequest(pool, scope, eventId) : undefined
  // Reuse the authenticated source read. Placement must not depend on the
  // model repeating the person's task-form choice in its tool arguments.
  const destination = taskDestinationSchema.safeParse(event?.payload?.taskDestination)
  const selection: TaskSelection = destination.success ? { taskDestination: destination.data } : {}
  const command = event?.payload.taskCommand
  const explicit = command?.intent === 'create_and_dispatch'
  if (explicit) {
    if (!event?.commandIssueId) throw new AgentProfileError('factorySourceMismatch')
    selection.commandIssueId = event.commandIssueId
    // Only a bound command can inherit the source Bot's Agent.
    const agent = taskAgentSchema.safeParse(command.agent ?? event.defaultAgent)
    if (agent.success) selection.agent = agent.data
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
