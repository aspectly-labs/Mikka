import assert from 'node:assert/strict'
import test from 'node:test'
import { modelRoutingEvidenceSchema } from './model-routing'

test('both generations of frozen routing expose only the decision', () => {
  const routing = { version: 1, difficulty: 'hard', model: 'gpt-6.1-sol', harness: 'codex', tier: 'strongest', effort: 'high', reason: 'escalated', previousModel: 'gpt-6-luna' }
  const current = { version: 2, required: 'standard', model: 'claude-sonnet-5-5', harness: 'claude_code', tier: 'standard', effort: 'medium', reason: 'difficulty_fit' }
  for (const decision of [routing, current]) {
    const parsed = modelRoutingEvidenceSchema.parse({
      ...decision,
      apiKey: 'PRIVATE_KEY',
      candidate: { credential: 'PRIVATE_CREDENTIAL' },
    })
    assert.deepEqual(parsed, decision)
  }
})

test('a missing, malformed or future snapshot is never a valid routing decision', () => {
  const routing = { version: 1, difficulty: 'easy', model: 'gpt-6-luna', harness: 'codex', tier: 'light', reason: 'difficulty_fit' }
  for (const invalid of [
    undefined, null,
    { ...routing, version: 2 },
    { ...routing, version: 3 },
    { ...routing, version: 2, difficulty: undefined, required: 'invented' },
    { ...routing, difficulty: 'invented' },
    { ...routing, effort: 'invented' },
    { ...routing, reason: 'PRIVATE_REASON' },
    { ...routing, harness: 'invented' },
  ]) {
    assert.equal(modelRoutingEvidenceSchema.safeParse(invalid).success, false)
  }
})
