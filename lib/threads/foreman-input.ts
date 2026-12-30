import { z } from 'zod'
import { threadModelChoice } from '../thread-model-choice'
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
  // Server-created, after checking the parent thread and selected message.
  reference: z.strictObject({ threadId: z.uuid(), quote: z.string().max(6_000) }).optional(),
  foremanModel: foremanModel.optional(),
  workerModel: threadModelChoice.optional(),
  machine: executionPlace.optional(),
  repositoryKey: projectRepositoryKey.optional(),
  delivery: z.enum(['pull_request', 'plan']).optional(),
})
export const factoryThreadStart = z.strictObject({
  expectedOwnerId: z.string().min(1).max(256), expectedWorkspaceId: z.uuid(),
  surface: z.literal('bot').optional(), expectedQuestionId: z.uuid().nullish(),
  expectedUnavailableDeviceId: z.uuid().optional(),
  requestId: z.uuid(), botId: z.uuid(), environmentId: z.uuid().nullish(),
  message: z.string().trim().min(1).max(10_000),
  ...foremanSettings.omit({workerModel:true,reference:true}).shape,
}).refine(input => input.surface ? (!input.delivery && !input.repositoryKey && input.foremanModel?.id.startsWith('device:')) : input.expectedQuestionId === undefined)
  .refine(input => !input.delivery || Boolean(input.repositoryKey && input.environmentId))
  .refine(input => !input.expectedUnavailableDeviceId ||
    (!input.surface && !!input.foremanModel && !input.foremanModel.id.startsWith('device:')))
export type FactoryThreadStart = z.infer<typeof factoryThreadStart>
export type ForemanSettings = z.infer<typeof foremanSettings>
export const foremanReply = z.strictObject({
  expectedOwnerId: z.string().min(1).max(256), expectedWorkspaceId: z.uuid(),
  requestId: z.uuid(), threadId: z.uuid(), expectedTurnId: z.uuid().nullable(),
  expectedLatestRunId: z.uuid().optional(), foremanModel: foremanModel.nullish(),
  workerModel: threadModelChoice.optional(),
  machine: executionPlace.optional(),
  text: z.string().trim().min(1).max(10_000),
}).refine(input => input.expectedTurnId !== null || Boolean(input.expectedLatestRunId && !input.machine))
  .refine(input => !input.workerModel || Boolean(input.expectedLatestRunId))
export type ForemanReply = z.infer<typeof foremanReply>
