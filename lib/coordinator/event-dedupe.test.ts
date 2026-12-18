import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ciSuiteDedupeKey,
  coordinatorEventDedupeKey,
  pullRequestWakeRequestId,
  scheduleDueDedupeKey,
  scheduleResultDedupeKey,
  subagentReportDedupeKey,
  workflowResultDedupeKey,
} from './event-dedupe'
import { verifiedCiSuiteTransport } from './ci-suite-transport'
import {
  artifactSubmittedEvent,
  briefingEvent,
  issueActivityEvent,
  issueAssignedEvent,
  issueStatusEvent,
  runBlockedEvent,
  runFinishedEvent,
  runQuestionEvent,
  runReportEvent,
} from '../coordinator-events'

const SHA = 'A'.repeat(40)

describe('Multi-entry event idempotent deduplication contract', () => {
  it('normalizes CI suite dedupe keys identically across producer and verifier', () => {
    const dedupeKey = ciSuiteDedupeKey({
      runId: 'run-1',
      repository: 'Aspectly-Labs/Mikka',
      headSha: SHA,
      suiteId: 42,
      conclusion: 'failure',
    })
    assert.equal(dedupeKey, `github_ci_suite:run-1:aspectly-labs/mikka:${SHA.toLowerCase()}:42:failure`)
    assert.equal(
      verifiedCiSuiteTransport({
        kind: 'run_report',
        runId: 'run-1',
        botId: 'bot-1',
        dedupeKey,
        observedRun: { id: 'run-1', status: 'succeeded', finishedAt: '2026-12-06T00:00:00Z' },
        payload: {
          source: 'github_ci_suite',
          repository: 'Aspectly-Labs/Mikka',
          pullUrl: 'https://github.com/aspectly-labs/mikka/pull/99',
          suiteHeadSha: SHA,
          suiteId: 42,
          conclusionHint: 'failure',
        },
      }),
      true,
    )
  })

  it('produces deterministic UUIDv8 requestIds for GitHub PR wake redelivery', () => {
    const input = {
      deliveryKey: 'gh-delivery-1',
      preference: 'prReviewComments',
      pullUrl: 'https://github.com/aspectly-labs/mikka/pull/12',
      workspaceId: 'ws-1',
      userId: 'user-1',
    }
    const first = pullRequestWakeRequestId(input)
    const second = pullRequestWakeRequestId(input)
    const different = pullRequestWakeRequestId({ ...input, deliveryKey: 'gh-delivery-2' })
    assert.equal(first, second)
    assert.notEqual(first, different)
    assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/)
  })

  it('builds stable keys for GitHub workflow results, automation schedules, and subagent reports', () => {
    assert.equal(
      workflowResultDedupeKey({
        runId: 'run-1',
        installationId: 10,
        repositoryId: 20,
        workflowId: 33,
        workflowRunId: 44,
        attempt: 1,
        headSha: SHA.toLowerCase(),
      }),
      `github-workflow:run-1:10:20:33:44:1:${SHA.toLowerCase()}`,
    )
    assert.equal(scheduleResultDedupeKey('occ-1'), 'schedule_result:occ-1')
    assert.equal(scheduleDueDedupeKey('occ-1', 2), 'schedule_due:occ-1:2')
    assert.equal(subagentReportDedupeKey('sub-1', 'done'), 'subagent:sub-1:done')
  })

  it('wires canonical dedupe keys into Coordinator, Task Activity, Artifact, Briefing, and Worker events', () => {
    const run = { id: 'run-1', userId: 'u-1', botId: 'b-1', issueId: 'i-1' }
    assert.equal(
      runFinishedEvent({ ...run, kind: 'work', status: 'succeeded', stopReason: 'submitted' }).dedupeKey,
      coordinatorEventDedupeKey({ kind: 'run_finished', runId: 'run-1' }),
    )
    assert.equal(
      issueActivityEvent(
        { id: 'i-1', identifier: 'MIK-1', title: 'Fix' },
        { id: 'b-1', ownerId: 'u-1' },
        { kind: 'comment', key: 'comment:t1:0', actorId: 'u-1', actorName: 'Alex', text: 'hi' },
      ).dedupeKey,
      'issue_activity:i-1:b-1:comment:t1:0',
    )
    assert.equal(
      issueAssignedEvent({ id: 'i-1', ownerId: 'u-1', identifier: 'MIK-1', title: 'Fix', revision: 3 }, { id: 'b-1' }, { name: 'Alex' }).dedupeKey,
      'issue_assigned:i-1:b-1:3',
    )
    assert.equal(
      issueStatusEvent({ status: 'in_progress' }, { id: 'i-1', userId: 'u-1', title: 'Fix', status: 'done', revision: 4 }, 'b-1')?.dedupeKey,
      'issue_done:i-1:4',
    )
    assert.equal(
      briefingEvent({ userId: 'u-1', localDate: '2026-12-06', kind: 'daily', total: 0, counts: {} }, [], null, 'b-1').dedupeKey,
      'daily_briefing:u-1:2026-12-06:daily',
    )
    assert.equal(
      artifactSubmittedEvent({ userId: 'u-1', botId: 'b-1', runId: 'run-1', issueId: 'i-1', authorName: 'Bot' }, { artifactId: 'a-1', version: 2, title: 'Report', kind: 'doc' }).dedupeKey,
      'artifact_submitted:a-1:2',
    )
    assert.equal(runReportEvent(run, 'step 1', 'req-1').dedupeKey, 'run_report:run-1:req-1')
    assert.equal(runQuestionEvent(run, { question: 'which?', requestKey: 'req-2' }).dedupeKey, 'run_question:run-1:req-2')
    assert.equal(runBlockedEvent(run, 'missing env', 'req-3').dedupeKey, 'run_blocked:run-1:req-3')
  })
})
