import { dump as dumpYaml } from 'js-yaml'
import { z } from 'zod'
import { digest } from '@/lib/agent-kit/definition'
import { FACTORY_OUTCOMES, FACTORY_STAGES, type FactoryStage } from './contract'

/** MIT Open Factory Spec v0.2.0 declarative blueprint schemas, defaults, digest, YAML, and flattener. */
export const OPEN_FACTORY_SPEC_VERSION = '0.2.0' as const
const TERMINAL_TARGET = 'completed' as const

export const blueprintIdentifierSchema = z.string().trim().min(1).max(64).regex(/^[a-z][a-z0-9_-]*$/)
const blueprintGateKindSchema = z.enum(['spec_approval', 'human_review'])
export type BlueprintGateKind = z.infer<typeof blueprintGateKindSchema>

const blueprintTransitionRuleSchema = z.strictObject({
  outcomeIn: z.array(z.enum(FACTORY_OUTCOMES)).min(1).max(FACTORY_OUTCOMES.length).optional(),
  outcomeNotIn: z.array(z.enum(FACTORY_OUTCOMES)).min(1).max(FACTORY_OUTCOMES.length).optional(),
  reviewed: z.boolean().optional(),
  needsSpec: z.boolean().optional(),
  repair: z.boolean().optional(),
  directAnswer: z.boolean().optional(),
  directDelivery: z.boolean().optional(),
})

const blueprintTransitionSchema = z.strictObject({
  to: z.union([z.literal(TERMINAL_TARGET), blueprintIdentifierSchema]),
  when: z.string().trim().min(1).max(240),
  rule: blueprintTransitionRuleSchema.optional(),
})
export type BlueprintTransition = z.infer<typeof blueprintTransitionSchema>

const blueprintStageSchema = z.strictObject({
  id: blueprintIdentifierSchema,
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(400).optional(),
  internalStage: z.enum(FACTORY_STAGES).optional(),
  internalStages: z.array(z.enum(FACTORY_STAGES)).min(1).max(4).optional(),
  workerId: blueprintIdentifierSchema.optional(),
  gate: blueprintIdentifierSchema.optional(),
  scopeId: blueprintIdentifierSchema.optional(),
  skippable: z.boolean().optional(),
  to: z.array(blueprintTransitionSchema).min(1).max(16),
})
type BlueprintStage = z.infer<typeof blueprintStageSchema>

const blueprintScopeSchema = z.strictObject({
  id: blueprintIdentifierSchema,
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(400).optional(),
  entry: blueprintIdentifierSchema,
  stageIds: z.array(blueprintIdentifierSchema).min(1).max(32),
  to: z.array(blueprintTransitionSchema).max(16).default([]),
})
type BlueprintScope = z.infer<typeof blueprintScopeSchema>

const blueprintGateSchema = z.strictObject({
  id: blueprintIdentifierSchema,
  kind: blueprintGateKindSchema,
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(400).optional(),
  stageId: blueprintIdentifierSchema,
})
type BlueprintGate = z.infer<typeof blueprintGateSchema>

function validateBlueprintTopology(
  bp: { entry: string; stages: readonly BlueprintStage[]; scopes: readonly BlueprintScope[]; gates: readonly BlueprintGate[] },
  ctx: z.RefinementCtx,
): void {
  const stageById = new Map<string, BlueprintStage>()
  const scopeIds = new Set<string>()
  const gateIds = new Set<string>()
  const addErr = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message })

  bp.stages.forEach((stage, i) => {
    if (stage.id === TERMINAL_TARGET) addErr(['stages', i, 'id'], 'Stage id cannot be reserved target "completed"')
    if (stageById.has(stage.id)) addErr(['stages', i, 'id'], `Duplicate stage id "${stage.id}"`)
    stageById.set(stage.id, stage)
    if (stage.internalStages) {
      if (new Set(stage.internalStages).size !== stage.internalStages.length) addErr(['stages', i, 'internalStages'], 'Duplicate internal stage')
      if (stage.internalStage && !stage.internalStages.includes(stage.internalStage)) addErr(['stages', i, 'internalStages'], 'internalStages must include internalStage')
    }
  })

  bp.scopes.forEach((scope, i) => {
    if (scope.id === TERMINAL_TARGET || stageById.has(scope.id) || scopeIds.has(scope.id)) addErr(['scopes', i, 'id'], `Duplicate or reserved scope id "${scope.id}"`)
    scopeIds.add(scope.id)
  })
  bp.gates.forEach((gate, i) => {
    if (gateIds.has(gate.id)) addErr(['gates', i, 'id'], `Duplicate gate id "${gate.id}"`)
    gateIds.add(gate.id)
  })

  const validTargets = new Set<string>([...stageById.keys(), ...scopeIds, TERMINAL_TARGET])
  if (!stageById.has(bp.entry) && !scopeIds.has(bp.entry)) addErr(['entry'], `Unknown entry target "${bp.entry}"`)

  const scopeMembers = new Map<string, Set<string>>()
  bp.scopes.forEach((scope, i) => {
    const members = new Set<string>()
    scope.stageIds.forEach((memberId, j) => {
      const member = stageById.get(memberId)
      if (!member || members.has(memberId) || member.scopeId !== scope.id) {
        addErr(['scopes', i, 'stageIds', j], `Invalid or mismatched scope stage "${memberId}"`)
      }
      members.add(memberId)
    })
    scopeMembers.set(scope.id, members)
    if (!members.has(scope.entry)) addErr(['scopes', i, 'entry'], `Scope entry "${scope.entry}" must be in stageIds`)
    scope.to.forEach((edge, j) => { if (!validTargets.has(edge.to)) addErr(['scopes', i, 'to', j, 'to'], `Unknown target "${edge.to}"`) })
  })

  bp.stages.forEach((stage, i) => {
    if (stage.gate && !gateIds.has(stage.gate)) addErr(['stages', i, 'gate'], `Unknown gate "${stage.gate}"`)
    if (stage.scopeId && !scopeMembers.get(stage.scopeId)?.has(stage.id)) addErr(['stages', i, 'scopeId'], `Unknown or mismatched scope "${stage.scopeId}"`)
    stage.to.forEach((edge, j) => { if (!validTargets.has(edge.to)) addErr(['stages', i, 'to', j, 'to'], `Unknown target "${edge.to}"`) })
  })

  bp.gates.forEach((gate, i) => {
    const stage = stageById.get(gate.stageId)
    if (!stage || stage.gate !== gate.id) addErr(['gates', i, 'stageId'], `Gate "${gate.id}" must reference a stage declaring it`)
  })
}

