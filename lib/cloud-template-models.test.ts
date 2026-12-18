import assert from 'node:assert/strict'
import test from 'node:test'
import { cloudModelSupport, cloudTemplateModels, cloudTemplateOrigin, cloudTemplateReference, threadMachineTemplateKind } from './cloud-template-models'
const report = (harness: 'claude_code' | 'codex') => ({ harness, installed: true, version: null, models: ['fixture-slot'], modelSlots: [{ slot: 'fixture-slot', model: 'fixture-resolved', name: 'Fixture' }] })
const catalogue = { version: 1, workerSha: 'a'.repeat(40), templates: {
  desktop: { templateId: 'desktop1', models: [report('claude_code'), report('codex')] },
  claude: { templateId: 'claude1', models: [report('claude_code')] }, codex: { templateId: 'codex1', models: [report('codex')] },
} }
const env = { MIKKA_CLOUD_TEMPLATE_MODELS: JSON.stringify(catalogue), MIKKA_CLOUD_WORKER_SHA: catalogue.workerSha, E2B_BYO_COMPUTER_TEMPLATE: 'desktop1', E2B_CLAUDE_TEMPLATE: 'claude1', E2B_CODEX_TEMPLATE: 'codex1' }
const subscription = { harness: 'claude_code' as const, model: 'fixture-resolved', source: { kind: 'subscription' as const, connectionId: 'fixture' } }
test('only a catalogue bound to all exact template IDs and worker hash is usable', () => {
  assert.ok(cloudTemplateModels(env))
  for (const key of ['MIKKA_CLOUD_TEMPLATE_MODELS','MIKKA_CLOUD_WORKER_SHA','E2B_CLAUDE_TEMPLATE','E2B_CODEX_TEMPLATE','E2B_BYO_COMPUTER_TEMPLATE']) {
    assert.equal(cloudTemplateModels({ ...env, [key]: 'changed' }), null, key)
    assert.equal(cloudModelSupport(subscription, 'task', { ...env, [key]: 'changed' }), 'cloudModelsUnknown')
  }
})
test('all credential models need only the measured installed Agent', () => {
  assert.equal(cloudModelSupport(subscription, 'task', env), 'ready')
  assert.equal(cloudModelSupport({ ...subscription, model: 'unreported' }, 'task', env), 'ready')
  assert.equal(cloudModelSupport({ ...subscription, model: 'provider-model', source: { kind: 'api_key', keyId: 'fixture' } }, 'task', env), 'ready')
  const missing = { ...catalogue, templates: { ...catalogue.templates, desktop: { templateId: 'desktop1', models: [report('codex')] } } }
  assert.equal(cloudModelSupport(subscription, 'desktop', { ...env, MIKKA_CLOUD_TEMPLATE_MODELS: JSON.stringify(missing) }), 'cloudModelNotReported')
  assert.equal(cloudModelSupport(subscription, 'task', { ...env, MIKKA_CLOUD_TEMPLATE_MODELS: JSON.stringify(missing) }), 'ready')
})

const additive = { ...catalogue, templates: Object.fromEntries(Object.entries(catalogue.templates)
  .map(([kind, row]) => [kind, { ...row, baseTemplate: kind, preinstalled: true }])) }
const additiveEnv = { ...env, MIKKA_CLOUD_TEMPLATE_MODELS: JSON.stringify(additive) }
type Catalogue = NonNullable<ReturnType<typeof cloudTemplateModels>>
test('only an exact additive catalogue identifies a preinstalled runtime', () => {
  assert.deepEqual(cloudTemplateOrigin('claude1', additiveEnv), { kind: 'claude', preinstalled: true })
  assert.deepEqual(cloudTemplateOrigin('desktop', {}), { kind: 'desktop', preinstalled: false })
  assert.equal(cloudTemplateOrigin('claude1', env), null, 'legacy model metadata is not release provenance')
  assert.equal(cloudTemplateOrigin('arbitrary-image', additiveEnv), null)
  assert.equal(cloudTemplateOrigin('claude1', { ...additiveEnv, MIKKA_CLOUD_WORKER_SHA: 'b'.repeat(40) }), null)
  const sourceCommit = 'c'.repeat(40)
  const withSource = { ...additiveEnv, MIKKA_CLOUD_WORKER_SOURCE_COMMIT: sourceCommit,
    MIKKA_CLOUD_TEMPLATE_MODELS: JSON.stringify({ ...additive, sourceCommit }) }
  assert.deepEqual(cloudTemplateOrigin('claude1', withSource), { kind: 'claude', preinstalled: true })
  assert.equal(cloudTemplateOrigin('claude1', { ...withSource, MIKKA_CLOUD_WORKER_SOURCE_COMMIT: 'd'.repeat(40) }), null)
  const wrongBase = structuredClone(additive)
  wrongBase.templates.claude.baseTemplate = 'codex'
  assert.equal(cloudTemplateModels({ ...env, MIKKA_CLOUD_TEMPLATE_MODELS: JSON.stringify(wrongBase) }), null)
  const partial = structuredClone(additive)
  delete (partial.templates.claude as { preinstalled?: boolean }).preinstalled
  assert.equal(cloudTemplateModels({ ...env, MIKKA_CLOUD_TEMPLATE_MODELS: JSON.stringify(partial) }), null)
})
test('a bare official machine variant is not additive provenance', () => {
  const machineVariants = [
    { kind: 'desktop', size: 'medium', templateId: 'desktop1', cpuCount: 2, memoryMB: 8192 },
    { kind: 'claude', size: 'medium', templateId: 'claude1', cpuCount: 2, memoryMB: 8192 },
    { kind: 'codex', size: 'medium', templateId: 'codex1', cpuCount: 2, memoryMB: 8192 },
    { kind: 'codex', size: 'small', templateId: 'codex', cpuCount: 1, memoryMB: 4096 },
  ]
  for (const templateId of ['codex', 'claude']) {
    machineVariants[3].templateId = templateId
    const withBareVariant = { ...additive, machineVariants }
    assert.equal(cloudTemplateModels({ ...env, MIKKA_CLOUD_TEMPLATE_MODELS: JSON.stringify(withBareVariant) }), null)
  }
})

