import 'server-only'
import type { Pool } from 'pg'
import { AgentProfileError } from './agent-profile-definition'
import { agentProfileReferenceSchema, BUILTIN_AGENT_PROFILE_ID } from './agent-profile-reference'
import { readProfileRow } from './agent-profile-store'
import { taskDestinationSchema, type TaskDestination } from '../task-destination'
import { taskAgentSchema, type TaskAgent } from '../task-create-command'
import { storedRunSettings, type TaskRunSettings } from '../task-run-settings'

type TaskSelection = { profileId?: string; taskDestination?: TaskDestination; commandIssueId?: string; agent?: TaskAgent; model?: TaskRunSettings['model'] }

/** A selection from the owner's task form is authoritative. Otherwise the
 * Coordinator may choose one of the owner's Agent 配置 itself (decision
 * 2026-11-15-1630): a Profile is content only and grants no permission. */
export async function requestedTaskSelection(pool: Pick<Pool, 'query'>, scope: { ownerId: string; workspaceId: string; botId: string; issueId?: string },
  eventId: string | undefined, offered: string | undefined): Promise<TaskSelection> {
  const event = eventId ? (await pool.query(`SELECT e.payload,e."issueId",c."taskId" AS "commandIssueId",b."defaultAgent" FROM coordinator_events e
    LEFT JOIN task_creation_receipts c ON c."taskId"=e."issueId" AND c."userId"=e."userId"
      AND c."workspaceId"=$4 AND c."requestId"::text=e.payload->>'taskCreationRequestId' AND e."deliveredAt" IS NOT NULL
    LEFT JOIN bots b ON b.id=e."botId" AND b."ownerId"=c."userId" AND b."workspaceId"=c."workspaceId" AND b."archivedAt" IS NULL
    WHERE e.id=$1 AND e."userId"=$2 AND e."botId"=$3 AND e.kind='user_message'`, [eventId, scope.ownerId, scope.botId, scope.workspaceId])).rows[0] : undefined
  // Reuse the authenticated source read. Placement must not depend on the
  // model repeating the person's task-form choice in its tool arguments.
  const destination = taskDestinationSchema.safeParse(event?.payload?.taskDestination)
  const explicit = event?.payload?.taskCommand?.intent === 'create_and_dispatch'
  if (explicit && !event.commandIssueId) throw new AgentProfileError('factorySourceMismatch')
  // Only a bound command can inherit the source Bot’s Agent. Tool arguments cannot fill an omitted choice.
  const agent = explicit ? taskAgentSchema.safeParse(event.payload.taskCommand.agent ?? event.defaultAgent) : undefined
  const model = event && (event.issueId === null || event.issueId === scope.issueId)
    ? storedRunSettings(explicit ? event.payload.taskCommand.run : event.payload?.threadRunSettings, eventId).model : undefined
  const selection = { ...(destination.success ? { taskDestination: destination.data } : {}), ...(explicit ? { commandIssueId: String(event.commandIssueId) } : {}),
    ...(agent?.success ? { agent: agent.data } : {}), ...(model ? { model } : {}) }
  const selected = agentProfileReferenceSchema.safeParse(event?.payload?.profileId)
  if (selected.success) return { ...selection, profileId: selected.data }
  if (!offered) return selection
  // The retired built-in route is never chosen by a model.
  if (offered === BUILTIN_AGENT_PROFILE_ID) throw new AgentProfileError('agentProfilePinConflict')
  return { ...selection, profileId: (await readProfileRow(pool, scope, agentProfileReferenceSchema.parse(offered))).id }
}