export const factoryBlueprintSchema = z.strictObject({
  specVersion: z.literal(OPEN_FACTORY_SPEC_VERSION),
  id: blueprintIdentifierSchema,
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(400).optional(),
  entry: blueprintIdentifierSchema,
  stages: z.array(blueprintStageSchema).min(1).max(32),
  scopes: z.array(blueprintScopeSchema).max(16).default([]),
  gates: z.array(blueprintGateSchema).max(16).default([]),
}).superRefine(validateBlueprintTopology)
export type FactoryBlueprint = z.infer<typeof factoryBlueprintSchema>

/** Canonical Option A v2 blueprint: work [triage -> spec -> implement -> review] -> handoff -> completed. */
export const CORE_FACTORY_BLUEPRINT: FactoryBlueprint = factoryBlueprintSchema.parse({
  specVersion: OPEN_FACTORY_SPEC_VERSION,
  id: 'core',
  name: 'Core Factory',
  description: 'Unified Warp Factory lifecycle with visited-only stage skipping and human gates.',
  entry: 'work',
  stages: [
    {
      id: 'triage', name: 'Triage', description: 'Clarify missing information or permissions, or answer straightforward questions directly.',
      internalStage: 'clarify', scopeId: 'work', workerId: 'triager', skippable: true,
      to: [
        { to: 'completed', when: 'Question answered directly without code changes', rule: { outcomeIn: ['answer'], directAnswer: true } },
        { to: 'implement', when: 'Answer outcome skips planning', rule: { outcomeIn: ['answer'] } },
        { to: 'implement', when: 'Direct request needs no plan', rule: { outcomeNotIn: ['answer'], needsSpec: false } },
        { to: 'spec', when: 'Engineering work requires a plan' },
      ],
    },
    {
      id: 'spec', name: 'Plan', description: 'Author a concrete plan and acceptance criteria.',
      internalStage: 'spec', scopeId: 'work', workerId: 'planner', gate: 'spec_approval', skippable: true,
      to: [
        { to: 'implement', when: 'Answer outcome skips specification approval', rule: { outcomeIn: ['answer'] } },
        { to: 'implement', when: 'Specification approved and ready to implement' },
      ],
    },
    {
      id: 'implement', name: 'Implement', description: 'Execute the requested change or produce the answer.',
      internalStage: 'execute', scopeId: 'work', workerId: 'implementer',
      to: [
        { to: 'completed', when: 'Answer outcome completes directly without review or handoff', rule: { outcomeIn: ['answer'] } },
        { to: 'completed', when: 'A direct thread delivered its result without an approval request', rule: { outcomeIn: ['deliverable'], directDelivery: true } },
        { to: 'handoff', when: 'Repair after an earlier independent review goes straight to handoff', rule: { outcomeNotIn: ['answer'], reviewed: true } },
        { to: 'review', when: 'Candidate ready for independent review', rule: { outcomeNotIn: ['answer'], reviewed: false } },
      ],
    },
    {
      id: 'review', name: 'Review', description: 'Independently verify acceptance criteria on the immutable candidate.',
      internalStage: 'review', scopeId: 'work', workerId: 'reviewer', skippable: true,
      to: [
        { to: 'completed', when: 'Answer outcome terminates without handoff', rule: { outcomeIn: ['answer'] } },
        { to: 'implement', when: 'Independent review found issues requiring repair', rule: { repair: true } },
        { to: 'handoff', when: 'Independent review completed and ready for human handoff' },
      ],
    },
    {
      id: 'handoff', name: 'Handoff', description: 'Human review, approval, and publication or acceptance of the candidate.',
      internalStage: 'approval', internalStages: ['approval', 'publish', 'monitor'], gate: 'human_review', skippable: true,
      to: [
        { to: 'completed', when: 'Answer outcome skips human handoff', rule: { outcomeIn: ['answer'] } },
        { to: 'completed', when: 'Human approved and changes published or accepted' },
      ],
    },
  ],
  scopes: [{
    id: 'work', name: 'Work', description: 'Iterative triage, planning, implementation, and independent review loop.',
    entry: 'triage', stageIds: ['triage', 'spec', 'implement', 'review'],
    to: [
      { to: 'completed', when: 'Question answered directly without human handoff', rule: { outcomeIn: ['answer'] } },
      { to: 'completed', when: 'A direct thread delivered its result without an approval request', rule: { outcomeIn: ['deliverable'], directDelivery: true } },
      { to: 'handoff', when: 'Work scope completed with a candidate for human review' },
    ],
  }],
  gates: [
    { id: 'spec_approval', kind: 'spec_approval', name: 'Spec approval', description: 'Human approval required before implementation starts.', stageId: 'spec' },
    { id: 'human_review', kind: 'human_review', name: 'Human review', description: 'Human review and approval required before publication or merge.', stageId: 'handoff' },
  ],
})

