import { z } from 'zod'
import { modelCredentialSource } from '../thread-model-choice'
import { AGENT_PROFILE_SKILL_ID } from './agent-profile-definition'
import { PROFILE_COLORS, PROFILE_GLYPHS, profileMarkInputSchema } from './agent-profile-mark'
import { blueprintIdentifierSchema, CORE_FACTORY_BLUEPRINT } from './blueprint-spec'
import { resolveBlueprintStageId } from './blueprint-engine'
import type { FactoryStage } from './contract'

const WORKER_HARNESSES = ['inherit', 'claude_code', 'codex', 'cursor'] as const
const WORKER_PLACES = ['inherit', 'cloud', 'device'] as const
const WORKER_CONVERSATION_MODES = ['isolated', 'persistent'] as const
type WorkerConversationMode = (typeof WORKER_CONVERSATION_MODES)[number]

const WORKER_CAPABILITY_ROLES = ['classifier', 'analyst', 'implementer', 'reviewer'] as const
export type WorkerCapabilityRole = (typeof WORKER_CAPABILITY_ROLES)[number]
const WORKER_KINDS = ['builtin', 'custom'] as const
const WORKER_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

const workerRoutingSchema = z.strictObject({
  harness: z.enum(WORKER_HARNESSES).default('inherit'),
  place: z.enum(WORKER_PLACES).default('inherit'),
  deviceId: z.uuid().optional(),
  agentId: z.uuid().optional(),
  provider: z.null().default(null),
  model: z.string().trim().min(1).max(200).nullable().default(null),
  source: modelCredentialSource.optional(),
  effort: z.enum(WORKER_EFFORTS).nullable().default(null),
})
export type WorkerRouting = z.infer<typeof workerRoutingSchema>

export const DEFAULT_WORKER_ROUTING: WorkerRouting = { harness: 'inherit', place: 'inherit', provider: null, model: null, effort: null }

function validateWorkerInvariants(
  worker: { capabilityRole?: WorkerCapabilityRole; conversationMode: WorkerConversationMode; stageIds: readonly string[]; skills: readonly string[] },
  ctx: z.RefinementCtx,
): void {
  if (worker.capabilityRole === 'reviewer' && worker.conversationMode !== 'isolated') {
    ctx.addIssue({ code: 'custom', path: ['conversationMode'], message: 'Reviewer workers must use isolated conversation mode' })
  }
  if (new Set(worker.stageIds).size !== worker.stageIds.length) {
    ctx.addIssue({ code: 'custom', path: ['stageIds'], message: 'Duplicate stage reference' })
  }
  if (new Set(worker.skills).size !== worker.skills.length) {
    ctx.addIssue({ code: 'custom', path: ['skills'], message: 'Duplicate skill reference' })
  }
}

/** The empty built-in is visible in setup but cannot dispatch. Each configured
 * device has its own Agent registration, even for identical harnesses. */
function validWorkerRouting(routing: WorkerRouting): boolean {
  if (routing.place === 'inherit') return routing.harness === 'inherit' && !routing.deviceId &&
    !routing.agentId && !routing.model && !routing.effort && !routing.source
  if (!routing.model || !routing.source || (routing.harness !== 'codex' && routing.harness !== 'claude_code' && routing.harness !== 'cursor')) return false
  if (routing.harness === 'cursor' && (routing.place !== 'device' || routing.source.kind !== 'local_cli')) return false
  if (routing.source.kind === 'local_cli' && (routing.place !== 'device' || routing.model === 'auto' || routing.model.length > 128)) return false
  return routing.place === 'cloud' ? !routing.deviceId && !routing.agentId : !!routing.deviceId && !!routing.agentId
}
export const savedWorkerRouting = workerRoutingSchema.refine(validWorkerRouting)

export const WORKER_STAGE = {
  analyst: 'spec',
  implementer: 'implement',
  classifier: 'triage',
  reviewer: 'review',
} as const satisfies Record<WorkerCapabilityRole, string>

function validateCustomWorkerMutation(
  input: {
    capabilityRole?: 'analyst' | 'implementer' | 'reviewer'
    conversationMode: WorkerConversationMode
    stageIds: readonly string[]
    skills: readonly string[]
    routing: WorkerRouting
  },
  ctx: z.RefinementCtx,
): void {
  validateWorkerInvariants(input, ctx)
  if (!validWorkerRouting(input.routing)) {
    ctx.addIssue({ code: 'custom', path: ['routing'], message: 'Choose an execution location, Agent, model and account' })
  }
  // Accept an echo of the assigned stage, never a client-supplied binding.
  // A PATCH without a role is checked against the stored Worker by the service.
  const [stage] = input.stageIds
  if (stage && (input.capabilityRole ? WORKER_STAGE[input.capabilityRole] !== stage : stage !== 'spec' && stage !== 'implement' && stage !== 'review')) {
    ctx.addIssue({ code: 'custom', path: ['stageIds'], message: 'The stage must match the Worker role' })
  }
}

