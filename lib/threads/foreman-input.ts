import { z } from 'zod'
import { MODEL_ROUTING_EFFORTS } from '../model-routing'
import { projectRepositoryKey } from '../project-resources/contracts'

// The model is the one used by the Foreman. A Worker is selected separately,
// from the active Factory's actual execution profile after triage.
export const foremanModel = z.strictObject({
  id: z.string().trim().min(1).max(1000),
  effort: z.enum(MODEL_ROUTING_EFFORTS).optional(),
})
const executionPlace = z.discriminatedUnion('kind', [
  z.strictObject({ kind:z.literal('cloud') }),
  z.strictObject({ kind:z.literal('device'), deviceId:z.uuid() }),
])
export const foremanSettings = z.strictObject({
  foremanModel: foremanModel.optional(),
  machine: executionPlace.optional(),
  repositoryKey: projectRepositoryKey.optional(),
  delivery: z.enum(['pull_request', 'plan']).optional(),
})
export const factoryThreadStart = z.strictObject({
  expectedOwnerId: z.string().min(1).max(256), expectedWorkspaceId: z.uuid(),
  surface: z.literal('bot').optional(),
  requestId: z.uuid(), botId: z.uuid(), environmentId: z.uuid().nullish(),
  message: z.string().trim().min(1).max(10_000),
  ...foremanSettings.shape,
}).refine(input => !input.surface || (!input.delivery && !input.repositoryKey && input.foremanModel?.id.startsWith('device:')))
  .refine(input => !input.delivery || Boolean(input.repositoryKey && input.environmentId))
export type FactoryThreadStart = z.infer<typeof factoryThreadStart>
export type ForemanSettings = z.infer<typeof foremanSettings>
export const foremanReply = z.strictObject({
  expectedOwnerId: z.string().min(1).max(256), expectedWorkspaceId: z.uuid(),
  requestId: z.uuid(), threadId: z.uuid(), expectedTurnId: z.uuid(),
  expectedLatestRunId: z.uuid().optional(), foremanModel: foremanModel.nullish(),
  machine: executionPlace.optional(),
  text: z.string().trim().min(1).max(10_000),
})
export type ForemanReply = z.infer<typeof foremanReply>
