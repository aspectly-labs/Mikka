import { z } from 'zod'
import { ActionFailureError } from '@/lib/action-error'
import type { agentRuns } from '@/lib/db/schema'
import { projectRepositoryKey } from '@/lib/project-resources/contracts'
import { taskDestinationSchema, type TaskDestination } from '@/lib/task-destination'
import { taskRunSettingsSchema } from '@/lib/task-run-settings-schema'

export const startThreadInput = z.strictObject({
  expectedOwnerId: z.string().min(1).max(256),
  expectedWorkspaceId: z.uuid(),
  requestId: z.uuid(),
  botId: z.uuid().nullable().optional(),
  message: z.string().trim().min(1).max(10_000),
  environmentId: z.uuid().nullable().optional(),
  machine: taskDestinationSchema.optional(),
  model: taskRunSettingsSchema.shape.model,
  repositoryKey: projectRepositoryKey.optional(),
  delivery: z.enum(['pull_request', 'plan']).optional(),
}).refine(input => !input.delivery || Boolean(input.repositoryKey && input.botId && input.environmentId))

export type StartThreadInput = z.infer<typeof startThreadInput>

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
  repositoryKey?: string
  /** Passed by the host only after the matching Eve execution handoff. */
  foremanAttemptId?: string
  selection?: import('../factory/agent-profile').AgentProfileDispatchResult
} & (
  | { model?: StartThreadInput['model']; sourceRun?: never }
  | { sourceRun: typeof agentRuns.$inferSelect; model?: never }
)
