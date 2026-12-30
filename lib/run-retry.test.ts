import { test } from 'node:test'
import assert from 'node:assert/strict'
import { remoteKey } from '@mikka/protocol/repository'
import { lostRunOutcome, MAX_RUN_ATTEMPTS, recoveryNote, retryFields } from './run-retry'

const run = { attempt: 1, stopRequestedAt: null, issueId: 'issue-1', deviceRepoId: 'repo-1' }

test('a lost native Claude Goal cannot become an ordinary retry', () => {
  const agentDefinition = { harness: 'claude_code', followUpControl: { kind: 'slash', name: 'goal' } }
  assert.deepEqual(lostRunOutcome({ ...run, agentDefinition }, 'task'), {
    kind: 'failed', error: 'The Goal stopped when its device disconnected.',
  })
  assert.deepEqual(lostRunOutcome({ ...run, agentDefinition, stopRequestedAt: new Date() }), { kind: 'stopped' })
})

test('a lost local lease requires the owner to resume, with or without a task', () => {
  for (const source of [run, { ...run, issueId: null }, { ...run, attempt: MAX_RUN_ATTEMPTS }]) {
    const outcome = lostRunOutcome(source)
    assert.equal(outcome.kind, 'failed')
    if (outcome.kind === 'failed') assert.match(outcome.error, /device.*disconnected.*resume/i)
  }
})

test('only a bound cloud attempt can retry, including a verified standalone thread', () => {
  assert.deepEqual(lostRunOutcome({ ...run, issueId: null }, 'standalone'), { kind: 'retry', attempt: 2 })
  assert.deepEqual(lostRunOutcome(run, 'task'), { kind: 'retry', attempt: 2 })
  assert.deepEqual(lostRunOutcome({ ...run, attempt: MAX_RUN_ATTEMPTS - 1 }, 'task'), { kind: 'retry', attempt: MAX_RUN_ATTEMPTS })
})

test('the last attempt fails instead, for the person', () => {
  const outcome = lostRunOutcome({ ...run, attempt: MAX_RUN_ATTEMPTS }, 'task')
  assert.equal(outcome.kind, 'failed')
})

test('a lost question continuation never enters cloud recovery', () => {
  for (const questionContinuation of [{ questionId: 'question-1', originSessionId: 'original-session' }, {}]) {
    const outcome = lostRunOutcome({ ...run, questionContinuation }, 'task')
    assert.equal(outcome.kind, 'failed')
    if (outcome.kind === 'failed') assert.match(outcome.error, /original-session.*explicit recovery/)
    assert.deepEqual(lostRunOutcome({ ...run, questionContinuation, stopRequestedAt: new Date() }), { kind: 'stopped' })
  }
  assert.deepEqual(lostRunOutcome({ ...run, questionContinuation: null }, 'task'), { kind: 'retry', attempt: 2 })
})

test('a run the person asked to stop just stops', () => {
  assert.deepEqual(lostRunOutcome({ ...run, stopRequestedAt: new Date() }), { kind: 'stopped' })
})

test('a run without its issue or repository cannot be queued again', () => {
  assert.equal(lostRunOutcome({ ...run, deviceRepoId: null }, 'task').kind, 'failed')
  assert.equal(lostRunOutcome({ ...run, issueId: null }, 'task').kind, 'failed')
})

test('a retry produces a single recovery delta for the latest failure', () => {
  const retry = recoveryNote(3, 'offline')
  assert.match(retry, /attempt 3 of 3/)
  assert.doesNotMatch(retry, /usage limit|preferred model/)
  assert.match(retry, /Do not repeat/)
  const quota = recoveryNote(2, 'quota_exhausted')
  assert.match(quota, /usage limit/)
  assert.doesNotMatch(quota, /attempt 2|preferred model/)
})

test('https and ssh spellings of one remote match', () => {
  const key = 'v2/github.com/alexj11324/mikka'
  for (const url of ['https://github.com/alexj11324/Mikka.git', 'git@github.com:alexj11324/Mikka.git', 'ssh://git@github.com/alexj11324/Mikka']) {
    assert.equal(remoteKey(url), key, url)
  }
  assert.equal(remoteKey('ssh://git@host:2222/team/repo.git'), 'v2/ssh/host/2222/user/git/absolute/team/repo.git')
  assert.throws(() => remoteKey('https://token@github.com/alexj11324/mikka/'))
})

test('a human pause or input wait prevents automatic recovery', () => {
  for (const status of ['paused', 'waiting_input']) {
    assert.equal(lostRunOutcome({ ...run, status }, 'task').kind, 'failed')
    assert.equal(lostRunOutcome({ ...run, status, stopRequestedAt: new Date() }, 'task').kind, 'stopped')
  }
})

test('retries stay on their original primary, side or subagent thread', () => {
  for (const relation of [null, 'side', 'subagent'] as const) {
    assert.deepEqual(retryFields({ id: 'run-1', threadRelation: relation }, 2), { retryOf: 'run-1', attempt: 2, threadRelation: relation })
  }
})

test('a retired thread cannot retry as a primary task or enter cloud recovery', () => {
  const retired = { ...run, id: 'run-1', threadRelation: 'fork' }
  assert.throws(() => retryFields(retired, 2), { code: 'threadCannotContinue' })
  assert.equal(lostRunOutcome(retired, 'task').kind, 'failed')
})
