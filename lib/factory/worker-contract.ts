import { z } from 'zod'
import { modelCredentialSource } from '../thread-model-choice'
import { AGENT_PROFILE_SKILL_ID } from './agent-profile-definition'
import { PROFILE_COLORS, PROFILE_GLYPHS, profileMarkInputSchema } from './agent-profile-mark'
import { blueprintIdentifierSchema, CORE_FACTORY_BLUEPRINT } from './blueprint-spec'
import { resolveBlueprintStageId } from './blueprint-engine'
import { FactoryError, type FactoryStage } from './contract'
import { resolveExecutionRoute, type ExecutionRoute } from './execution-route'

/**
 * Unified Factory Worker domain contract bridging Agent Profiles, Eve Factory's
 * 4 capability roles, and the #3081 place x harness/provider execution matrix.
 * Fail-closed: `eve_factory` / provider routes are cloud-only and `reviewer` is always `isolated`.
 */
const WORKER_HARNESSES = ['inherit', 'claude_code', 'codex', 'eve_factory'] as const
const WORKER_PLACES = ['inherit', 'cloud', 'device'] as const
const WORKER_CONVERSATION_MODES = ['isolated', 'persistent'] as const
type WorkerConversationMode = (typeof WORKER_CONVERSATION_MODES)[number]

const WORKER_CAPABILITY_ROLES = ['classifier', 'analyst', 'implementer', 'reviewer'] as const
export type WorkerCapabilityRole = (typeof WORKER_CAPABILITY_ROLES)[number]
const WORKER_KINDS = ['builtin', 'custom'] as const
const WORKER_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

const providerIdSchema = z.string().trim().min(1).max(128).regex(/^[a-z0-9][a-z0-9_.:/-]*$/i)

const workerRoutingSchema = z.strictObject({
  harness: z.enum(WORKER_HARNESSES).default('inherit'),
  place: z.enum(WORKER_PLACES).default('inherit'),
  provider: providerIdSchema.nullable().default(null),
  model: z.string().trim().min(1).max(200).nullable().default(null),
  source: modelCredentialSource.optional(),
  effort: z.enum(WORKER_EFFORTS).nullable().default(null),
}).superRefine((routing, ctx) => {
  if (routing.harness === 'eve_factory' && routing.place === 'device') {
    ctx.addIssue({ code: 'custom', path: ['place'], message: 'eve_factory workers execute on cloud only and cannot target a local device' })
  }
  if (routing.provider !== null && routing.place === 'device') {
    ctx.addIssue({ code: 'custom', path: ['place'], message: 'Provider routes execute on cloud only and cannot target a local device' })
  }
  if (routing.provider !== null && (routing.harness === 'claude_code' || routing.harness === 'codex')) {
    ctx.addIssue({ code: 'custom', path: ['provider'], message: 'Native CLI harnesses cannot combine with an eve_factory provider' })
  }
})
export type WorkerRouting = z.infer<typeof workerRoutingSchema>

export const DEFAULT_WORKER_ROUTING: WorkerRouting = { harness: 'inherit', place: 'inherit', provider: null, model: null, effort: null }

function validateWorkerInvariants(
  worker: { capabilityRole: WorkerCapabilityRole; conversationMode: WorkerConversationMode; stageIds: readonly string[]; skills: readonly string[] },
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

/** A Worker selects a model within the task's execution boundary. The machine,
 * owner, repository and credentials stay with the authorized request. */
export function validWorkerRouting(routing: WorkerRouting): boolean {
  if (routing.place !== 'inherit' || routing.provider !== null) return false
  if (routing.harness === 'inherit') return routing.model === null && routing.effort === null && routing.source === undefined
  return (routing.harness === 'codex' || routing.harness === 'claude_code') && routing.model !== null && !!routing.source
}
export const savedWorkerRouting = workerRoutingSchema.refine(validWorkerRouting)

function validateCustomWorkerMutation(
  input: {
    capabilityRole: WorkerCapabilityRole
    conversationMode: WorkerConversationMode
    stageIds: readonly string[]
    skills: readonly string[]
    routing: WorkerRouting
  },
  ctx: z.RefinementCtx,
): void {
  validateWorkerInvariants(input, ctx)
  const { routing } = input
  if (!validWorkerRouting(routing)) {
    ctx.addIssue({ code: 'custom', path: ['routing'], message: 'Choose an available harness, model and account or inherit the task model' })
  }
  if (input.conversationMode !== 'isolated') {
    ctx.addIssue({ code: 'custom', path: ['conversationMode'], message: 'Custom workers use isolated conversation mode' })
  }
  if (input.capabilityRole !== 'implementer') {
    ctx.addIssue({ code: 'custom', path: ['capabilityRole'], message: 'Custom workers persist content-only implementer profiles' })
  }
  if (input.stageIds.length > 0 && !(input.stageIds.length === 1 && input.stageIds[0] === 'implement')) {
    ctx.addIssue({ code: 'custom', path: ['stageIds'], message: 'Custom workers cannot persist custom stage bindings' })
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
  capabilityRole: z.enum(WORKER_CAPABILITY_ROLES).default('implementer'),
  stageIds: z.array(blueprintIdentifierSchema).max(16).default([]),
  conversationMode: z.enum(WORKER_CONVERSATION_MODES).default('isolated'),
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
  routing: workerRoutingSchema.optional(),
  description: workerMutationFields.description.removeDefault().optional(),
  instructions: workerMutationFields.instructions.removeDefault().optional(),
  enabled: workerMutationFields.enabled.removeDefault().optional(),
  skills: workerMutationFields.skills.removeDefault().optional(),
}).superRefine((input, ctx) => validateCustomWorkerMutation({ ...input, routing: input.routing ?? DEFAULT_WORKER_ROUTING, skills: input.skills ?? [] }, ctx))

const stageWorkerUpdate = z.strictObject({version:z.number().int().positive(), routing:savedWorkerRouting})
export const workerUpdateInputSchema = z.union([customWorkerUpdate,stageWorkerUpdate])
export type WorkerUpdateInput = z.infer<typeof workerUpdateInputSchema>

export const workerArchiveInputSchema = z.strictObject({ version: z.number().int().positive().optional() })

function assignedStages(workerId: string) {
  return CORE_FACTORY_BLUEPRINT.stages.filter(stage => stage.workerId === workerId).map(stage => stage.id)
}

/** Built-in stage workers matching the Core Factory work stages and Eve capability roles. */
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
    id: 'implementer', name: 'Implementer', description: 'Implements changes and repairs in the task workspace. Eve opens an isolated session for each attempt.',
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

/** Resolve a worker's routing against task defaults via the #3081 `resolveExecutionRoute` matrix. */
export function resolveWorkerExecutionRoute(
  worker: Pick<FactoryWorker, 'routing'>,
  defaults: { place: 'cloud' | 'device'; harness?: string | null; provider?: string | null },
): ExecutionRoute {
  const { routing } = worker
  const effectivePlace = routing.place === 'inherit' ? defaults.place : routing.place
  if (routing.harness === 'eve_factory') {
    if (effectivePlace !== 'cloud') throw new FactoryError('factoryRouteUnavailable')
    return resolveExecutionRoute({ place: 'cloud', provider: routing.provider ?? defaults.provider })
  }
  if (routing.harness === 'claude_code' || routing.harness === 'codex') {
    return resolveExecutionRoute({ place: effectivePlace, harness: routing.harness })
  }
  if (routing.provider) {
    return resolveExecutionRoute({ place: effectivePlace, provider: routing.provider })
  }
  return resolveExecutionRoute({ place: effectivePlace, harness: defaults.harness, provider: defaults.provider })
}
