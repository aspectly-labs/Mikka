import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import {
  evaluateBlueprintNextStage,
  resolveBlueprintInitialStage,
  resolveBlueprintStageId,
  resolveTaskBlueprint,
  stageRequiresGate,
} from './blueprint-engine'
import { CORE_FACTORY_BLUEPRINT, factoryBlueprintSchema, LEGACY_V1_FACTORY_BLUEPRINT } from './blueprint-spec'
import {
  FACTORY_OUTCOMES,
  FACTORY_STAGES,
  nextStageForOutcome,
  routeStage,
  type FactoryStage,
} from './contract'
import { factoryNextStage, factoryRepairStage } from './flow'

test('resolveTaskBlueprint selects core for flowVersion 2 or explicit blueprintId and legacy-v1 otherwise', () => {
  assert.equal(resolveTaskBlueprint({}).id, LEGACY_V1_FACTORY_BLUEPRINT.id)
  assert.equal(resolveTaskBlueprint({ route: { flowVersion: 1 } }).id, LEGACY_V1_FACTORY_BLUEPRINT.id)
  assert.equal(resolveTaskBlueprint({ route: { flowVersion: 2 } }).id, CORE_FACTORY_BLUEPRINT.id)
  assert.equal(resolveTaskBlueprint({ route: { blueprintId: 'core' } }).id, CORE_FACTORY_BLUEPRINT.id)
})

test('evaluateBlueprintNextStage achieves 100% parity with nextStageForOutcome across v1, v2, and answer outcomes, plus directAnswer and repair transitions', () => {
  for (const flowVersion of [1, 2] as const) {
    const bp = flowVersion === 2 ? CORE_FACTORY_BLUEPRINT : LEGACY_V1_FACTORY_BLUEPRINT
    const stages: readonly FactoryStage[] = flowVersion === 2
      ? FACTORY_STAGES.filter(stage => stage !== 'verify')
      : FACTORY_STAGES

    for (const outcome of FACTORY_OUTCOMES) {
      for (const reviewed of [false, true]) {
        for (const stage of stages) {
          const expected = nextStageForOutcome(stage, { flowVersion, outcome, reviewed })
          const evaluated = evaluateBlueprintNextStage(bp, {
            currentInternalStage: stage,
            outcome,
            reviewed,
          })
          assert.equal(
            evaluated.nextInternalStage,
            expected,
            `mismatch for flowVersion=${flowVersion} outcome=${outcome} reviewed=${reviewed} stage=${stage}`,
          )
        }
      }
    }
  }

  // Explicit directAnswer=true routes pure Q&A directly from triage -> completed regardless of needsSpec.
  for (const needsSpec of [undefined, false, true] as const) {
    const direct = evaluateBlueprintNextStage(CORE_FACTORY_BLUEPRINT, {
      currentInternalStage: 'clarify',
      outcome: 'answer',
      directAnswer: true,
      needsSpec,
    })
    assert.equal(direct.nextInternalStage, undefined)
    assert.equal(direct.matchedTransition?.to, 'completed')
  }

  // Without directAnswer=true, answer outcomes skip planning straight to execute regardless of needsSpec.
  for (const needsSpec of [undefined, false, true] as const) {
    assert.equal(
      evaluateBlueprintNextStage(CORE_FACTORY_BLUEPRINT, {
        currentInternalStage: 'clarify',
        outcome: 'answer',
        directAnswer: false,
        needsSpec,
      }).nextInternalStage,
      'execute',
    )
  }

  // Non-answer outcomes never short-circuit to completed even if directAnswer is set, and honor needsSpec.
  assert.equal(
    evaluateBlueprintNextStage(CORE_FACTORY_BLUEPRINT, {
      currentInternalStage: 'clarify',
      outcome: 'pull_request',
      directAnswer: true,
      needsSpec: false,
    }).nextInternalStage,
    'execute',
  )
  assert.equal(
    evaluateBlueprintNextStage(CORE_FACTORY_BLUEPRINT, {
      currentInternalStage: 'clarify',
      outcome: 'pull_request',
      directAnswer: true,
      needsSpec: true,
    }).nextInternalStage,
    'spec',
  )

  // Review rework routes back to implement for non-answer outcomes, never for answer outcomes.
  assert.equal(
    evaluateBlueprintNextStage(CORE_FACTORY_BLUEPRINT, {
      currentInternalStage: 'review',
      outcome: 'pull_request',
      repair: true,
    }).nextInternalStage,
    'execute',
  )
  assert.equal(
    evaluateBlueprintNextStage(CORE_FACTORY_BLUEPRINT, {
      currentInternalStage: 'review',
      outcome: 'answer',
      repair: true,
    }).nextInternalStage,
    undefined,
  )
})

