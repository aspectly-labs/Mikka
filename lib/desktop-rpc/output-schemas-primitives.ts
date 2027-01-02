import { z } from 'zod'
import { runFailureSchema } from '@mikka/protocol/run-failure'
import { MACHINE_SIZES, type MachineSize } from '@/lib/cloud-computer/machine-pricing'
import { userWorkStatusSchema } from '@/lib/user-work-status'

export const object = z.strictObject
export const uuid = z.uuid()
export const count = z.number().int().nonnegative()
export const isoDateTime = z.iso.datetime()
export const isoDateTimeOffset = z.iso.datetime({ offset: true })
export const machineSize = z.enum(Object.keys(MACHINE_SIZES) as [MachineSize, ...MachineSize[]])

export const actionErrorParams = z.record(z.string(), z.union([z.string(), z.number()]))

const presenceProofOutput = object({
  token: z.string().min(1),
  expiresAt: z.number().int().nonnegative(),
})

export const listLiveReadOutput = object({
  ownerId: z.string().min(1),
  workspaceId: uuid.nullable(),
  deadline: object({ at: isoDateTimeOffset, afterMs: z.number().nonnegative() }).optional(),
  revisions: z.record(z.string(), z.number().int().nonnegative()).optional(),
  presence: presenceProofOutput.nullable().optional(),
})

const factoryPublicStage = z.enum(['triage', 'spec', 'implement', 'review', 'handoff', 'completed', 'cancelled'])
const factoryNeedsYou = object({
  kind: z.enum(['spec_review', 'question', 'pr_review', 'blocked', 'failed']),
  since: isoDateTimeOffset,
  runId: uuid.optional(),
})
const factoryCompletion = z.enum(['merged', 'accepted', 'answered', 'delivered'])

export const threadFactoryFlowOutput = object({
  stage: factoryPublicStage,
  stages: z.array(factoryPublicStage),
  completion: factoryCompletion.optional(),
  workStatus: userWorkStatusSchema,
  needsYou: factoryNeedsYou.optional(),
})

const { providerMessage: _providerMessage, causes: _causes, ...compactRunFailureShape } = runFailureSchema.shape
export const compactRunFailureOutput = object(compactRunFailureShape)

const secretHttpRule = object({
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']),
  path: z.string().min(1).max(2048),
  match: z.enum(['exact', 'prefix']),
})
const secretHttpPolicyOutput = object({
  origin: z.string().max(2048),
  header: z.enum(['authorization', 'x-api-key', 'api-key', 'x-goog-api-key']),
  prefix: z.string().max(64),
  rules: z.array(secretHttpRule).min(1).max(32),
})
export const secretDeliveryOutput = z.union([
  object({ mode: z.literal('protected'), http: secretHttpPolicyOutput.optional() }),
  object({ mode: z.literal('direct'), exposeToAgent: z.literal(true), approvedBy: z.string().min(1).max(256), approvedAt: isoDateTime }),
])
