import assert from 'node:assert/strict'
import test from 'node:test'
import { collectComparison } from './comparison-collector'
import { createConfiguredSkillEvaluator } from './registered-evaluation'
import { syntheticDecision } from '../../tests/support/self-improvement/evaluation-fixture'
import { textComparisonFixture } from '../../tests/support/self-improvement/registered-comparison-fixture'

test('text observations preserve immutable Markdown and HTML without fetching linked content', async () => {
  const f = textComparisonFixture()
  const input = await collectComparison(f.userId, f.evidence, f.documents, f.readObject)
  assert.ok(input)
  assert.deepEqual(f.readKeys, [f.documents[1].storageKey])
  assert.equal(input.baselineRuns[0].documents[0].text, f.documents[0].inlineContent)
  assert.match(input.candidateRuns.at(-1)!.documents[0].text, /https:\/\/untrusted.invalid/)
  assert.equal(input.requiresVisual, false)
})

test('validate every document binding and aggregate byte budget before reading storage', async () => {
  const { userId, evidence, documents, readKeys, readObject } = textComparisonFixture()
  const [inline, remote] = documents
  for (const change of [
    { storageKey: 'foreign/key.md' }, { createdAt: new Date(0) }, { createdAt: new Date(Date.now()+60_000) },
    { size: 64_000 }, { version: 0 }, { artifactId: 'invalid' }, { runId: 'other' }, { sha256: 'invalid' },
  ]) assert.equal(await collectComparison(userId, evidence, [remote, { ...inline, ...change }], readObject), null)
  assert.equal(await collectComparison(userId, evidence, Array(101).fill(remote), readObject), null)
  const large = 'x'.repeat(8_000)
  for (const run of [...evidence.baselineRuns, ...evidence.candidateRuns]) run.output = large
  assert.equal(await collectComparison(userId, evidence, documents, readObject), null)
  assert.deepEqual(readKeys, [])
})

test('missing or substituted stored and inline bytes never reach the model', async () => {
  const { userId, evidence, documents: [inline, remote] } = textComparisonFixture()
  assert.equal(await collectComparison(userId, evidence, [{ ...inline, inlineContent: 'changed' }]), null)
  const altered = 'x'.repeat(remote.size)
  assert.equal(await collectComparison(userId, evidence, [remote], async () => altered), null)
  assert.equal(await collectComparison(userId, evidence, [remote], async () => { throw Error('storage down') }), null)
})

test('only the explicit host switch enables structured judgments on the fixed tasks', async () => {
  const { userId, evidence, documents, readObject } = textComparisonFixture()
  const input = await collectComparison(userId, evidence, documents, readObject)
  assert.ok(input)
  let calls = 0
  const invoke: ReturnType<typeof syntheticDecision> = async (...args) => {
    calls++
    assert.ok(typeof args[1] !== 'string')
    assert.deepEqual(args[1].images, [])
    assert.equal(JSON.parse(args[1].text).comparison.instanceDigest, evidence.instanceDigest)
    return syntheticDecision('not_improved')(...args)
  }
  for (const env of [{}, { MIKKA_SKILL_MODEL_EVALUATION: '0' }, { MIKKA_SKILL_MODEL_EVALUATION: 'true' }]) {
    const result = await createConfiguredSkillEvaluator(invoke, env)(userId, input)
    assert.equal(result.reason, 'decision_model_disabled')
    assert.equal(result.improved, null)
  }
  assert.equal(calls, 0)
  const result = await createConfiguredSkillEvaluator(invoke, { MIKKA_SKILL_MODEL_EVALUATION: '1' })(userId, input)
  assert.equal(calls, 1)
  assert.equal(result.outcome, 'not_improved')
  assert.equal(result.execution?.vision, 'no-image-input')
  assert.equal(result.registeredBinding?.evaluationId, evidence.evaluationId)
})
