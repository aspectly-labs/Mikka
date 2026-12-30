import assert from 'node:assert/strict'
import test from 'node:test'
import type { PoolClient } from 'pg'
import { activationInput, registeredComparisonFixture } from '../../tests/support/self-improvement/registered-comparison-fixture'
import { activateSkill } from './activation'

test('the target and locked task must match before any Skill evidence read', async () => {
  const { context } = registeredComparisonFixture()
  const skills = {
    readRegisteredCandidate: async () => assert.fail('unauthorized registry read'),
    passingEvaluation: async () => assert.fail('unauthorized judgment read'),
  }
  const tx = { query: async () => assert.fail('must reject before querying') } as unknown as PoolClient
  const task = { ...context.task, status: 'pending' as const, stage: 'publish' as const, revision: 8 }
  const input = activationInput(context, 'preview')
  for (const change of [
    { targetEnvironment: 'other' }, { target: 'other' }, { action: 'merge' as const }, { ownerId: 'other' },
    { binding: { ...input.authorization.binding, candidateId: null } },
    { binding: { ...input.authorization.binding, issueId: 'other' } },
  ]) {
    const invalid = { ...input, authorization: { ...input.authorization, ...change } }
    const denied = { code: 'factorySkillActivationEvidenceRequired' }
    await assert.rejects(activateSkill(tx, skills, task, invalid, async () => assert.fail('unauthorized write')), denied)
    await assert.rejects(activateSkill(tx, skills, task, invalid, 'inspect'), denied)
  }
})
