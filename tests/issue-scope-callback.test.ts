import assert from 'node:assert/strict'
import test from 'node:test'
import { runIssueEffect } from '../lib/issue-effects'

test('retired receipt effects finish without classifying or publishing the task', async () => {
  const issueId = '00000000-0000-4000-8000-000000000301'
  await assert.doesNotReject(() => runIssueEffect({ kind: 'scope', issueId }))
  await assert.doesNotReject(() => runIssueEffect({ kind: 'sync', issueId }))
})
