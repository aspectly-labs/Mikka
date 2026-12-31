import { FactoryError, type FactoryOutcome, type FactoryStage } from './contract'
import {
  flattenBlueprintStages,
  type BlueprintGateKind,
  type BlueprintTransition,
  type FactoryBlueprint,
  type FlattenedBlueprintStage,
} from './blueprint-spec'

interface BlueprintTransitionResult {
  nextInternalStage: FactoryStage | undefined
  matchedTransition: BlueprintTransition
  /** Public diagram keys, in execution order. Changes inside a stage draw no edge. */
  transitionIds: string[]
}

function findEntryForInternalStage(entries: readonly FlattenedBlueprintStage[], internalStage: FactoryStage): FlattenedBlueprintStage | null {
  return entries.find(entry => entry.ownedInternalStages.includes(internalStage)) ?? null
}

type RouteContext = {
  outcome: FactoryOutcome
  reviewed: boolean
  needsSpec?: boolean
  repair: boolean
  directAnswer: boolean
  directDelivery: boolean
}

function matchesTransitionRule(rule: BlueprintTransition['rule'], ctx: RouteContext): boolean {
  if (!rule) return true
  if (rule.outcomeIn && !rule.outcomeIn.includes(ctx.outcome)) return false
  if (rule.outcomeNotIn && rule.outcomeNotIn.includes(ctx.outcome)) return false
  if (rule.reviewed !== undefined && rule.reviewed !== ctx.reviewed) return false
  if (rule.needsSpec !== undefined && rule.needsSpec !== ctx.needsSpec) return false
  if (rule.repair !== undefined && rule.repair !== ctx.repair) return false
  if (rule.directDelivery !== undefined && rule.directDelivery !== ctx.directDelivery) return false
  if (rule.directAnswer !== undefined && rule.directAnswer !== ctx.directAnswer) return false
  return true
}

function firstMatch(transitions: readonly BlueprintTransition[], ctx: RouteContext) {
  const next = transitions.find(t => matchesTransitionRule(t.rule, ctx))
  if (!next) throw new FactoryError('factoryTransition')
  return next
}

// Only "completed" is terminal. A scope or routing-only stage must resolve
// to a concrete worker or gate before it can be entered.
function resolveTargetInternalStage(blueprint: FactoryBlueprint, targetId: string, ctx: RouteContext): FactoryStage | undefined {
  const seen = new Set<string>()
  while (targetId !== 'completed') {
    if (seen.has(targetId)) throw new FactoryError('factoryTransition')
    seen.add(targetId)
    const scope = blueprint.scopes.find(candidate => candidate.id === targetId)
    if (scope) {
      targetId = scope.entry
      continue
    }
    const stage = blueprint.stages.find(candidate => candidate.id === targetId)
    if (!stage) throw new FactoryError('factoryTransition')
    const internal = stage.internalStage ?? stage.internalStages?.[0]
    if (internal) return internal
    targetId = firstMatch(stage.to, ctx).to
  }
  return undefined
}

/** Map an internal FactoryStage onto its owning blueprint stage id, or null if not declared. */
export function resolveBlueprintStageId(blueprint: FactoryBlueprint, internalStage: FactoryStage): string | null {
  return findEntryForInternalStage(flattenBlueprintStages(blueprint), internalStage)?.stage.id ?? null
}

/** Determine whether an internal stage requires a human gate (answer outcomes skip all human gates). */
export function stageRequiresGate(
  blueprint: FactoryBlueprint,
  internalStage: FactoryStage,
  outcome: FactoryOutcome = 'detect',
): BlueprintGateKind | null {
  if (outcome === 'answer') return null
  const entry = findEntryForInternalStage(flattenBlueprintStages(blueprint), internalStage)
  return entry?.stage.internalStage === internalStage ? entry.gate?.kind ?? null : null
}

