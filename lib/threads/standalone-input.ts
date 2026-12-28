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
})

export type StartThreadInput = z.infer<typeof startThreadInput>

export class StandaloneMachineBusy extends ActionFailureError {
  constructor() { super('threadCannotContinue') }
}

export type StandaloneAdmission = {
  userId: string
  workspaceId: string
  threadId: string
  botId: string | null
  message: string
  environmentId: string | null
  machine: TaskDestination
  repositoryKey?: string
} & (
  | { model?: StartThreadInput['model']; sourceRun?: never }
  | { sourceRun: typeof agentRuns.$inferSelect; model?: never }
)
