import assert from 'node:assert/strict'
import test from 'node:test'
import { canReadThread, isReadOnlyForHuman, isThreadRun, projectIssueThreads, threadName, threadQuestionRunId, withRunChain } from './issue-threads'
import type { RunFailure } from '@mikka/protocol/run-failure'
import type { RunChain } from './threads/read'

const make = (id: string, userId = 'teammate', issueId = 'issue') => ({
  id, issueId, userId, status: 'running', prompt: 'Route group replies\nthen run e2e', report: { summary: 'Done' }, error: null,
  createdAt: new Date('2026-01-01'), finishedAt: null, agentName: 'Mikka Backend', harness: 'codex', agentId: 'agent-codex', ownerName: userId === 'viewer' ? 'Me' : 'Lin',
})

test('retired forks are read-only and cannot supply a primary task execution', () => {
  const run = { kind: 'implement' }
  assert.equal(isThreadRun({ ...run, threadRelation: 'fork' }), false)
  assert.equal(isReadOnlyForHuman({ ...run, threadRelation: 'fork' }), true)
  assert.equal(isReadOnlyForHuman({ ...run, threadRelation: 'side' }), false)
  assert.equal(isReadOnlyForHuman({ ...run, independentCheck: true }), true)
  assert.equal(isReadOnlyForHuman({ ...run, threadRelation: 'subagent' }), true)
  assert.equal(isThreadRun(run), true)
})

test('a teammate thread shows whose it is, its status and time, never its content', () => {
  const [team] = projectIssueThreads([make('team')], 'issue', 'viewer', new Set(['teammate', 'viewer']))
  assert.equal(team.ownedByCurrentUser, false)
  assert.equal(team.ownerName, 'Lin')
  assert.equal(team.status, 'running')
  assert.equal(team.detail, null)
  assert.ok(!/Route|Mikka Backend|codex|Done/.test(JSON.stringify(team)))
  assert.equal(canReadThread('teammate', 'viewer', new Set(['teammate', 'viewer'])), false)
})

test('the owner reads their own thread in full', () => {
  const [mine] = projectIssueThreads([make('mine', 'viewer')], 'issue', 'viewer', new Set(['teammate', 'viewer']))
  assert.equal(mine.ownerName, null)
  assert.deepEqual(mine.detail, { name: 'Route group replies', agentName: 'Mikka Backend', harness: 'codex', agentId: 'agent-codex', summary: 'Done', summarySource: 'report', bot: null })
})

test('a stored private title keeps the directory display bounds and stays out of a teammate’s row', () => {
  const row = { ...make('named', 'viewer'), title: 'Triage checkout…' }
  const members = new Set(['viewer', 'teammate'])
  const [owner] = projectIssueThreads([row], 'issue', 'viewer', members)
  assert.equal(owner.detail?.name, 'Triage checkout')
  const [peer] = projectIssueThreads([row], 'issue', 'teammate', members)
  assert.equal(peer.detail, null)
  assert.ok(!JSON.stringify(peer).includes('Triage checkout'))
})

test('the full owner detail identifies an error fallback without exposing private details to teammates', () => {
  const row = { ...make('empty-report', 'viewer'), status: 'succeeded', report: { summary: '' }, error: 'Previous error' }
  const members = new Set(['viewer', 'teammate'])
  const [own] = projectIssueThreads([row], 'issue', 'viewer', members)
  assert.equal(own.detail?.summary, 'Previous error')
  assert.equal(own.detail?.summarySource, 'error')
  const [foreign] = projectIssueThreads([row], 'issue', 'teammate', members)
  assert.equal(foreign.detail, null)
})

test('stopping is shared status metadata and disappears when the daemon acknowledges', () => {
  const row = { ...make('stopping'), stopRequestedAt: new Date('2026-01-01T00:00:01Z') }
  const members = new Set(['viewer', 'teammate'])
  const [live] = projectIssueThreads([row], 'issue', 'viewer', members)
  assert.equal(live.stopping, true)
  assert.equal(live.detail, null)
  assert.ok(!('stopRequestedAt' in live), 'the private timestamp stays out of teammate metadata')
  const [ended] = projectIssueThreads([{ ...row, status: 'stopped' }], 'issue', 'viewer', members)
  assert.equal(ended.stopping, false)
})

test('a Bot display name or Bot identifier cannot replace the thread owner', () => {
  const row = { ...make('bot-run', 'owner'), agentName: 'My Bot', botId: 'viewer' }
  const members = new Set(['owner', 'viewer'])
  const [mine] = projectIssueThreads([row], 'issue', 'owner', members)
  assert.equal(mine.detail?.agentName, 'My Bot')
  const [foreign] = projectIssueThreads([row], 'issue', 'viewer', members)
  assert.equal(foreign.ownedByCurrentUser, false)
  assert.equal(foreign.detail, null)
  assert.equal(canReadThread(row.userId, row.botId, members), false)
})

