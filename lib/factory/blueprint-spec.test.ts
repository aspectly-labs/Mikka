import assert from 'node:assert/strict'
import test from 'node:test'
import { load as loadYaml } from 'js-yaml'
import {
  CORE_FACTORY_BLUEPRINT,
  LEGACY_V1_FACTORY_BLUEPRINT,
  OPEN_FACTORY_SPEC_VERSION,
  blueprintDigest,
  blueprintIdentifierSchema,
  blueprintToYaml,
  factoryBlueprintSchema,
  flattenBlueprintStages,
} from './blueprint-spec'

test('Open Factory Spec v0.2.0 core and legacy blueprints validate, digest deterministically, and round-trip YAML', () => {
  assert.equal(OPEN_FACTORY_SPEC_VERSION, '0.2.0')
  for (const bp of [CORE_FACTORY_BLUEPRINT, LEGACY_V1_FACTORY_BLUEPRINT]) {
    const parsed = factoryBlueprintSchema.parse(bp)
    const digest = blueprintDigest(parsed)
    assert.match(digest, /^[a-f0-9]{64}$/)
    assert.equal(blueprintDigest(factoryBlueprintSchema.parse(JSON.parse(JSON.stringify(parsed)))), digest)

    const yamlText = blueprintToYaml(parsed)
    assert.ok(yamlText.includes("specVersion: 0.2.0") || yamlText.includes("specVersion: '0.2.0'"))
    assert.deepEqual(factoryBlueprintSchema.parse(loadYaml(yamlText)), parsed)
  }

  assert.equal(CORE_FACTORY_BLUEPRINT.entry, 'work')
  const flattened = flattenBlueprintStages(CORE_FACTORY_BLUEPRINT)
  assert.deepEqual(
    flattened.map(entry => entry.stage.id),
    ['triage', 'spec', 'implement', 'review', 'handoff'],
  )
  assert.equal(flattened.find(entry => entry.stage.id === 'triage')?.scope?.id, 'work')
  assert.equal(flattened.find(entry => entry.stage.id === 'spec')?.stage.name, 'Plan')
  assert.equal(flattened.find(entry => entry.stage.id === 'implement')?.scope?.id, 'work')
  assert.equal(flattened.find(entry => entry.stage.id === 'handoff')?.scope, null)
  assert.equal(flattened.find(entry => entry.stage.id === 'spec')?.gate?.kind, 'spec_approval')
  assert.equal(flattened.find(entry => entry.stage.id === 'handoff')?.gate?.kind, 'human_review')
  assert.ok(
    flattened
      .find(entry => entry.stage.id === 'triage')
      ?.stage.to.some(t => t.to === 'completed' && t.rule?.outcomeIn?.includes('answer') && t.rule?.directAnswer === true),
  )
  assert.ok(
    flattened
      .find(entry => entry.stage.id === 'review')
      ?.stage.to.some(t => t.to === 'implement' && t.rule?.repair === true),
  )
  const [answer, direct] = CORE_FACTORY_BLUEPRINT.scopes[0].to
  assert.deepEqual(answer.rule, { outcomeIn: ['answer'] })
  assert.deepEqual(direct.rule, { outcomeIn: ['deliverable'], directDelivery: true })
  assert.deepEqual(
    CORE_FACTORY_BLUEPRINT.scopes[0]?.to.map(t => t.to),
    ['completed', 'completed', 'handoff'],
  )
})

test('blueprintIdentifierSchema accepts only lowercase spec identifiers', () => {
  for (const valid of ['core', 'legacy-v1', 'spec_approval', 'stage2']) {
    assert.equal(blueprintIdentifierSchema.safeParse(valid).success, true)
  }
  for (const invalid of ['', ' ', 'Core', '2stage', 'bad id', 'bad/id', 'a'.repeat(65)]) {
    assert.equal(blueprintIdentifierSchema.safeParse(invalid).success, false)
  }
})

test('factoryBlueprintSchema rejects invalid specVersion, extra keys, duplicate IDs, and dangling topology references', () => {
  const clone = () => structuredClone(CORE_FACTORY_BLUEPRINT) as Record<string, unknown>

  // Wrong specVersion and unknown fields fail closed.
  assert.equal(factoryBlueprintSchema.safeParse({ ...clone(), specVersion: '0.1.0' }).success, false)
  assert.equal(factoryBlueprintSchema.safeParse({ ...clone(), unknownExtra: true }).success, false)

  // Dangling entry target.
  assert.equal(factoryBlueprintSchema.safeParse({ ...clone(), entry: 'missing_stage' }).success, false)

  // Reserved stage id 'completed'.
  const reservedStage = structuredClone(CORE_FACTORY_BLUEPRINT)
  reservedStage.stages[0].id = 'completed'
  assert.equal(factoryBlueprintSchema.safeParse(reservedStage).success, false)

  // Duplicate stage id.
  const duplicateStage = structuredClone(CORE_FACTORY_BLUEPRINT)
  duplicateStage.stages.push(structuredClone(duplicateStage.stages[0]))
  assert.equal(factoryBlueprintSchema.safeParse(duplicateStage).success, false)

  // Dangling transition target.
  const danglingTransition = structuredClone(CORE_FACTORY_BLUEPRINT)
  danglingTransition.stages[0].to = [{ to: 'nonexistent', when: 'broken edge' }]
  assert.equal(factoryBlueprintSchema.safeParse(danglingTransition).success, false)

  // Scope ID colliding with a stage ID.
  const collidingScope = structuredClone(CORE_FACTORY_BLUEPRINT)
  collidingScope.scopes[0].id = 'handoff'
  assert.equal(factoryBlueprintSchema.safeParse(collidingScope).success, false)

  // Dangling gate reference on stage.
  const danglingGate = structuredClone(CORE_FACTORY_BLUEPRINT)
  danglingGate.stages[0].gate = 'missing_gate'
  assert.equal(factoryBlueprintSchema.safeParse(danglingGate).success, false)

  // Gate referencing stage that does not declare that gate.
  const mismatchedGate = structuredClone(CORE_FACTORY_BLUEPRINT)
  mismatchedGate.gates[0].stageId = 'implement'
  assert.equal(factoryBlueprintSchema.safeParse(mismatchedGate).success, false)

  // Scope entry not in scope.stageIds.
  const badScopeEntry = structuredClone(CORE_FACTORY_BLUEPRINT)
  badScopeEntry.scopes[0].entry = 'handoff'
  assert.equal(factoryBlueprintSchema.safeParse(badScopeEntry).success, false)

  // Stage declaring a scope whose stageIds omits the stage.
  const orphanedScopeMember = structuredClone(CORE_FACTORY_BLUEPRINT)
  orphanedScopeMember.stages[4].scopeId = 'work'
  assert.equal(factoryBlueprintSchema.safeParse(orphanedScopeMember).success, false)
})
