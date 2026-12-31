import test from 'node:test'
import assert from 'node:assert/strict'
import { runInputContextSchema } from '@mikka/protocol/device'
import { reviewJson, reviewReport } from './review-report'

test('review preserves whole long criteria, file names and verification results as readable records', () => {
  const filesChanged = Array.from({ length: 1200 }, (_, i) => '目录/'.repeat(200) + i)
  const criteria = Array.from({ length: 110 }, (_, i) => ({
    text: 'Check ' + i, passed: false, evidence: 'Result\n'.repeat(900) + 'End ' + i,
  }))
  const summary = '描述'.repeat(4900) + '\nPreserve this condition.'
  const verify = { status: 'failed' as const, output: 'Verify\n'.repeat(1400) + 'last line' }
  const blocks = reviewReport({ filesChanged, criteria, summary, verify })
  runInputContextSchema.parse(blocks.map(text => ({ kind: 'evidence', text })))
  const records = blocks.map(text => JSON.parse(text))
  assert.deepEqual(records[0], { summary, verify })
  assert.deepEqual(records.flatMap(record => record.filesChanged ?? []), filesChanged)
  assert.deepEqual(records.flatMap(record => record.criteria ?? []), criteria)
})

test('sensitive fields and embedded credentials are masked before serializing review evidence', () => {
  const text = reviewJson({ token: 'private-example', command: 'Bearer private-example', nested: '{"password":"private-example"}', status: 'not_run' })
  assert.doesNotMatch(text, /private-example/)
  assert.equal(JSON.parse(text).status, 'not_run')
})
