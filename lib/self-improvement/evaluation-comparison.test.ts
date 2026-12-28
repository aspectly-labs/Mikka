import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { digest } from './contract'
import { currentModelEvaluation, evaluationResult, type EvaluationComparisonSnapshot } from './evaluation-comparison'
import { collectComparison } from './comparison-collector'
import { createConfiguredSkillEvaluator } from './registered-evaluation'
import { textComparisonFixture } from '../../tests/support/self-improvement/registered-comparison-fixture'
import { syntheticDecision } from '../../tests/support/self-improvement/evaluation-fixture'
import { syntheticModelResult } from '../../tests/support/self-improvement/evaluation-result-fixture'

function fixture() {
  const f = textComparisonFixture(), c = f.context
  const snapshot: EvaluationComparisonSnapshot = {
    evaluationId: c.evaluationId, instanceId: c.instanceId, proposalId: c.proposalId, candidateVersionId: c.candidateVersionId,
    scope: c.scope, instanceDigest: c.instance.instanceDigest, baselineSha256: c.baselineVersion.artifact.sha256,
    candidateSha256: c.candidateVersion.artifact.sha256, evidenceDigest: 'a'.repeat(64),
  }
  return { ...f, snapshot }
}

test('only a structured improvement bound to the exact evaluation and evidence passes', async () => {
  const { snapshot, evidence, userId, documents, readObject } = fixture()
  const input = await collectComparison(userId, evidence, documents, readObject)
  assert.ok(input)
  for (const choice of ['improved', 'not_improved', 'regressed', 'unknown']) {
    const assess = createConfiguredSkillEvaluator(syntheticDecision(choice), { MIKKA_SKILL_MODEL_EVALUATION: '1' })
    const assessment = await assess(userId, input)
    const result = evaluationResult(snapshot, evidence, assessment, 'unavailable')
    assert.equal(result.passed, choice === 'improved')
    assert.equal(result.productionEligible, false)
    assert.equal(result.semantic.outcome, choice)
    assert.equal(result.semantic.status, choice === 'unknown' ? 'pending' : 'assessed')
    if (!result.passed) continue
    for (const mismatch of [
      { evidenceDigest: snapshot.evidenceDigest }, { candidateDigest: snapshot.candidateSha256 },
      { artifactBaselineSha256: snapshot.candidateSha256 },
      { registeredBinding: { ...assessment.registeredBinding!, evaluationId: randomUUID() } },
    ]) {
      const rejected = evaluationResult(snapshot, evidence, { ...assessment, ...mismatch }, 'unavailable')
      assert.equal(rejected.passed, false)
      assert.equal(rejected.semantic.reason, 'assessment_binding_mismatch')
      assert.equal(rejected.semantic.status, 'pending')
    }
  }
})

test('historical decision receipts remain readable but a changed binding or CPU result cannot pass', () => {
  const { snapshot } = fixture(), result = syntheticModelResult(snapshot)
  result.semantic.execution!.modelId = 'openai/gpt-6-luna-decisions'
  const stored = { result, digest: digest(result) }
  assert.deepEqual(currentModelEvaluation(stored, snapshot), result)
  for (const change of [
    { candidateSha256: 'c'.repeat(64) }, { evidenceDigest: 'd'.repeat(64) },
    { scope: { ...snapshot.scope, candidateId: randomUUID() } },
  ]) assert.throws(() => currentModelEvaluation(stored, { ...snapshot, ...change }), /sourceMismatch/)
  const legacy = { passed: true, evaluationId: snapshot.evaluationId }
  assert.throws(() => currentModelEvaluation({ result: legacy, digest: digest(legacy) }, snapshot), /sourceMismatch/)
})

test('forged execution, scorer and outcome flags fail even with a consistent storage checksum', () => {
  const { snapshot } = fixture(), good = syntheticModelResult(snapshot)
  for (const change of [
    { execution: null }, { outcome: 'unknown' }, { improved: false }, { scorer: { ...good.semantic.scorer, version: 2 } },
    { execution: { ...good.semantic.execution, modelId: 'different' } },
  ]) {
    const result = { ...good, semantic: { ...good.semantic, ...change } }
    assert.throws(() => currentModelEvaluation({ result, digest: digest(result) }, snapshot), /sourceMismatch/)
  }
})
