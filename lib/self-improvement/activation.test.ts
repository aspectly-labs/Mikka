import assert from 'node:assert/strict'
import test from 'node:test'
import type { PoolClient } from 'pg'
import { activationInput, registeredComparisonFixture } from '../../tests/support/self-improvement/registered-comparison-fixture'
import { createSkillActivationAdapters } from './activation'

test('a publication needs the owner transaction and the exact activation target before any evidence read', async () => {
  const { context } = registeredComparisonFixture()
  const adapters = createSkillActivationAdapters({
    readRegisteredCandidate: async () => assert.fail('unauthorized registry read'),
    passingEvaluation: async () => assert.fail('unauthorized judgment read'),
  })
  const tx = { query: async () => assert.fail('must reject before querying') } as unknown as PoolClient
  for (const adapter of adapters) {
    const input = activationInput(context, adapter.environment, async () => assert.fail('unauthorized activation'))
    const denied = { code: 'factorySkillActivationEvidenceRequired' }
    await assert.rejects(adapter.execute(input), denied)
    await assert.rejects(adapter.execute({ ...input, authorization: undefined }, tx), denied)
    for (const change of [
      { targetEnvironment: 'other' }, { target: 'other' }, { action: 'merge' as const },
      { binding: { ...input.authorization!.binding, candidateId: null } },
    ]) {
      const invalid = { ...input, authorization: { ...input.authorization!, ...change } }
      await assert.rejects(adapter.execute(invalid, tx), denied)
      await assert.rejects(adapter.reconcile!(invalid, null, tx), denied)
    }
  }
})
