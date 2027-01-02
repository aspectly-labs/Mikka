import { z } from 'zod'
import { visibleWorkspacePath, workspacePath } from '@mikka/protocol/coding-workspace-common'
import { foremanAutomationSourceSchema } from '@mikka/protocol/eve-foreman'
import { factoryExecutionEnvelopeSchema } from '../factory/execution-envelope'
import { threadModelChoice } from '../thread-model-choice'
import { MODEL_ROUTING_EFFORTS } from '../model-routing'
import { projectRepositoryKey, threadRepositories } from '../project-resources/contracts'
import { taskDestinationSchema } from '../task-destination'
import { taskRunSettingsSchema } from '../task-run-settings-schema'

const referencedFileSchema = z.strictObject({
  repositoryKey: projectRepositoryKey,
  path: workspacePath.refine(value => value.length > 0 && visibleWorkspacePath(value)),
})
export const referencedFilesSchema = z.array(referencedFileSchema).min(1).max(5)
  .refine(files => new Set(files.map(file => `${file.repositoryKey}::${file.path}`)).size === files.length)
export type ReferencedFile = z.infer<typeof referencedFileSchema>

// The model is the one used by the Foreman. A Worker is selected separately,
// from the active Factory's actual execution profile after triage.
export const foremanModel = z.strictObject({
  id: z.string().trim().min(1).max(1000),
  effort: z.enum(MODEL_ROUTING_EFFORTS).optional(),
})
// Server-created from a verified automation occurrence; never client-supplied.
export const foremanAutomation = z.strictObject({
  scheduleId: z.uuid(),
  occurrenceId: z.uuid(),
  source: foremanAutomationSourceSchema,
  event: z.string().min(1).max(300_000).optional(),
  codeReview: z.literal(true).optional(),
  readOnly: z.boolean().optional(),
  repositoryKey: projectRepositoryKey.optional(),
  factoryExecution: factoryExecutionEnvelopeSchema,
})
export type ForemanAutomation = z.infer<typeof foremanAutomation>
export const threadBranchAnchor = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('foreman_turn'), attemptId: z.uuid() }),
  z.strictObject({ kind: z.literal('worker_message'), messageId: z.uuid() }),
  z.strictObject({ kind: z.literal('worker_run'), runId: z.uuid() }),
])
// Server-created from an authorized source Thread transcript slice; never client-supplied.
export const foremanBranchContext = z.strictObject({
  sourceThreadId: z.uuid(),
  anchor: threadBranchAnchor,
  transcript: z.string().min(1).max(64_000),
  truncated: z.boolean(),
  entryCount: z.number().int().min(1).max(100),
})
export type ForemanBranchContext = z.infer<typeof foremanBranchContext>
export const foremanSettings = z.strictObject({
  // Server-created, after checking the parent thread and selected message.
  reference: z.strictObject({ threadId: z.uuid(), quote: z.string().max(100_000) }).optional(),
  // Server-created, after checking the source thread and selected timeline anchor.
  branchContext: foremanBranchContext.optional(),
  automation: foremanAutomation.optional(),
  foremanModel: foremanModel.optional(),
  workerModel: threadModelChoice.optional(),
  repositoryKey: projectRepositoryKey.optional(),
  repositories: threadRepositories.optional(),
  referencedFiles: referencedFilesSchema.optional(),
  delivery: z.enum(['pull_request', 'report']).optional(),
  needsSpec: z.boolean().optional(),
  // Server-authorized direct-API execution overrides (POST /api/v1/threads).
  machine: taskDestinationSchema.optional(),
  model: taskRunSettingsSchema.shape.model,
})
export const factoryThreadStart = z.strictObject({
  attachmentDraftId: z.uuid().optional(),
  expectedOwnerId: z.string().min(1).max(256), expectedWorkspaceId: z.uuid(),
  surface: z.literal('bot').optional(), expectedQuestionId: z.uuid().nullish(),
  expectedUnavailableDeviceId: z.uuid().optional(),
  requestId: z.uuid(), botId: z.uuid(), environmentId: z.uuid().nullish(),
  message: z.string().trim().min(1).max(10_000),
  repositoryKeys: z.array(projectRepositoryKey).min(1).max(100).refine(keys => new Set(keys).size === keys.length).optional(),
  ...foremanSettings.omit({repositories:true,workerModel:true,reference:true,branchContext:true,automation:true,machine:true,model:true}).shape,
}).refine(input => input.surface ? (!input.delivery && !input.needsSpec && !input.repositoryKey && !input.repositoryKeys && !input.referencedFiles) : input.expectedQuestionId === undefined)
  .refine(input => !input.repositoryKeys || !input.repositoryKey || input.repositoryKeys.includes(input.repositoryKey))
  .refine(input => !(input.delivery || input.needsSpec) || Boolean(input.repositoryKey && input.environmentId))
  .refine(input => input.delivery !== 'report' || !input.needsSpec)
  .refine(input => !input.expectedUnavailableDeviceId ||
    (!input.surface && !!input.foremanModel && !input.foremanModel.id.startsWith('device:')))
export type FactoryThreadStart = z.infer<typeof factoryThreadStart>
export type ForemanModel = z.infer<typeof foremanModel>
export type ForemanSettings = z.infer<typeof foremanSettings>
export const foremanReply = z.strictObject({
  attachmentDraftId: z.uuid().optional(),
  expectedOwnerId: z.string().min(1).max(256), expectedWorkspaceId: z.uuid(),
  requestId: z.uuid(), threadId: z.uuid(), expectedTurnId: z.uuid().nullable(),
  expectedLatestRunId: z.uuid().optional(), foremanModel: foremanModel.nullish(),
  workerModel: threadModelChoice.optional(),
  referencedFiles: referencedFilesSchema.optional(),
  text: z.string().trim().min(1).max(10_000),
}).refine(input => input.expectedTurnId !== null || Boolean(input.expectedLatestRunId))
  .refine(input => !input.workerModel || Boolean(input.expectedLatestRunId))
export type ForemanReply = z.infer<typeof foremanReply>