test('only a direct thread delivery can bypass review, including after an earlier repair', () => {
  for (const reviewed of [false, true]) {
    const rule = { currentInternalStage: 'execute', outcome: 'deliverable', reviewed } as const
    const delivered = evaluateBlueprintNextStage(CORE_FACTORY_BLUEPRINT, { ...rule, directDelivery: true })
    assert.equal(delivered.nextInternalStage, undefined)
    assert.equal(delivered.matchedTransition?.to, 'completed')
    assert.equal(evaluateBlueprintNextStage(CORE_FACTORY_BLUEPRINT, rule).nextInternalStage, reviewed ? 'approval' : 'review')
    assert.equal(evaluateBlueprintNextStage(CORE_FACTORY_BLUEPRINT, { ...rule, directDelivery: true, outcome: 'pull_request' }).nextInternalStage, reviewed ? 'approval' : 'review')
  }
  const stage = 'review' as const
  assert.equal(factoryRepairStage({ stage, route: { flowVersion: 2, outcome: 'pull_request' } as never }), 'execute')
  assert.throws(() => factoryRepairStage({ stage, route: { flowVersion: 2, outcome: 'answer' } as never }))
})

test('stageRequiresGate enforces spec_approval and human_review across handoff stages and skips gates for answer outcomes', () => {
  assert.equal(stageRequiresGate(CORE_FACTORY_BLUEPRINT, 'spec', 'pull_request'), 'spec_approval')
  assert.equal(stageRequiresGate(CORE_FACTORY_BLUEPRINT, 'approval', 'pull_request'), 'human_review')
  assert.equal(stageRequiresGate(CORE_FACTORY_BLUEPRINT, 'publish', 'pull_request'), 'human_review')
  assert.equal(stageRequiresGate(CORE_FACTORY_BLUEPRINT, 'monitor', 'pull_request'), 'human_review')
  assert.equal(stageRequiresGate(CORE_FACTORY_BLUEPRINT, 'execute', 'pull_request'), null)
  assert.equal(stageRequiresGate(CORE_FACTORY_BLUEPRINT, 'review', 'pull_request'), null)

  // Answer outcomes skip all human gates.
  assert.equal(stageRequiresGate(CORE_FACTORY_BLUEPRINT, 'spec', 'answer'), null)
  assert.equal(stageRequiresGate(CORE_FACTORY_BLUEPRINT, 'approval', 'answer'), null)
  assert.equal(stageRequiresGate(CORE_FACTORY_BLUEPRINT, 'publish', 'answer'), null)
  assert.equal(stageRequiresGate(CORE_FACTORY_BLUEPRINT, 'monitor', 'answer'), null)

  // Legacy v1 has human_review on approval but no spec_approval gate.
  assert.equal(stageRequiresGate(LEGACY_V1_FACTORY_BLUEPRINT, 'spec', 'detect'), null)
  assert.equal(stageRequiresGate(LEGACY_V1_FACTORY_BLUEPRINT, 'approval', 'detect'), 'human_review')
})

