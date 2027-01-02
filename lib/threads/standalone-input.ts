import { ActionFailureError } from '@/lib/action-error'
import type { agentRuns } from '@/lib/db/schema'
import type { TaskDestination } from '@/lib/task-destination'

export class StandaloneMachineBusy extends ActionFailureError {
  constructor() { super('threadCannotContinue') }
}

export type StandaloneAdmission = {
  userId: string
  workspaceId: string
  threadId: string
  botId: string
  message: string
  environmentId: string
  machine: TaskDestination
  requestedModel?: import('@/lib/task-run-settings-schema').TaskRunSettings['model']
  /** Host-authorized direct-API execution override (`POST /api/v1/threads`) for initial delegation only. */
  directOverride?: boolean
  repositoryKey?: string
  repositories?: import('../project-resources/contracts').ThreadRepository[]
  /** Passed by the host only after the matching Eve execution handoff. */
  foremanAttemptId?: string
  /** Derived from the locked delegation. No composer or model supplies a permission. */
  readOnly?: boolean
  selection?: import('../factory/agent-profile').AgentProfileDispatchResult
  sourceRun?: typeof agentRuns.$inferSelect
}