/** Select the first matching route. Leaving a scope must also satisfy its ordered exit rules. */
export function evaluateBlueprintNextStage(
  blueprint: FactoryBlueprint,
  input: {
    currentInternalStage: FactoryStage
    outcome?: FactoryOutcome
    reviewed?: boolean
    needsSpec?: boolean
    repair?: boolean
    directAnswer?: boolean
    directDelivery?: boolean
    acceptedDelivery?: boolean
  },
): BlueprintTransitionResult {
  const outcome = input.outcome ?? 'detect'
  const ctx = {
    outcome, reviewed: input.reviewed ?? false, needsSpec: input.needsSpec,
    repair: input.repair ?? false, directAnswer: input.directAnswer ?? false,
    directDelivery: input.directDelivery ?? false,
  }
  const current = findEntryForInternalStage(flattenBlueprintStages(blueprint), input.currentInternalStage)
  if (!current) throw new FactoryError('factoryTransition')
  const matched = firstMatch(current.stage.to, ctx)

  // A handoff needs the owner's decision before publication. A change request
  // leaves it immediately.
  if (input.currentInternalStage === 'approval' && !input.acceptedDelivery && outcome !== 'answer' && !ctx.repair && current.ownedInternalStages.includes('publish')) {
    if (matched.to !== 'completed' || stageRequiresGate(blueprint, input.currentInternalStage, outcome) !== 'human_review')
      throw new FactoryError('factoryTransition')
    return { nextInternalStage: 'publish', matchedTransition: matched, transitionIds: [] }
  }
  const transitionIds = [current.stage.id + ':' + current.stage.to.indexOf(matched)]
  const scope = current.scope
  if (scope && !scope.stageIds.includes(matched.to) && scope.to.length) {
    const exit = firstMatch(scope.to, ctx)
    if (exit.to !== matched.to) throw new FactoryError('factoryTransition')
    transitionIds.push(scope.id + ':' + scope.to.indexOf(exit))
  }

  return {
    nextInternalStage: resolveTargetInternalStage(blueprint, matched.to, ctx),
    matchedTransition: matched, transitionIds,
  }
}

/** Eve interprets the request. The graph authorizes a pause or a non-worker
 * exit. A reply cannot implicitly run a worker or waive a human decision. */
export function foremanResultPath(blueprint: FactoryBlueprint, result: 'answer' | 'question') {
  const entry = blueprintEntry(blueprint)
  const node = findEntryForInternalStage(flattenBlueprintStages(blueprint), entry)
  if (!node?.stage.intake || node.stage.intake.harness !== 'eve' || entry !== 'clarify') throw new FactoryError('factoryTransition')
  const intake = blueprintStart(blueprint)
  if (result === 'question') {
    if (node.stage.intake.onMissingInput !== 'wait') throw new FactoryError('factoryTransition')
    return { intake, status: 'waiting' as const }
  }
  const next = evaluateBlueprintNextStage(blueprint, {currentInternalStage:entry, outcome:'answer',directAnswer:true})
  const path = [...intake,...next.transitionIds]
  const status = 'passed' as const
  if (!next.nextInternalStage && next.matchedTransition.to === 'completed') return { intake:path, status }
  const handoff = next.nextInternalStage
  if (handoff !== 'approval' || stageRequiresGate(blueprint, handoff, 'answer')) throw new FactoryError('factoryTransition')
  const exit = evaluateBlueprintNextStage(blueprint, {currentInternalStage:handoff, outcome:'answer',directAnswer:true})
  if (exit.nextInternalStage || exit.matchedTransition.to !== 'completed') throw new FactoryError('factoryTransition')
  return { intake:path, status, handoff:{ stage:handoff, transitionIds:[...path, ...exit.transitionIds] } }
}

type Intake = { directAnswer?:boolean; missingInformation?: readonly string[]; missingPermissions?: readonly string[]; needsSpec?: boolean; outcome?: FactoryOutcome }

export function blueprintStart(blueprint: FactoryBlueprint) {
  const scope = blueprint.scopes.find(item => item.id === blueprint.entry)
  return scope ? ['start', 'start:' + scope.id] : ['start']
}

export function blueprintEntry(blueprint:FactoryBlueprint,input:Intake={}) {
  const entry=resolveTargetInternalStage(blueprint,blueprint.entry,{
    outcome:input.outcome??'detect',needsSpec:input.needsSpec,reviewed:false,repair:false,
    directAnswer:input.directAnswer??false,directDelivery:false,
  })
  if(!entry)throw new FactoryError('factoryTransition')
  return entry
}

export function resolveBlueprintIntake(blueprint: FactoryBlueprint, input: Intake) {
  const transitionIds = blueprintStart(blueprint)
  const outcome = input.outcome ?? 'detect'
  const needsSpec = outcome !== 'answer' && Boolean(input.needsSpec)
  const entryStage = blueprintEntry(blueprint, {outcome,needsSpec,directAnswer:input.directAnswer})
  if ((input.missingInformation?.length ?? 0) > 0 || (input.missingPermissions?.length ?? 0) > 0) return { stage: entryStage, transitionIds }
  if (entryStage === 'clarify') {
    const resolved = evaluateBlueprintNextStage(blueprint, {
      currentInternalStage: entryStage,
      outcome,
      reviewed: false,
      directAnswer:input.directAnswer,
      needsSpec,
    })
    if (!resolved.nextInternalStage) throw new FactoryError('factoryTransition')
    return { stage: resolved.nextInternalStage, transitionIds: [...transitionIds, ...resolved.transitionIds] }
  }
  return { stage: entryStage, transitionIds }
}

export function resolveBlueprintInitialStage(blueprint: FactoryBlueprint, input: Intake): FactoryStage {
  return resolveBlueprintIntake(blueprint, input).stage
}
