import test from 'node:test'
import assert from 'node:assert/strict'

import { desktopNotifyQuestions, filterDesktopCandidates, readDesktopNotify, type DesktopCandidate } from './desktop-notifications'

test('whether a transition raises a notification is the Decisions API\'s answer, per candidate', () => {
  const candidates = [
    { id: 'run:a:awaiting:1', kind: 'awaiting' as const, title: 'Ship the desktop app', agent: 'Coordinator' },
    { id: 'run:b:failed:1', kind: 'failed' as const, title: 'Retry flaky job', agent: 'Coordinator' },
  ]
  const questions = desktopNotifyQuestions(candidates)
  assert.deepEqual(questions.map(question => question.name), ['show0', 'show1'])
  assert.match(questions[0].instructions, /is waiting for the person/)
  const answers = new Map([['show0', { type: 'predicate' as const, name: 'show0', probability: 0.2 }], ['show1', { type: 'predicate' as const, name: 'show1', probability: 0.9 }]])
  // A run waiting on the person is not shown just because of its state; a failure the model flags is.
  assert.deepEqual(readDesktopNotify(answers, candidates), ['run:b:failed:1'])
  // No answer shows nothing.
  assert.deepEqual(readDesktopNotify(null, candidates), [])
})

test('mentions and merged pull requests ride the 等你 switch and get their own question', () => {
  const candidates: DesktopCandidate[] = [
    { id: 'a', kind: 'mentioned', title: 'Release crew', agent: 'Sam' },
    { id: 'b', kind: 'merged', title: 'Login fix', agent: 'Codex' },
  ]
  assert.deepEqual(filterDesktopCandidates(candidates, { overrides: { decide: false } }), [])
  assert.deepEqual(filterDesktopCandidates(candidates, { overrides: { decide: true } }), candidates)
  const [mentioned, merged] = desktopNotifyQuestions(candidates)
  assert.match(mentioned!.instructions, /Sam mentioned the person in the group chat "Release crew"/)
  assert.match(merged!.instructions, /pull request of the thread "Login fix" \(Codex\) was just merged/)
})