export const factoryWorkerSchema = z.strictObject({
  id: z.union([blueprintIdentifierSchema, z.uuid()]),
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(600).default(''),
  kind: z.enum(WORKER_KINDS),
  capabilityRole: z.enum(WORKER_CAPABILITY_ROLES),
  stageIds: z.array(blueprintIdentifierSchema).max(16).default([]),
  conversationMode: z.enum(WORKER_CONVERSATION_MODES).default('isolated'),
  routing: workerRoutingSchema.default(DEFAULT_WORKER_ROUTING),
  instructions: z.string().max(24_000).default(''),
  skills: z.array(z.string().max(160).regex(AGENT_PROFILE_SKILL_ID)).max(12).default([]),
  enabled: z.boolean().default(true),
  version: z.number().int().positive().optional(),
  digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  icon: z.enum(PROFILE_GLYPHS).optional(),
  color: z.enum(PROFILE_COLORS).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  archivedAt: z.string().nullable().default(null),
}).superRefine(validateWorkerInvariants)
export type FactoryWorker = z.infer<typeof factoryWorkerSchema>

const workerMutationFields = {
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(600).default(''),
  conversationMode: z.enum(WORKER_CONVERSATION_MODES).default('isolated'),
  capabilityRole: z.enum(['analyst', 'implementer', 'reviewer']).default('implementer'),
  stageIds: z.array(blueprintIdentifierSchema).max(1).default([]),
  routing: workerRoutingSchema.default(DEFAULT_WORKER_ROUTING),
  instructions: z.string().max(24_000).default(''),
  skills: z.array(z.string().max(160).regex(AGENT_PROFILE_SKILL_ID)).max(12).default([]),
  enabled: z.boolean().default(true),
  mark: profileMarkInputSchema.optional(),
}

export const workerCreateInputSchema = z.strictObject({ ...workerMutationFields, requestId: z.uuid().optional() }).superRefine(validateCustomWorkerMutation)
export type WorkerCreateInput = z.infer<typeof workerCreateInputSchema>

// PATCH must preserve omission through both the route and service validation.
const customWorkerUpdate = z.strictObject({
  ...workerMutationFields,
  version: z.number().int().positive().optional(),
  conversationMode: workerMutationFields.conversationMode.removeDefault().optional(),
  capabilityRole: workerMutationFields.capabilityRole.removeDefault().optional(),
  routing: workerRoutingSchema.optional(),
  description: workerMutationFields.description.removeDefault().optional(),
  instructions: workerMutationFields.instructions.removeDefault().optional(),
  enabled: workerMutationFields.enabled.removeDefault().optional(),
  skills: workerMutationFields.skills.removeDefault().optional(),
}).superRefine((input, ctx) => validateCustomWorkerMutation({ ...input, conversationMode: input.conversationMode ?? 'isolated', routing: input.routing ?? DEFAULT_WORKER_ROUTING, skills: input.skills ?? [] }, ctx))

const stageWorkerUpdate = z.strictObject({version:z.number().int().positive(), routing:savedWorkerRouting.refine(route => route.place !== 'inherit')})
export const workerUpdateInputSchema = z.union([customWorkerUpdate,stageWorkerUpdate])
export type WorkerUpdateInput = z.infer<typeof workerUpdateInputSchema>

export const workerArchiveInputSchema = z.strictObject({ version: z.number().int().positive().optional() })

function assignedStages(workerId: string) {
  return CORE_FACTORY_BLUEPRINT.stages.filter(stage => stage.workerId === workerId).map(stage => stage.id)
}

/** Built-in stage workers matching the Core Factory work stages. */
export const BUILTIN_FACTORY_WORKERS: readonly FactoryWorker[] = Object.freeze([
  factoryWorkerSchema.parse({
    id: 'triager', name: 'Triager', description: 'Classifies requests, answers direct questions, and clarifies missing context or permissions.',
    kind: 'builtin', capabilityRole: 'classifier', stageIds: assignedStages('triager'), conversationMode: 'isolated', icon: 'stairs', color: 'teal',
  }),
  factoryWorkerSchema.parse({
    id: 'planner', name: 'Planner', description: 'Authors concrete, reviewable plans and acceptance criteria.',
    kind: 'builtin', capabilityRole: 'analyst', stageIds: assignedStages('planner'), conversationMode: 'isolated', icon: 'lines', color: 'violet',
  }),
  factoryWorkerSchema.parse({
    id: 'implementer', name: 'Implementer', description: 'Implements changes and repairs in the task workspace.',
    kind: 'builtin', capabilityRole: 'implementer', stageIds: assignedStages('implementer'), conversationMode: 'persistent', icon: 'chevrons', color: 'emerald',
  }),
  factoryWorkerSchema.parse({
    id: 'reviewer', name: 'Reviewer', description: 'Independently inspects candidates in an isolated read-only session.',
    kind: 'builtin', capabilityRole: 'reviewer', stageIds: assignedStages('reviewer'), conversationMode: 'isolated', icon: 'check', color: 'pink',
  }),
])

/** Resolve the authoritative enabled worker assigned to a blueprint or internal FactoryStage. */
export function resolveWorkerForStage(
  stage: FactoryStage | string,
  workers: readonly FactoryWorker[] = BUILTIN_FACTORY_WORKERS,
): FactoryWorker | null {
  const targetStageId = resolveBlueprintStageId(CORE_FACTORY_BLUEPRINT, stage as FactoryStage) ?? stage
  if (targetStageId === 'handoff') return null
  return workers.find(worker => worker.enabled && !worker.archivedAt && worker.stageIds.includes(targetStageId)) ?? null
}
