import { z } from 'zod'
import { ActionFailureError } from '@/lib/action-error'
import type { agentRuns } from '@/lib/db/schema'
import type { ReviewRoutePolicy } from '@/lib/model-dispatch'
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

/** Keep the public refusal unchanged; the host can distinguish a definitive
 * model selection failure from an unsettled provider or runtime decision. */
export class StandaloneModelNotOffered extends ActionFailureError {
  constructor() { super('threadModelUnavailable') }
}

export const REVIEW_MODEL_CATALOGUE_UNCONFIRMED =
  'Could not confirm the workspace Code review model. Refresh Models & Subscriptions or choose an available model in Settings > Review config.'

export class StandaloneReviewModelUnconfirmed extends ActionFailureError {
  constructor() { super('threadModelUnavailable') }
}

export type StandaloneAdmission = {
  userId: string
  workspaceId: string
  botId?: string | null
  threadId: string
  message: string
  environmentId: string | null
  machine: TaskDestination
  model?: StartThreadInput['model']
  repositoryKey?: string
  sourceRun?: typeof agentRuns.$inferSelect
  /** Host-only; a Factory answer can read a selected repository without taking write authority. */
  readOnly?: true
  /** Host-only; the existing Factory dispatcher pins the verified candidate. */
  review?: true
  /** Host-only; background review admission retains one selected payer and model. */
  reviewRoute?: ReviewRoutePolicy
}
