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
  botId: z.null().optional(),
  message: z.string().trim().min(1).max(10_000),
  environmentId: z.uuid().nullable().optional(),
  machine: taskDestinationSchema.optional(),
  model: taskRunSettingsSchema.shape.model,
  repositoryKey: projectRepositoryKey.optional(),
  outcome: z.enum(['answer', 'pull_request']).optional(),
})

export type StartThreadInput = z.infer<typeof startThreadInput>

export class StandaloneMachineBusy extends ActionFailureError {
  constructor() { super('threadCannotContinue') }
}

/** Only ordinary first-use cloud setup may be moved outside the resource lease. */
export class StandaloneCloudEnvironmentRequired extends ActionFailureError {
  constructor(cause: ActionFailureError) { super('projectResourceConflict', undefined, undefined, { cause }) }
}

export type StandaloneAdmission = {
  botId?: string | null
  userId: string
  workspaceId: string
  threadId: string
  message: string
  environmentId: string | null
  machine: TaskDestination
  model?: StartThreadInput['model']
  repositoryKey?: string
  harness?: 'codex' | 'claude_code'
  schedule?: { scheduleId: string; occurrenceId: string }
  sourceRun?: typeof agentRuns.$inferSelect
  /** Host-only; a Factory answer can read a selected repository without taking write authority. */
  readOnly?: true
  /** Host-only; the existing Factory dispatcher pins the verified candidate. */
  review?: true
}
