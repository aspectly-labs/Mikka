import assert from 'node:assert/strict'
import test from 'node:test'
import {
  needsYouKindOf,
  projectDirectoryWorkStatus,
  projectInboxWorkStatus,
  type DirectoryWorkStatusRow,
  type WorkAttentionKind,
} from './work-attention'

test('needsYouKindOf narrows WorkAttentionKind to the 5-value FactoryNeedsYou union', () => {
  for (const kind of ['question', 'spec_review', 'pr_review', 'blocked', 'failed'] as const) {
    assert.equal(needsYouKindOf(kind), kind)
  }
  assert.equal(needsYouKindOf('answered_question'), null)
  assert.equal(needsYouKindOf(null), null)
})

test('projectDirectoryWorkStatus covers all 6 UserWorkStatus states and 6 WorkAttentionKind values', () => {
  const seenStatuses = new Set<string>()
  const seenKinds = new Set<WorkAttentionKind>()
  const check = (row: DirectoryWorkStatusRow, expected: ReturnType<typeof projectDirectoryWorkStatus>) => {
    const actual = projectDirectoryWorkStatus(row)
    assert.deepEqual(actual, expected)
    seenStatuses.add(actual.workStatus)
    if (actual.attentionKind) seenKinds.add(actual.attentionKind)
  }
  const base: DirectoryWorkStatusRow = { kind: 'run', archived: false, state: 'idle' }

  // 1. archived outranks active/failed/factory state
  check(
    { ...base, archived: true, state: 'working', runStatus: 'running', hasOpenPull: true },
    { workStatus: 'archived', attentionKind: null, factoryStage: null },
  )

  // 2. group chat states
  check({ kind: 'chat', archived: false, state: 'working', turnStatus: 'running' }, { workStatus: 'working', attentionKind: null, factoryStage: null })
  check({ kind: 'chat', archived: false, state: 'working', turnStatus: 'queued' }, { workStatus: 'waiting', attentionKind: null, factoryStage: null })
  check({ kind: 'chat', archived: false, state: 'failed', turnStatus: 'failed' }, { workStatus: 'blocked', attentionKind: 'failed', factoryStage: null })
  check({ kind: 'chat', archived: false, state: 'idle' }, { workStatus: 'done', attentionKind: null, factoryStage: null })

  // 3. closed task -> done
  for (const issueStatus of ['done', 'canceled', 'duplicate']) {
    check({ ...base, issueStatus, runStatus: 'failed', hasOpenPull: true }, { workStatus: 'done', attentionKind: null, factoryStage: null })
  }

  // 4. Factory handoff & terminal states
  const now = '2026-12-28T22:00:00.000Z'
  check({ ...base, factory: { stage: 'execute', status: 'running', questionSince: now, createdAt: now } }, { workStatus: 'needs_you', attentionKind: 'question', factoryStage: 'implement' })
  check({ ...base, factory: { stage: 'clarify', status: 'waiting', createdAt: now } }, { workStatus: 'needs_you', attentionKind: 'question', factoryStage: 'triage' })
  check({ ...base, factory: { stage: 'spec', status: 'passed', createdAt: now, finishedAt: now } }, { workStatus: 'needs_you', attentionKind: 'spec_review', factoryStage: 'spec' })
  check({ ...base, factory: { stage: 'approval', status: 'pending', createdAt: now } }, { workStatus: 'needs_you', attentionKind: 'pr_review', factoryStage: 'handoff' })
  check({ ...base, factory: { stage: 'execute', status: 'blocked', createdAt: now } }, { workStatus: 'blocked', attentionKind: 'blocked', factoryStage: 'implement' })
  check({ ...base, factory: { stage: 'execute', status: 'failed', createdAt: now } }, { workStatus: 'blocked', attentionKind: 'failed', factoryStage: 'implement' })
  check({ ...base, factory: { stage: 'publish', status: 'passed', merged: true, createdAt: now } }, { workStatus: 'done', attentionKind: null, factoryStage: 'completed' })
  check({ ...base, factory: { stage: 'execute', status: 'passed', route: { flowVersion: 2, outcome: 'answer' }, createdAt: now } }, { workStatus: 'done', attentionKind: null, factoryStage: 'completed' })

  check({ ...base, hasOpenPull: true, issueStatus: 'review', factory: { stage: 'publish', status: 'pending', createdAt: now } },
    { workStatus: 'waiting', attentionKind: null, factoryStage: 'handoff' })
  check({ ...base, hasOpenPull: true, factory: { stage: 'monitor', status: 'running', createdAt: now } },
    { workStatus: 'working', attentionKind: null, factoryStage: 'handoff' })

  // 5. answered_question states (waiting, working, and failure precedence)
  check({ ...base, runStatus: 'stopped', factory: { stage: 'execute', status: 'pending', hasAnsweredQuestion: true, createdAt: now } }, { workStatus: 'waiting', attentionKind: 'answered_question', factoryStage: 'implement' })
  check({ ...base, runStatus: 'queued', factory: { stage: 'execute', status: 'pending', hasAnsweredQuestion: true, createdAt: now } }, { workStatus: 'waiting', attentionKind: 'answered_question', factoryStage: 'implement' })
  check({ ...base, runStatus: 'running', factory: { stage: 'execute', status: 'running', hasAnsweredQuestion: true, createdAt: now } }, { workStatus: 'working', attentionKind: 'answered_question', factoryStage: 'implement' })
  check({ ...base, runStatus: 'failed', factory: { stage: 'execute', status: 'running', hasAnsweredQuestion: true, createdAt: now } }, { workStatus: 'blocked', attentionKind: 'failed', factoryStage: 'implement' })
  const answered = { stage: 'execute', status: 'pending', hasAnsweredQuestion: true, createdAt: now } as const
  check({ ...base, runStatus: 'stopped', runOutcome: 'needs_input', factory: answered }, { workStatus: 'waiting', attentionKind: 'answered_question', factoryStage: 'implement' })
  check({ ...base, runStatus: 'waiting_input', factory: answered }, { workStatus: 'waiting', attentionKind: 'answered_question', factoryStage: 'implement' })
  check({ ...base, runStatus: 'failed', runOutcome: 'needs_input', factory: answered }, { workStatus: 'blocked', attentionKind: 'failed', factoryStage: 'implement' })
  check({ ...base, runStatus: 'waiting_input', factory: { ...answered, questionSince: now } }, { workStatus: 'needs_you', attentionKind: 'question', factoryStage: 'implement' })
  check({ ...base, runStatus: 'running', approval: true, factory: answered }, { workStatus: 'needs_you', attentionKind: 'question', factoryStage: 'implement' })

  // 6. direct & run-level states (reusing attemptBlockReason via CompactRunFailure)
  check({ ...base, state: 'working', runStatus: 'running' }, { workStatus: 'working', attentionKind: null, factoryStage: null })
  check({ ...base, state: 'working', runStatus: 'queued' }, { workStatus: 'waiting', attentionKind: null, factoryStage: null })
  check({ ...base, state: 'waiting', runStatus: 'waiting_input' }, { workStatus: 'needs_you', attentionKind: 'question', factoryStage: null })
  check({ ...base, state: 'waiting', runStatus: 'paused', pauseReason: 'human_control' }, { workStatus: 'needs_you', attentionKind: 'question', factoryStage: null })
  check({ ...base, state: 'waiting', runStatus: 'running', approval: true }, { workStatus: 'needs_you', attentionKind: 'question', factoryStage: null })
  check({ ...base, state: 'waiting', runStatus: 'paused', pauseReason: 'quota_exhausted' }, { workStatus: 'blocked', attentionKind: 'blocked', factoryStage: null })
  check({ ...base, state: 'waiting', runStatus: 'running', offline: true }, { workStatus: 'blocked', attentionKind: 'blocked', factoryStage: null })
  check({
    ...base, state: 'waiting', runStatus: 'failed',
    failureDetails: { schemaVersion: 1, runId: '00000000-0000-4000-8000-000000000001', code: 'run_failed', category: 'api_key', occurredAt: now, appVersion: '1.0.0' },
  }, { workStatus: 'blocked', attentionKind: 'blocked', factoryStage: null })
  check({ ...base, state: 'failed', runStatus: 'failed' }, { workStatus: 'blocked', attentionKind: 'failed', factoryStage: null })
  check({ ...base, state: 'idle', runStatus: 'succeeded' }, { workStatus: 'done', attentionKind: null, factoryStage: null })
  check({ ...base, state: 'idle', runStatus: 'succeeded', hasOpenPull: true }, { workStatus: 'needs_you', attentionKind: 'pr_review', factoryStage: null })
  check({ ...base, state: 'idle', issueStatus: 'review', runStatus: 'succeeded' }, { workStatus: 'needs_you', attentionKind: 'pr_review', factoryStage: null })

  // 7. replaced and fork threads never inherit issue-level factory_tasks or review state
  check({
    ...base, replaced: true, issueStatus: 'review', runStatus: 'running',
    factory: { stage: 'spec', status: 'passed', createdAt: now, finishedAt: now },
  }, { workStatus: 'done', attentionKind: null, factoryStage: null })
  check({
    ...base, fork: true, issueStatus: 'review', runStatus: 'succeeded',
    factory: { stage: 'approval', status: 'pending', questionSince: now, hasAnsweredQuestion: true, createdAt: now },
  }, { workStatus: 'done', attentionKind: null, factoryStage: null })
  check({
    ...base, fork: true, runStatus: 'running',
    factory: { stage: 'spec', status: 'passed', hasAnsweredQuestion: true, createdAt: now },
  }, { workStatus: 'working', attentionKind: null, factoryStage: null })

  assert.deepEqual([...seenStatuses].sort(), ['archived', 'blocked', 'done', 'needs_you', 'waiting', 'working'])
  assert.deepEqual([...seenKinds].sort(), ['answered_question', 'blocked', 'failed', 'pr_review', 'question', 'spec_review'])
})