test('other issues, removed owners and removed viewers see nothing', () => {
  assert.deepEqual(projectIssueThreads([make('other', 'teammate', 'other-issue'), make('removed', 'removed')], 'issue', 'viewer', new Set(['viewer', 'teammate'])), [])
  assert.deepEqual(projectIssueThreads([make('team')], 'issue', 'removed-viewer', new Set(['teammate'])), [])
  assert.equal(canReadThread('teammate', 'removed-viewer', new Set(['teammate'])), false)
  assert.equal(canReadThread('viewer', 'viewer', new Set(['teammate'])), false)
})

test('threads are latest first and bounded to twenty', () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ ...make(String(i)), createdAt: new Date(2026, 0, i + 1) }))
  const result = projectIssueThreads(rows, 'issue', 'viewer', new Set(['viewer', 'teammate']))
  assert.equal(result.length, 20); assert.equal(result[0].id, '29'); assert.equal(result[19].id, '10')
})

test('a thread is named by the first line it was asked, shortened, else by its agent', () => {
  assert.equal(threadName('\n  Fix the board  \nmore', 'Agent'), 'Fix the board')
  assert.equal(threadName('', 'Mikka Backend'), 'Mikka Backend')
  assert.equal(Array.from(threadName('长'.repeat(80), 'x')).length, 12, 'held to the short-title bound, as every surface names it')
})

test('the conversation and activity read the pause reason from the displayed attempt', () => {
  const root = { ...make('root', 'viewer'), status: 'paused', pauseReason: 'quota_exhausted' as const }
  const [thread] = projectIssueThreads([root], 'issue', 'viewer', new Set(['viewer']))
  assert.equal(thread.pauseReason, 'quota_exhausted')
  const tail = { ...thread.attempts[0], runId: 'child', attempt: 2, pauseReason: 'human_control' as const, stopRequestedAt: null }
  const resumed = withRunChain(thread, { threadId: 'work', rootRunId: 'root', latestRunId: 'child', attempts: [
    { ...thread.attempts[0], stopRequestedAt: null }, tail,
  ] })
  assert.equal(resumed.continuation?.pauseReason, 'human_control')
  assert.equal(resumed.attempts[0].pauseReason, 'quota_exhausted')
})

test('a resumed question is one thread: its run chain folds the continuation into the origin row, named as the origin', () => {
  const members = new Set(['viewer'])
  const origin = { ...make('origin', 'viewer'), status: 'succeeded', prompt: 'Speed up the home page', createdAt: new Date('2026-01-01T00:00:00Z') }
  const attempt = (runId: string, n: number, status: string, minute: number) => ({ runId, attempt: n, status, stopRequestedAt: null, createdAt: new Date(`2026-01-01T00:0${minute}:00Z`), finishedAt: null })
  const chain = (status: string): RunChain => ({ threadId: 'work', rootRunId: 'origin', latestRunId: 'next', attempts: [attempt('origin', 1, 'succeeded', 0), attempt('next', 2, status, 5)] })
  // The read path lists chain roots only (lib/threads/read.ts listIssueRunChains); the continuation is an attempt, not a row.
  const threads = projectIssueThreads([origin], 'issue', 'viewer', members).map(thread => withRunChain(thread, chain('queued')))
  assert.deepEqual(threads.map(thread => thread.id), ['origin'])
  assert.equal(threads[0].detail?.name, 'Speed up the home page')
  assert.deepEqual([threads[0].rootRunId, threads[0].latestRunId, threads[0].attempts.map(a => a.runId)], ['origin', 'next', ['origin', 'next']])
  assert.deepEqual(threads[0].continuation, { id: 'next', status: 'queued', outcome: null, stopping: false })
  // Queued continuation: its question is read on the run it resumes, and it reads 运行中, nothing to send or stop yet.
  assert.equal(threadQuestionRunId(threads[0]), 'origin')
  // Started: the continuation (latestRunId) is the live run that send and stop address.
  const [started] = projectIssueThreads([origin], 'issue', 'viewer', members).map(thread => withRunChain(thread, chain('running')))
  assert.equal(threadQuestionRunId(started), null)
  // The continuation ended on a new question: the thread waits again, keyed on the continuation.
  const [asked] = projectIssueThreads([origin], 'issue', 'viewer', members).map(thread => withRunChain(thread, chain('stopped')))
  assert.equal(threadQuestionRunId(asked), 'next')
})

