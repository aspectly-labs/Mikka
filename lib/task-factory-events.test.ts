import assert from 'node:assert/strict'
import test from 'node:test'
import { taskFactoryEvents } from './task-factory-events'

test('a gate transition keeps its actual revision and a hidden historical attempt cannot become an event', () => {
  const common = { createdAt: '2026-11-09T01:00:00Z', stage: 'review', status: 'passed', attemptId: 'visible', receiptCandidateId: 'candidate' }
  const rows = taskFactoryEvents('task', [
    { ...common, id: 'human-gate', revision: 3 },
    { ...common, id: 'recorded-again', revision: 4 },
    { ...common, id: 'hidden-producer', revision: 5, attemptId: 'hidden' },
    { ...common, id: 'back-from-hidden', revision: 6, previousAttemptId: 'hidden' },
    { ...common, id: 'new-stage', revision: 7, stage: 'approval', status: 'waiting' },
  ], [{ id: 'visible', runId: 'review-run', candidateId: 'candidate' }], [])
  assert.deepEqual(rows.map(row => row.sourceId), ['human-gate', 'new-stage'])
  assert.deepEqual(rows.map(row => row.kind === 'factory_gate' && [row.revision, row.runId, row.candidateId]), [[3, 'review-run', 'candidate'], [7, 'review-run', 'candidate']])
})

test('same-title evidence retains each immutable version, producing run and candidate', () => {
  const common = { title: 'Report', createdAt: '2026-11-09T01:03:00Z', kind: 'document' as const, runId: 'run', attemptId: 'attempt', artifactId: 'same' }
  const rows = taskFactoryEvents('task', [], [{ id: 'attempt', runId: 'run', candidateId: 'candidate' }], [
    { ...common, id: 'artifact:same:v1:attempt', version: 1 }, { ...common, id: 'artifact:same:v2:attempt', version: 2 },
    { ...common, id: 'unreadable', attemptId: 'denied', version: 3 },
  ])
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map(row => row.kind === 'evidence' && [row.sourceId, row.artifactId, row.version, row.runId, row.candidateId]), [
    ['artifact:same:v1:attempt', 'same', 1, 'run', 'candidate'], ['artifact:same:v2:attempt', 'same', 2, 'run', 'candidate'],
  ])
})

test('the mobile handoff addresses the selected Task and immutable version after reopening', async () => {
  const { taskEvidenceHref, readTaskEvidenceTarget } = await import('./task-factory-events')
  const { mobileWebTarget } = await import('./mobile-web-target')
  const issue = '11000000-0000-4000-8000-000000000001', factory = '21000000-0000-4000-8000-000000000001'
  const artifact = '31000000-0000-4000-8000-000000000001', attempt = '41000000-0000-4000-8000-000000000001'
  const receipt = `artifact:${artifact}:v2:${attempt}`
  const href = taskEvidenceHref(issue, factory, receipt)!
  assert.equal(mobileWebTarget(href), href)
  assert.deepEqual(readTaskEvidenceTarget(new URL(href, 'https://mikka.example').searchParams), { issueId: issue, factoryTaskId: factory, receiptId: receipt })
  assert.equal(taskEvidenceHref(issue, factory, 'https://example.test'), null)
  assert.equal(taskEvidenceHref(issue, factory, `artifact:${artifact}:v-1:${attempt}`), null)
  assert.equal(readTaskEvidenceTarget(new URLSearchParams({ issue, factoryTask: factory, evidence: `artifact:${artifact}:latest:${attempt}` })), null)
})

test('visible gates retain their task, retry revisions and pre-dispatch attempts', () => {
  const at = '2026-11-09T01:00:00Z'
  const attempts = [{ id: 'a', runId: 'run', candidateId: null }, { id: 'b', runId: null, candidateId: null }]
  const gates = [
    { id: 'started', revision: 1, attemptId: 'a', stage: 'execute', status: 'running' },
    { id: 'failed', revision: 2, attemptId: 'a', stage: 'verify', status: 'failed' },
    { id: 'retried', revision: 3, attemptId: 'a', stage: 'execute', status: 'running' },
    { id: 'unbound', revision: 4, attemptId: 'b', stage: 'review', status: 'pending' },
    { id: 'unassigned', revision: 5, attemptId: null, stage: 'clarify', status: 'pending' },
    { id: 'hidden', revision: 6, attemptId: 'foreign', stage: 'publish', status: 'passed' },
  ].map(gate => ({ ...gate, createdAt: at }))
  const receipts = taskFactoryEvents('factory', gates, attempts, [
    { id: 'doc', kind: 'document', title: 'Report', createdAt: at, runId: 'run', attemptId: 'a' },
  ])
  const visible = receipts.filter(row => row.kind === 'factory_gate').sort((a, b) => a.revision - b.revision)
  assert.deepEqual(visible.map(row => [row.sourceId, row.runId, row.attemptId]), [
    ['started', 'run', 'a'], ['failed', 'run', 'a'], ['retried', 'run', 'a'],
    ['unbound', null, 'b'], ['unassigned', null, null],
  ])
  const otherTask = taskFactoryEvents('other', gates, attempts, [])
  assert.ok(otherTask.every(row => row.factoryTaskId === 'other' && !receipts.some(item => item.id === row.id)))
  assert.equal(JSON.stringify(receipts).includes('foreign'), false)
})

test('visible evidence names its producing run and omits revoked attempts', () => {
  const rows = taskFactoryEvents('task', [{ id: 'gate', createdAt: '2026-11-09T01:00:00Z', stage: 'review', status: 'passed', revision: 1, attemptId: 'review' }],
    [{ id: 'review', runId: 'review-run', candidateId: null }, { id: 'build', runId: 'build-run', candidateId: null }], [
      { id: 'capture', createdAt: '2026-11-09T01:01:00Z', kind: 'image', title: 'Home', runId: 'review-run', attemptId: 'review' },
      { id: 'pr:build-run', createdAt: '2026-11-09T01:02:00Z', kind: 'pull_request', title: 'Fix', runId: 'build-run', attemptId: 'build' },
      { id: 'revoked', createdAt: '2026-11-09T01:03:00Z', kind: 'image', title: 'Hidden', runId: 'foreign-run', attemptId: 'hidden' },
    ])
  assert.deepEqual(rows.filter(row => row.kind === 'evidence').map(row => [row.factoryTaskId, row.sourceId, row.runId]), [
    ['task', 'capture', 'review-run'], ['task', 'pr:build-run', 'build-run'],
  ])
})