test('projectInboxWorkStatus maps pending, snoozed, and done entries across all attention kinds', () => {
  const now = '2026-12-28T22:00:00.000Z'

  // Factory-backed pending entries
  assert.deepEqual(
    projectInboxWorkStatus({
      type: 'task', pending: true, reason: 'review',
      factory: { stage: 'spec', status: 'passed', createdAt: now, finishedAt: now },
    }, 'pending'),
    { workStatus: 'needs_you', attentionKind: 'spec_review', factoryStage: 'spec' },
  )
  assert.deepEqual(
    projectInboxWorkStatus({
      type: 'task', pending: true, reason: 'review',
      factory: { stage: 'approval', status: 'pending', createdAt: now },
    }, 'pending'),
    { workStatus: 'needs_you', attentionKind: 'pr_review', factoryStage: 'handoff' },
  )
  assert.deepEqual(
    projectInboxWorkStatus({
      type: 'task', pending: true, reason: 'needsReply',
      factory: { stage: 'execute', status: 'running', questionSince: now, createdAt: now },
    }, 'pending'),
    { workStatus: 'needs_you', attentionKind: 'question', factoryStage: 'implement' },
  )
  assert.deepEqual(
    projectInboxWorkStatus({
      type: 'task', pending: true, reason: 'blocked',
      factory: { stage: 'execute', status: 'blocked', createdAt: now },
    }, 'pending'),
    { workStatus: 'blocked', attentionKind: 'blocked', factoryStage: 'implement' },
  )
  assert.deepEqual(
    projectInboxWorkStatus({
      type: 'task', pending: true, reason: 'failed',
      factory: { stage: 'execute', status: 'failed', createdAt: now },
    }, 'pending'),
    { workStatus: 'blocked', attentionKind: 'failed', factoryStage: 'implement' },
  )

  // Non-factory run & suggestion reasons
  assert.deepEqual(
    projectInboxWorkStatus({ type: 'conversation', pending: true, reason: 'needsReply' }, 'pending'),
    { workStatus: 'needs_you', attentionKind: 'question', factoryStage: null },
  )
  assert.deepEqual(
    projectInboxWorkStatus({ type: 'task', pending: true, reason: 'confirm' }, 'pending'),
    { workStatus: 'needs_you', attentionKind: 'question', factoryStage: null },
  )
  assert.deepEqual(
    projectInboxWorkStatus({ type: 'task', pending: true, reason: 'review' }, 'pending'),
    { workStatus: 'needs_you', attentionKind: 'pr_review', factoryStage: null },
  )
  for (const reason of ['offline', 'quota', 'api_key', 'access_denied', 'subscription', 'blocked'] as const) {
    assert.deepEqual(
      projectInboxWorkStatus({ type: 'conversation', pending: true, reason }, 'pending'),
      { workStatus: 'blocked', attentionKind: 'blocked', factoryStage: null },
    )
  }
  assert.deepEqual(
    projectInboxWorkStatus({ type: 'conversation', pending: true, reason: 'failed' }, 'pending'),
    { workStatus: 'blocked', attentionKind: 'failed', factoryStage: null },
  )
  assert.deepEqual(
    projectInboxWorkStatus({ type: 'suggestion', pending: true, reason: null }, 'pending'),
    { workStatus: 'needs_you', attentionKind: null, factoryStage: null },
  )

  // Snoozed preserves attentionKind and projects waiting
  assert.deepEqual(
    projectInboxWorkStatus({
      type: 'task', pending: true, reason: 'review',
      factory: { stage: 'spec', status: 'passed', createdAt: now, finishedAt: now },
    }, 'snoozed'),
    { workStatus: 'waiting', attentionKind: 'spec_review', factoryStage: 'spec' },
  )

  // Done preserves answered_question when completionAction === 'answered'
  assert.deepEqual(
    projectInboxWorkStatus({ type: 'task', pending: false, reason: null, completionAction: 'answered' }, 'done'),
    { workStatus: 'done', attentionKind: 'answered_question', factoryStage: null },
  )
  assert.deepEqual(
    projectInboxWorkStatus({ type: 'task', pending: false, reason: null, completionAction: 'merged' }, 'done'),
    { workStatus: 'done', attentionKind: null, factoryStage: null },
  )
})