test('a one-run thread is its own chain: the question is read on it once it ended, never while live', () => {
  const [running] = projectIssueThreads([make('solo', 'viewer')], 'issue', 'viewer', new Set(['viewer']))
  assert.deepEqual([running.rootRunId, running.latestRunId, running.continuation], ['solo', 'solo', null])
  assert.equal(threadQuestionRunId(running), null)
  const [ended] = projectIssueThreads([{ ...make('solo', 'viewer'), status: 'stopped' }], 'issue', 'viewer', new Set(['viewer']))
  assert.equal(threadQuestionRunId(ended), 'solo')
})

test('a continuation without its origin in view never shows raw markdown as its name', () => {
  // Its origin is outside the chain's scope (another owner or issue), so it is its own root.
  const [orphan] = projectIssueThreads([{ ...make('next', 'viewer'), prompt: '# Thread question abc' }], 'issue', 'viewer', new Set(['viewer']))
  assert.equal(orphan.detail?.name, 'Thread question abc')
  assert.equal(threadName('## **Ship** it', 'x'), 'Ship it')
})

test('a thread with no task projects as itself, and never into a task\'s list', () => {
  const row = { id: 'run-free', issueId: null, userId: 'owner', status: 'succeeded', prompt: 'Draft the release notes', createdAt: new Date(0), finishedAt: null, agentName: 'Codex', harness: 'codex', ownerName: null, report: null, error: null, stopRequestedAt: null, outcome: null, botColor: null, botShape: null }
  const members = new Set(['owner'])
  assert.deepEqual(projectIssueThreads([row], null, 'owner', members).map(thread => thread.id), ['run-free'])
  assert.deepEqual(projectIssueThreads([row], 'task-1', 'owner', members), [])
})


test('thread lists expose only compact diagnostics, including the latest continuation', () => {
  const failure: RunFailure = { schemaVersion: 1, code: 'run_api_key_invalid', category: 'api_key', provider: 'openai', status: 401,
    providerMessage: 'private provider response', causes: [{ name: 'APIError' }], runId: 'root', appVersion: 'test', occurredAt: '2026-11-07T12:00:00.000Z' }
  const members = new Set(['viewer', 'teammate'])
  const [foreign] = projectIssueThreads([{ ...make('root'), failureDetails: failure }], 'issue', 'viewer', members)
  assert.equal(foreign.failureDetails?.code, 'run_api_key_invalid')
  assert.equal(foreign.detail, null)
  assert.doesNotMatch(JSON.stringify(foreign), /private provider response|APIError/)
  const [own] = projectIssueThreads([{ ...make('root', 'viewer'), failureDetails: failure }], 'issue', 'viewer', members)
  const chain: RunChain = { threadId: 'work', rootRunId: 'root', latestRunId: 'next', attempts: [
    { runId: 'root', attempt: 1, status: 'failed', failureDetails: failure, stopRequestedAt: null, createdAt: new Date(), finishedAt: new Date() },
    { runId: 'next', attempt: 2, status: 'failed', failureDetails: { ...failure, runId: 'next', code: 'run_quota_exceeded', category: 'quota' }, stopRequestedAt: null, createdAt: new Date(), finishedAt: new Date() },
  ] }
  const resumed = withRunChain(own, chain)
  assert.equal(resumed.threadId, 'work')
  assert.equal('threadId' in withRunChain(foreign, chain), false)
  assert.equal(resumed.failureDetails?.code, 'run_quota_exceeded')
  assert.equal(resumed.failureDetails?.runId, 'next')
  assert.doesNotMatch(JSON.stringify(resumed), /private provider response|APIError/)
  const succeeding = withRunChain(own, { ...chain, attempts: [chain.attempts[0], { ...chain.attempts[1], status: 'succeeded', failureDetails: null }] })
  assert.equal(succeeding.failureDetails, null, 'a successful continuation does not retain the root failure')
})

test('only an authorized thread owner sees the runtime-observed model in the task work list', () => {
  const members = new Set(['owner', 'peer'])
  const { prompt: _prompt, report: _report, error: _error, ...base } = make('root', 'owner')
  const row = { ...base, name: 'Conversation', summary: 'Done', observedModel: 'served-v2' }
  assert.equal(projectIssueThreads([row], 'issue', 'owner', members)[0].detail?.observedModel, 'served-v2')
  assert.equal(projectIssueThreads([{ ...row, observedModel: null }], 'issue', 'owner', members)[0].detail?.observedModel, null)
  const [peer] = projectIssueThreads([row], 'issue', 'peer', members)
  assert.equal(peer.detail, null)
  const chain: RunChain = { threadId: 'work', rootRunId: 'root', latestRunId: 'root',
    attempts: [{ ...peer.attempts[0], stopRequestedAt: null, modelLabel: 'served-v2' }] }
  assert.equal(JSON.stringify(withRunChain(peer, chain)).includes('served-v2'), false)
  assert.deepEqual(projectIssueThreads([row], 'issue', 'owner', new Set(['peer'])), [])
})