/** Compatibility projection for historical flowVersion 1 tasks (with explicit verify and publish stages). */
export const LEGACY_V1_FACTORY_BLUEPRINT: FactoryBlueprint = factoryBlueprintSchema.parse({
  specVersion: OPEN_FACTORY_SPEC_VERSION,
  id: 'legacy-v1',
  name: 'Legacy Factory (v1)',
  description: 'Compatibility blueprint for flowVersion 1 tasks retaining explicit verify and publish stages.',
  entry: 'triage',
  stages: [
    {
      id: 'triage', name: 'Triage', internalStage: 'clarify', workerId: 'triager', skippable: true,
      to: [
        { to: 'implement', when: 'Answer outcome skips specification', rule: { outcomeIn: ['answer'] } },
        { to: 'implement', when: 'Direct request needs no specification', rule: { needsSpec: false } },
        { to: 'spec', when: 'Proceed to specification' },
      ],
    },
    { id: 'spec', name: 'Spec', internalStage: 'spec', workerId: 'planner', skippable: true, to: [{ to: 'implement', when: 'Proceed to implementation' }] },
    { id: 'implement', name: 'Implement', internalStage: 'execute', workerId: 'implementer', to: [{ to: 'completed', when: 'Answer outcome completes directly', rule: { outcomeIn: ['answer'] } }, { to: 'review', when: 'Candidate ready for review' }] },
    { id: 'review', name: 'Review', internalStage: 'review', workerId: 'reviewer', to: [{ to: 'completed', when: 'Answer outcome terminates', rule: { outcomeIn: ['answer'] } }, { to: 'verify', when: 'Proceed to verification' }] },
    { id: 'verify', name: 'Verify', internalStage: 'verify', workerId: 'reviewer', to: [{ to: 'completed', when: 'Answer outcome terminates', rule: { outcomeIn: ['answer'] } }, { to: 'handoff', when: 'Verification passed and ready for approval' }] },
    { id: 'handoff', name: 'Handoff', internalStage: 'approval', gate: 'human_review', to: [{ to: 'completed', when: 'Answer outcome terminates', rule: { outcomeIn: ['answer'] } }, { to: 'publish', when: 'Human approval granted' }] },
    { id: 'publish', name: 'Publish', internalStage: 'publish', internalStages: ['publish', 'monitor'], to: [{ to: 'completed', when: 'Publication completed' }] },
  ],
  scopes: [],
  gates: [{ id: 'human_review', kind: 'human_review', name: 'Human review', description: 'Human approval required before publication.', stageId: 'handoff' }],
})

export function blueprintDigest(bp: FactoryBlueprint): string {
  return digest(bp)
}

export function blueprintToYaml(bp: FactoryBlueprint): string {
  return dumpYaml(bp, { noRefs: true, lineWidth: 100, sortKeys: false })
}

export interface FlattenedBlueprintStage {
  stage: BlueprintStage
  scope: BlueprintScope | null
  gate: BlueprintGate | null
  ownedInternalStages: readonly FactoryStage[]
}

/** Expand a blueprint's stages in deterministic execution order with resolved scope and gate metadata. */
export function flattenBlueprintStages(bp: FactoryBlueprint): FlattenedBlueprintStage[] {
  const scopeById = new Map(bp.scopes.map(scope => [scope.id, scope]))
  const gateById = new Map(bp.gates.map(gate => [gate.id, gate]))
  return bp.stages.map(stage => ({
    stage,
    scope: stage.scopeId ? (scopeById.get(stage.scopeId) ?? null) : null,
    gate: stage.gate ? (gateById.get(stage.gate) ?? null) : null,
    ownedInternalStages: stage.internalStages ?? (stage.internalStage ? [stage.internalStage] : []),
  }))
}