test('only an explicit completion is terminal, even for conditional routing stages', () => {
  const blueprint = factoryBlueprintSchema.parse({
    ...CORE_FACTORY_BLUEPRINT,
    entry: 'router',
    stages: [...CORE_FACTORY_BLUEPRINT.stages, { id: 'router', name: 'Router', to: [
      { to: 'router', when: 'cycle', rule: { outcomeIn: ['detect'] } },
      { to: 'implement', when: 'answer', rule: { outcomeIn: ['answer'] } },
      { to: 'completed', when: 'completion is not a valid entry', rule: { outcomeIn: ['deliverable'] } },
    ] }],
  })
  const invalid = { name: 'FactoryError', code: 'factoryTransition' }
  assert.equal(resolveBlueprintInitialStage(blueprint, { outcome: 'answer' }), 'execute')
  for (const outcome of ['pull_request', 'detect', 'deliverable'] as const) {
    assert.throws(() => resolveBlueprintInitialStage(blueprint, { outcome }), invalid)
  }
  assert.throws(() => evaluateBlueprintNextStage(blueprint, { currentInternalStage: 'verify' }), invalid)
  const incomplete = structuredClone(CORE_FACTORY_BLUEPRINT)
  incomplete.stages.find(stage => stage.id === 'review')!.to.pop()
  assert.throws(() => evaluateBlueprintNextStage(incomplete, { currentInternalStage: 'review' }), invalid)
  assert.equal(evaluateBlueprintNextStage(incomplete, { currentInternalStage: 'review', repair: true }).nextInternalStage, 'execute')
})

test('resolveBlueprintInitialStage matches routeStage across missing inputs, needsSpec, and answer outcomes', () => {
  const cases = [
    { missingInformation: [], missingPermissions: [], needsSpec: false, outcome: 'detect' as const },
    { missingInformation: [], missingPermissions: [], needsSpec: true, outcome: 'pull_request' as const },
    { missingInformation: [], missingPermissions: [], needsSpec: true, outcome: 'answer' as const },
    { missingInformation: ['Need repo'], missingPermissions: [], needsSpec: true, outcome: 'answer' as const },
    { missingInformation: [], missingPermissions: ['Write scope'], needsSpec: false, outcome: 'pull_request' as const },
  ]
  for (const bp of [CORE_FACTORY_BLUEPRINT, LEGACY_V1_FACTORY_BLUEPRINT]) {
    for (const input of cases) {
      assert.equal(resolveBlueprintInitialStage(bp, input), routeStage(input))
    }
  }
})

test('resolveBlueprintStageId maps internal stages onto core diagram stage IDs', () => {
  assert.equal(resolveBlueprintStageId(CORE_FACTORY_BLUEPRINT, 'clarify'), 'triage')
  assert.equal(resolveBlueprintStageId(CORE_FACTORY_BLUEPRINT, 'spec'), 'spec')
  assert.equal(resolveBlueprintStageId(CORE_FACTORY_BLUEPRINT, 'execute'), 'implement')
  assert.equal(resolveBlueprintStageId(CORE_FACTORY_BLUEPRINT, 'review'), 'review')
  assert.equal(resolveBlueprintStageId(CORE_FACTORY_BLUEPRINT, 'approval'), 'handoff')
  assert.equal(resolveBlueprintStageId(CORE_FACTORY_BLUEPRINT, 'publish'), 'handoff')
  assert.equal(resolveBlueprintStageId(CORE_FACTORY_BLUEPRINT, 'monitor'), 'handoff')
})

test('factoryNextStage delegates cleanly through the declarative blueprint engine', async () => {
  const txWithReviewed = (reviewed: boolean) => ({
    query: async () => ({ rows: [{ reviewed }] }),
  }) as unknown as import('pg').PoolClient

  const baseTask = { id: randomUUID() }
  assert.equal(
    await factoryNextStage(txWithReviewed(false), { ...baseTask, stage: 'execute', route: { flowVersion: 2, outcome: 'pull_request' } as never }),
    'review',
  )
  assert.equal(
    await factoryNextStage(txWithReviewed(true), { ...baseTask, stage: 'execute', route: { flowVersion: 2, outcome: 'pull_request' } as never }),
    'approval',
  )
  assert.equal(
    await factoryNextStage(txWithReviewed(false), { ...baseTask, stage: 'execute', route: { flowVersion: 2, outcome: 'answer' } as never }),
    undefined,
  )
  assert.equal(
    await factoryNextStage(txWithReviewed(false), { ...baseTask, stage: 'review', route: { flowVersion: 1, outcome: 'detect' } as never }),
    'verify',
  )
})