test('release catalogue build IDs pin the exact provider build when one is attested', () => {
  const pinned = structuredClone(additive) as Catalogue
  pinned.templates.desktop.buildId = 'build-desktop-medium'
  pinned.templates.claude.buildId = 'build-claude-medium'
  pinned.templates.codex.buildId = 'build-codex-medium'
  pinned.machineVariants = [
    { kind: 'desktop', size: 'medium', templateId: 'desktop1', buildId: 'build-desktop-medium', cpuCount: 2, memoryMB: 8192 },
    { kind: 'claude', size: 'medium', templateId: 'claude1', buildId: 'build-claude-medium', cpuCount: 2, memoryMB: 8192 },
    { kind: 'codex', size: 'medium', templateId: 'codex1', buildId: 'build-codex-medium', cpuCount: 2, memoryMB: 8192 },
    { kind: 'codex', size: 'small', templateId: 'codex-small', buildId: 'build-codex-small', cpuCount: 1, memoryMB: 4096 },
  ]
  const pinnedEnv = { ...additiveEnv, MIKKA_CLOUD_TEMPLATE_MODELS: JSON.stringify(pinned) }
  assert.equal(cloudTemplateReference('codex1', pinnedEnv), 'codex1:build-codex-medium')
  assert.equal(cloudTemplateReference('codex-small', pinnedEnv), 'codex-small:build-codex-small')
  assert.equal(cloudTemplateReference('codex', pinnedEnv), 'codex')
  assert.equal(cloudTemplateReference('unknown-template', pinnedEnv), 'unknown-template')
})

test('release catalogue build IDs cannot be reused across templates or hardware tiers', () => {
  const duplicate = structuredClone(additive) as Catalogue
  duplicate.templates.desktop.buildId = 'build-desktop-medium'
  duplicate.templates.claude.buildId = 'build-claude-medium'
  duplicate.templates.codex.buildId = 'build-codex-medium'
  duplicate.machineVariants = [
    { kind: 'desktop', size: 'medium', templateId: 'desktop1', buildId: 'build-desktop-medium', cpuCount: 2, memoryMB: 8192 },
    { kind: 'claude', size: 'medium', templateId: 'claude1', buildId: 'build-claude-medium', cpuCount: 2, memoryMB: 8192 },
    { kind: 'codex', size: 'medium', templateId: 'codex1', buildId: 'build-codex-medium', cpuCount: 2, memoryMB: 8192 },
    { kind: 'codex', size: 'small', templateId: 'codex-small', buildId: 'build-codex-medium', cpuCount: 1, memoryMB: 4096 },
  ]
  assert.equal(cloudTemplateModels({ ...env, MIKKA_CLOUD_TEMPLATE_MODELS: JSON.stringify(duplicate) }), null)
})

test('release catalogue build IDs cannot be reused when hardware tiers are absent', () => {
  const duplicate = structuredClone(additive) as Catalogue
  for (const row of Object.values(duplicate.templates)) row.buildId = 'build-reused'
  assert.equal(cloudTemplateModels({ ...env, MIKKA_CLOUD_TEMPLATE_MODELS: JSON.stringify(duplicate) }), null)
})

test('the previous release remains identifiable without accepting an unbound catalogue', () => {
  const rollbackEnv = { MIKKA_CLOUD_RUNTIME_PREVIOUS: JSON.stringify({ version: 1, configuration: additiveEnv }) }
  assert.deepEqual(cloudTemplateOrigin('codex1', rollbackEnv), { kind: 'codex', preinstalled: true })
  assert.equal(cloudTemplateOrigin('codex1', { MIKKA_CLOUD_RUNTIME_PREVIOUS: JSON.stringify({ version: 1,
    configuration: { ...additiveEnv, E2B_CODEX_TEMPLATE: 'different-image' } }) }), null)
})
test('retained task provenance survives release rotation and rejects mismatched official bases', () => {
  assert.equal(threadMachineTemplateKind({ snapshotId: 'retired-image', templateKind: 'claude' }, {}), 'claude')
  assert.equal(threadMachineTemplateKind({ snapshotId: 'retired-image' }, {}), null)
  assert.equal(threadMachineTemplateKind({ snapshotId: 'claude1' }, additiveEnv), 'claude')
  assert.equal(threadMachineTemplateKind({ snapshotId: 'claude', templateKind: 'codex' }, {}), null)
  assert.equal(threadMachineTemplateKind({ snapshotId: 'codex' }, {}), 'codex')
})
