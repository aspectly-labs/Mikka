import { factoryFlowVersion, type FactoryOutcome, type FactoryStage } from './contract'
import {
  CORE_FACTORY_BLUEPRINT,
  LEGACY_V1_FACTORY_BLUEPRINT,
  flattenBlueprintStages,
  type BlueprintGateKind,
  type BlueprintTransition,
  type FactoryBlueprint,
  type FlattenedBlueprintStage,
} from './blueprint-spec'

interface BlueprintTransitionResult {
  nextInternalStage: FactoryStage | undefined
  matchedTransition: BlueprintTransition | null
  requiredGate: BlueprintGateKind | null
}

/** Select the authoritative blueprint for a task from its frozen route metadata. */
export function resolveTaskBlueprint(task: { route?: unknown }): FactoryBlueprint {
  if (factoryFlowVersion(task) === 2) return CORE_FACTORY_BLUEPRINT
  if (task.route && typeof task.route === 'object' && 'blueprintId' in task.route && task.route.blueprintId === CORE_FACTORY_BLUEPRINT.id) {
    return CORE_FACTORY_BLUEPRINT
  }
  return LEGACY_V1_FACTORY_BLUEPRINT
}

function findEntryForInternalStage(entries: readonly FlattenedBlueprintStage[], internalStage: FactoryStage): FlattenedBlueprintStage | null {
  return entries.find(entry => entry.ownedInternalStages.includes(internalStage)) ?? null
}

function matchesTransitionRule(
  rule: BlueprintTransition['rule'],
  ctx: { outcome: FactoryOutcome; reviewed: boolean; needsSpec?: boolean; repair: boolean; directAnswer: boolean; directDelivery: boolean },
): boolean {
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

function resolveTargetInternalStage(blueprint: FactoryBlueprint, targetId: string, depth = 0): FactoryStage | undefined {
  if (targetId === 'completed' || depth > 8) return undefined
  const scope = blueprint.scopes.find(candidate => candidate.id === targetId)
  if (scope) return resolveTargetInternalStage(blueprint, scope.entry, depth + 1)
  const stage = blueprint.stages.find(candidate => candidate.id === targetId)
  if (!stage) return undefined
  if (stage.internalStage) return stage.internalStage
  const next = stage.to[0]?.to
  return next ? resolveTargetInternalStage(blueprint, next, depth + 1) : undefined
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
  return findEntryForInternalStage(flattenBlueprintStages(blueprint), internalStage)?.gate?.kind ?? null
}

/** Evaluate ordered transitions declared by a blueprint with 100% parity across v1, v2, and answer outcomes. */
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
  },
): BlueprintTransitionResult {
  const outcome = input.outcome ?? 'detect'
  const reviewed = input.reviewed ?? false
  const repair = input.repair ?? false
  const directAnswer = input.directAnswer ?? false
  const current = findEntryForInternalStage(flattenBlueprintStages(blueprint), input.currentInternalStage)
  if (!current) return { nextInternalStage: undefined, matchedTransition: null, requiredGate: null }

  const requiredGate = stageRequiresGate(blueprint, input.currentInternalStage, outcome)
  const matched = current.stage.to.find(t =>
    matchesTransitionRule(t.rule, { outcome, reviewed, needsSpec: input.needsSpec, repair, directAnswer, directDelivery: input.directDelivery === true }),
  ) ?? null

  // Answer short-circuits bypass multi-step internal progression (e.g. handoff approval -> publish).
  if (outcome === 'answer' && matched) {
    return { nextInternalStage: resolveTargetInternalStage(blueprint, matched.to), matchedTransition: matched, requiredGate }
  }

  // Advance inside multi-step internal progression (e.g. handoff: approval -> publish), keeping publish terminal.
  const subIndex = current.ownedInternalStages.indexOf(input.currentInternalStage)
  if (input.currentInternalStage !== 'publish' && subIndex >= 0 && subIndex + 1 < current.ownedInternalStages.length) {
    return { nextInternalStage: current.ownedInternalStages[subIndex + 1], matchedTransition: matched, requiredGate }
  }

  return {
    nextInternalStage: matched ? resolveTargetInternalStage(blueprint, matched.to) : undefined,
    matchedTransition: matched,
    requiredGate,
  }
}

/** Resolve the initial internal FactoryStage from the blueprint's entry point (matching `routeStage` semantics). */
export function resolveBlueprintInitialStage(
  blueprint: FactoryBlueprint,
  input: { missingInformation?: readonly string[]; missingPermissions?: readonly string[]; needsSpec?: boolean; outcome?: FactoryOutcome },
): FactoryStage {
  const entryStage = resolveTargetInternalStage(blueprint, blueprint.entry) ?? 'clarify'
  if ((input.missingInformation?.length ?? 0) > 0 || (input.missingPermissions?.length ?? 0) > 0) return entryStage
  const outcome = input.outcome ?? 'detect'
  if (entryStage === 'clarify') {
    const resolved = evaluateBlueprintNextStage(blueprint, {
      currentInternalStage: 'clarify',
      outcome,
      reviewed: false,
      needsSpec: outcome === 'answer' ? false : Boolean(input.needsSpec),
    })
    if (resolved.nextInternalStage) return resolved.nextInternalStage
  }
  return entryStage
}
