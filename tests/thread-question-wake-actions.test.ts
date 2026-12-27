import assert from 'node:assert/strict'
import { afterEach, before, beforeEach, mock, test } from 'node:test'
import { z } from 'zod'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { CodingWorkspaceError } from '@mikka/protocol/coding-workspace'
import { workspaceMembers } from '../lib/db/workspace-schema'
import { ActionFailureError } from '../lib/action-error'
import { RpcConflictError } from '../lib/desktop-rpc/conflict'
import { createDesktopRpc } from '../lib/desktop-rpc/handler'
import { desktopActionSchemas } from '../lib/desktop-rpc/schemas'
import { desktopActionOutputSchemas } from '../lib/desktop-rpc/output-schemas'
import { withDesktopReadSession } from '../lib/desktop-rpc/session'
import { createBrowserRpc } from '../lib/browser-rpc/handler'
import { FactoryError } from '../lib/factory/contract'
import { threadQuestionView } from '../lib/issue-threads'

// Exercise the normal server action, including its cookie/session/owner fence.
// Only persistence and provider boundaries are replaced; no database or VM runs.
const OWNER = 'fixture-owner', ISSUE = '41500000-0000-4000-8000-000000000001'
const ORIGIN = '41500000-0000-4000-8000-000000000002', CHILD = '41500000-0000-4000-8000-000000000003'
const GENERATION = '41500000-0000-4000-8000-000000000004'
const THREAD = '41500000-0000-4000-8000-000000000008'
const FOREIGN = '41500000-0000-4000-8000-000000000007'
const WORKSPACE = '41500000-0000-4000-8000-000000000005'
const REPOSITORY = '41500000-0000-4000-8000-000000000006'
const dialect = new PgDialect()
const failure = { generation: GENERATION, error: 'Original task machine unavailable' }
let viewer = OWNER, requestHeaders = new Headers({ cookie: 'fixture-session' })
let currentStatus = 'queued', selectedRun = CHILD, hostError: Error | null = null
let memberIds: string[] = [], factoryEnabled = true
let questionState: 'resuming' | 'waiting' | null = 'resuming', wakeFailure: typeof failure | null = failure
let gitHistoryFailure: Error | null = null
let gitTurnDiffEnabled = false
let selectedWorkspace: string | null = null
const wakes: unknown[][] = [], reads: unknown[][] = [], ordinary: unknown[][] = [], gitTurnDiffCalls: unknown[][] = []
const revisionFailures: unknown[] = []
afterEach(() => assert.deepEqual(revisionFailures.splice(0), [], 'Live revision SQL cannot fail silently in the wake fixture'))
const pool = { query: async (statement?: string, values?: unknown[]) => {
  if (!gitHistoryFailure && !gitTurnDiffEnabled) return { rows: [], rowCount: 0 }
  assert.equal(statement, 'SELECT "deviceRepoId" FROM agent_runs WHERE id=$1')
  assert.deepEqual(values, [CHILD])
  return { rows: [{ deviceRepoId: REPOSITORY }], rowCount: 1 }
} }
const fixtureRun = () => ({ id: selectedRun, issueId: ISSUE, userId: OWNER, workspaceId: WORKSPACE,
  status: selectedRun === ORIGIN ? 'stopped' : currentStatus, prompt: 'Fixture task', sessionId: null,
  deviceRepoId: null, report: null, error: null, createdAt: new Date(0), finishedAt: null,
  agentName: 'Fixture Bot', harness: 'codex', ownerName: null, stopRequestedAt: null, outcome: null })
const fixtureChain = () => ({ rootRunId: ORIGIN, latestRunId: CHILD,
  attempts: [ORIGIN, CHILD].map((runId, i) => ({ runId, attempt: i + 1, status: i ? currentStatus : 'stopped', createdAt: new Date(i), finishedAt: null, stopRequestedAt: null })) })
function selection(rows: unknown[]) {
  const query = Promise.resolve(rows)
  Object.assign(query, { from: () => query, innerJoin: () => query, leftJoin: () => query, where: () => query,
    orderBy: () => query, limit: () => query })
  return query
}
const stub = (path: string, namedExports: Record<string, unknown>) => mock.module(new URL(path, import.meta.url).href, { namedExports })
let actions: typeof import('../app/actions/agents')
before(async () => {
  mock.module('@/lib/server-runtime/headers', { namedExports: { headers: async () => requestHeaders } })
  stub('../lib/auth.ts', { auth: { api: { getSession: async () => ({ user: { id: viewer }, session: { id: 'fixture-human-session' } }) } } })
  stub('../lib/db/index.ts', { pool, db: {
    async execute(query: SQL) {
      const { sql, params } = dialect.sqlToQuery(query)
      assert.match(sql, /root\.id=\$1 AND root\."userId"=r\."userId"\s+AND root\."workspaceId" IS NOT DISTINCT FROM r\."workspaceId" AND root\."issueId" IS NOT DISTINCT FROM r\."issueId"\s+AND root\.thread_id IS NOT DISTINCT FROM r\.thread_id/)
      assert.match(sql, /r\.id=\$2 AND r\."userId"=\$3\s+AND r\."issueId" IS NOT DISTINCT FROM \$4::uuid/)
      assert.deepEqual(params, [ORIGIN, CHILD, OWNER, ISSUE])
      return { rows: [{ independentCheck: false, subagent: false, kind: 'implement', threadRelation: null,
        repositoryAvailable: false, harness: 'codex', issueId: ISSUE, stopRequestedAt: null, status: currentStatus }] }
    },
    select: (fields: Record<string, unknown>) => {
      if ('prompt' in fields) return selection([fixtureRun()])
      if ('summary' in fields) {
        const { prompt, report: _report, error: _error, ...row } = fixtureRun()
        return selection([{ ...row, name: prompt, summary: null }])
      }
      if ((gitHistoryFailure || gitTurnDiffEnabled) && 'userId' in fields && 'workspaceId' in fields) return selection([fixtureRun()])
      return selection('id' in fields ? memberIds.map(id => ({ id })) : [])
    },
  } })
  stub('../lib/db/request-scope.ts', {
    inDatabaseTransaction: () => false,
    withoutDatabaseClient: (work: () => unknown) => work(),
    pool: { async query(sql: string, params: [string[], string[]]) {
      try {
        assert.equal(sql.replace(/\s+/g, ' ').trim(), 'SELECT r.kind, r.id::text AS id, r.revision FROM live_revisions r JOIN unnest($1::text[], $2::uuid[]) AS t(k, i) ON r.kind = t.k AND r.id = t.i')
        assert.deepEqual(params[0], ['run', 'thread'])
        assert.equal(params[1].length, 2); assert.equal(params[1][0], params[1][1])
        return { rows: params[0].flatMap((kind, index) => [ORIGIN, CHILD].includes(params[1][index])
          ? [{ kind, id: params[1][index], revision: '7' }] : []) }
      } catch (error) { revisionFailures.push(error); throw error }
    } },
  })
  stub('../lib/workspace-db.ts', { workspaceDb: { select: () => ({ from: (table: unknown) => {
    assert.equal(table, workspaceMembers)
    return { where: (condition: SQL) => {
      const query = dialect.sqlToQuery(condition)
      assert.ok(query.params.includes(WORKSPACE)); assert.ok(query.params.includes('active'))
      return selection([OWNER, ...memberIds].map(id => ({ id })))
    } }
  } }) }, workspacePool: pool })
  stub('../lib/workspace-access.ts', { loadWorkspaceContext: () => {
    assert.ok(gitHistoryFailure || gitTurnDiffEnabled || selectedWorkspace, 'workspace selection outside a scoped thread fixture')
    return { workspace: { id: selectedWorkspace ?? WORKSPACE } }
  } })
  stub('../lib/api-auth.ts', {
    getApiSession: () => {
      assert.ok(gitHistoryFailure || gitTurnDiffEnabled, 'API session outside the Git history fixture')
      return { user: { id: OWNER }, session: { id: 'fixture-human-session' } }
    },
  })
  stub('../lib/coding-workspace/git/service.ts', { listRunGitHistory: (_dependencies: unknown, actor: unknown, run: string, repo: string) => {
    assert.deepEqual(actor, { userId: OWNER, workspaceId: WORKSPACE, credential: { kind: 'session', id: 'fixture-human-session' } })
    assert.equal(run, CHILD)
    assert.equal(repo, REPOSITORY)
    assert.ok(gitHistoryFailure)
    throw gitHistoryFailure
  } })
  stub('../lib/coding-workspace/diff/service.ts', { diffPage: async (...args: unknown[]) => {
    assert.ok(gitTurnDiffEnabled)
    gitTurnDiffCalls.push(args)
    return { ok: true, fixture: 'turn-diff' }
  } })
  stub('../lib/deployment-switches.ts', { deploymentSwitch: () => factoryEnabled })
  stub('../lib/issue-access.ts', { requireIssueAccessWithoutBody: async () => ({ issue: { id: ISSUE, userId: OWNER, workspaceId: WORKSPACE }, user: { id: viewer } }) })
  stub('../lib/device-link.ts', { issueDeviceToken: () => assert.fail('no device token') })
  stub('../lib/device-presence.ts', { deviceOnlineStates: () => assert.fail('no device selection') })
  stub('../lib/device-removal.ts', {
    removeOwnedDevice: () => assert.fail('no device removal'),
    renameOwnedDevice: () => assert.fail('no rename'),
    setOwnedDeviceDescription: () => assert.fail('no device description change'),
    setOwnedDeviceEnabled: () => assert.fail('no device scheduling change'),
  })
  stub('../lib/device-management.ts', { enqueueDeviceCommand: () => assert.fail('no device command') })
  stub('../lib/coordinator/store.ts', { citationSources: () => ({}) })
  stub('../lib/agent-runs.ts', { requestRunStop: () => assert.fail('no run stop') })
  stub('../lib/thread-continue.ts', { sendThreadMessage: async (...args: unknown[]) => { ordinary.push(args); return { runId: CHILD, continued: false } } })
  stub('../lib/thread-chunks.ts', { readThreadChunks: async () => ({ chunks: [], cursor: null, append: false }), threadChunkCursor: z.unknown() })
  const questionStates = () => questionState ? new Map([[ORIGIN, questionState]]) : new Map()
  stub('../lib/issue-thread-questions.ts', {
    threadQuestionStates: async () => questionStates(),
    // #1236: the thread actions read the state together with its next answer deadline.
    readThreadQuestionState: async () => ({ states: questionStates(), deadline: null }),
  })
  stub('../lib/threads/read.ts', {
    listIssueRunChains: async () => [fixtureChain()], readRunChain: async () => fixtureChain(),
    readThreadRunIds: async (_pool: unknown, owner: string, run: string) => {
      assert.equal(owner, OWNER)
      assert.ok([ORIGIN, CHILD].includes(run))
      return { rootRunId: ORIGIN, runIds: [ORIGIN, CHILD], threadId: THREAD }
    },
    readThreadRootRunId: () => assert.fail('environment reads outside wake fixture'),
    readRunChainCheckpoint: () => assert.fail('checkpoint reads outside wake fixture'),
  })
  stub('../lib/run-quota-view.ts', { threadQuotaView: async () => null, threadModelFallbackState: async () => null })
  stub('../lib/factory/questions/wake.ts', {
    questionWakeFailure: async (...args: unknown[]) => { reads.push(args); return wakeFailure },
    retryQueuedQuestionWake: async (...args: unknown[]) => { wakes.push(args); if (hostError) throw hostError; return { runId: CHILD, continued: false } },
  })
  actions = await import('../app/actions/agents')
})
beforeEach(() => {
  viewer = OWNER; requestHeaders = new Headers({ cookie: 'fixture-session' }); currentStatus = 'queued'; selectedRun = CHILD; hostError = null
  memberIds = []; factoryEnabled = true; questionState = 'resuming'; wakeFailure = failure
  gitHistoryFailure = null; gitTurnDiffEnabled = false; selectedWorkspace = null; gitTurnDiffCalls.length = 0
  wakes.length = reads.length = ordinary.length = 0
})
const retry = (extra: Record<string, unknown> = {}) => actions.sendIssueThreadReply({ issueId: ISSUE, runId: CHILD,
  text: 'Retry', retryOriginalSession: true, questionWakeGeneration: GENERATION, ...extra } as Parameters<typeof actions.sendIssueThreadReply>[0])
const refused = (code: string) => (error: unknown) => error instanceof ActionFailureError && error.code === code

test('thread Git history exposes only an older cursor conflict as a typed action response', async () => {
  const conflict = new CodingWorkspaceError('workspace_version_conflict')
  gitHistoryFailure = conflict
  await assert.rejects(actions.getThreadGitHistory(ISSUE, CHILD, { cursor: 'fixture-old-head:20' }), error =>
    error instanceof RpcConflictError && error.code === conflict.code && error.cause === conflict)
  await assert.rejects(actions.getThreadGitHistory(ISSUE, CHILD), error => error === conflict)
  const unexpected = new Error('fixture transport failure')
  gitHistoryFailure = unexpected
  await assert.rejects(actions.getThreadGitHistory(ISSUE, CHILD, { cursor: 'fixture-old-head:20' }), error => error === unexpected)
})

test('thread Git turn diff admits only attempts of the same chain before reading diff content', async () => {
  gitTurnDiffEnabled = true
  assert.deepEqual(await actions.getThreadGitTurnDiff(ISSUE, CHILD, { turnRunId: ORIGIN }), { ok: true, fixture: 'turn-diff' })
  assert.equal(gitTurnDiffCalls.length, 1)
  assert.equal(gitTurnDiffCalls[0]?.[2], ORIGIN)
  assert.deepEqual(gitTurnDiffCalls[0]?.[4], { selection: { source: 'checkpoint' }, limit: undefined })
  gitTurnDiffCalls.length = 0
  assert.equal(await actions.getThreadGitTurnDiff(ISSUE, CHILD, { turnRunId: FOREIGN }), null)
  assert.deepEqual(gitTurnDiffCalls, [])
})

test('browser and desktop RPC answer the scoped Git history conflict with 409 and its public code', async () => {
  const name = 'agents.getThreadGitHistory'
  const routeOptions = {
    scope: async (_owner: string, work: () => Promise<Response>) => work(),
    actions: { [name]: {
      args: desktopActionSchemas[name],
      invoke: ([issueId, runId, input]: never[]) => actions.getThreadGitHistory(issueId, runId, input),
    } },
    error: () => ({ status: 500, code: 'desktop_rpc_failed' }),
  }
  const origin = 'https://app.example'
  const request = (path: string, headers: Record<string, string>) => new Request(`${origin}/mikka/api/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ version: 1, action: name, args: [ISSUE, CHILD, { cursor: 'fixture-old-head:20' }] }),
  })
  const bearer = 'A'.repeat(32)
  const desktop = createDesktopRpc({ ...routeOptions, authenticate: async headers => headers.get('authorization') === `Bearer ${bearer}` ? OWNER : null })
  const browser = createBrowserRpc({ ...routeOptions, trustedBaseURL: origin, authenticate: async headers => headers.get('cookie') === 'session=fixture' ? OWNER : null })
  gitHistoryFailure = new CodingWorkspaceError('workspace_version_conflict')
  const desktopResponse = await desktop(request('desktop/rpc', { authorization: `Bearer ${bearer}` }))
  const browserResponse = await browser(request('rpc', { origin, 'x-mikka-rpc': '1', cookie: 'session=fixture' }))
  for (const [response, vary] of [[desktopResponse, 'Authorization'], [browserResponse, 'Cookie']] as const) {
    assert.equal(response.status, 409)
    assert.equal(response.headers.get('vary'), vary)
    assert.deepEqual(await response.json(), { version: 1, ok: false, error: { code: 'workspace_version_conflict' } })
  }
})

test('Owner Retry sends the observed generation to the same-child wake service without replaying a message', async () => {
  assert.deepEqual(await retry(), { sent: true, runId: CHILD, continued: false })
  assert.deepEqual(wakes, [[pool, { userId: OWNER, sessionId: 'fixture-human-session' }, CHILD, GENERATION]])
  assert.deepEqual(ordinary, [])
})

test('the shared RPC admits an explicit Goal only for the authenticated thread owner', async () => {
  const action = 'agents.sendIssueThreadReply'
  const registry = { [action]: {
    args: desktopActionSchemas[action],
    result: desktopActionOutputSchemas[action],
    invoke: ([input]: never[]) => actions.sendIssueThreadReply(input),
  } }
  const origin = 'https://app.example'
  const bearer = 'A'.repeat(32)
  const browser = createBrowserRpc({ actions: registry, trustedBaseURL: origin,
    scope: async (_owner: string, work) => work(), authenticate: async headers => headers.has('cookie') ? OWNER : null })
  const desktop = createDesktopRpc({ actions: registry, authenticate: async headers => headers.get('authorization') === `Bearer ${bearer}` ? OWNER : null,
    scope: async (owner, work) => withDesktopReadSession({ session: { id: 'fixture-human-session' }, user: { id: owner } }, { fresh: true, refresh: assert.fail }, work) })
  const objective = 'Verify the complete goal.'
  const goal = { tokenBudget: 1_000 }
  selectedWorkspace = WORKSPACE
  const request = (path: string, headers: Record<string, string>, input: Record<string, unknown> = {}) => new Request(`${origin}/mikka/api/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ version: 1, action, args: [{
      issueId: ISSUE, runId: CHILD, expectedOwnerId: OWNER, expectedWorkspaceId: WORKSPACE,
      text: objective, requestId: GENERATION, goal, ...input,
    }] }),
  })
  const browserHeaders = { origin, 'x-mikka-rpc': '1', cookie: 'session=fixture' }
  const desktopHeaders = { authorization: `Bearer ${bearer}` }
  const denied = await browser(request('rpc', browserHeaders, { expectedOwnerId: 'another-owner' }))
  assert.equal((await denied.json()).result.error, 'authRequired')
  assert.equal((await browser(request('rpc', browserHeaders, { goal: { tokenBudget: 0 } }))).status, 400)
  assert.deepEqual(ordinary, [])
  const first = await browser(request('rpc', browserHeaders))
  requestHeaders = new Headers(desktopHeaders)
  const second = await desktop(request('desktop/rpc', desktopHeaders))
  for (const response of [first, second]) {
    assert.equal(response.status, 200)
    assert.deepEqual((await response.json()).result, { sent: true, runId: CHILD, continued: false })
  }
  assert.deepEqual(ordinary, Array(2).fill([OWNER, CHILD, objective, { source: 'human', sessionId: 'fixture-human-session' },
    GENERATION, undefined, undefined, undefined, undefined, undefined, { id: GENERATION, objective, ...goal }]))
})

test('a wake generation cannot grant an ordinary Send or carry an unvalidated identifier', async () => {
  for (const extra of [{ retryOriginalSession: undefined }, { questionWakeGeneration: 'invalid' },
    { questionWakeGeneration: null }, { requestId: GENERATION }]) {
    assert.equal((await retry(extra)).error, 'validationGeneric')
  }
  assert.deepEqual(wakes, []); assert.deepEqual(ordinary, [])
})

test('foreign readers and bearer-only callers cannot request the original-machine wake', async () => {
  viewer = 'someone-else'
  assert.equal((await retry()).error, 'runNotFound')
  viewer = OWNER; requestHeaders = new Headers({ authorization: 'Bearer fixture', cookie: 'fixture-session' })
  assert.equal((await retry()).error, 'authRequired')
  requestHeaders = new Headers()
  assert.equal((await retry()).error, 'authRequired')
  assert.deepEqual(wakes, []); assert.deepEqual(ordinary, [])
})

test('a stale generation refused by the host never falls through to ordinary dispatch or answer recovery', async () => {
  hostError = new FactoryError('factoryQuestionStale')
  assert.equal((await retry()).error, 'threadRecoveryUnavailable')
  assert.equal(wakes.length, 1); assert.deepEqual(ordinary, [])
})

test('the owner detail reads only the current queued question child failure, preserving its queued state', async () => {
  selectedRun = ORIGIN
  const detail = await actions.getIssueThread(ISSUE, ORIGIN)
  assert.deepEqual(detail.live?.revisions, { [`run:${ORIGIN}`]: 7, [`thread:${ORIGIN}`]: 7 })
  assert.deepEqual(reads, [[pool, OWNER, CHILD]])
  assert.deepEqual(detail.thread.questionWake, failure)
  assert.equal(detail.thread.retryAvailable, true, 'the host-confirmed queued wake keeps its explicit Retry')
  assert.equal(detail.thread.replyAvailable, true, 'the existing resuming state, not ordinary continuation, controls Send')
  assert.equal(detail.thread.error, failure.error)
  assert.equal(detail.thread.continuation?.status, 'queued')
  assert.equal(detail.thread.question, 'resuming')
  assert.deepEqual(wakes, [])
})

test('claimed children and a foreign thread do not read or expose wake recovery receipts', async () => {
  selectedRun = ORIGIN; currentStatus = 'running'
  const detail = await actions.getIssueThread(ISSUE, ORIGIN)
  assert.equal(detail.thread.questionWake ?? null, null)
  assert.deepEqual(reads, [])
  viewer = 'someone-else'
  await assert.rejects(actions.getIssueThread(ISSUE, ORIGIN), refused('runNotFound'))
  assert.deepEqual(reads, [])
})

test('the task list and open detail show the same failed wake for the same queued child', async () => {
  selectedRun = ORIGIN
  const [listed] = (await actions.pollIssueThreads(ISSUE)).threads
  assert.equal(threadQuestionView(listed).status, 'failed', 'the list must not say Running beside a blocked detail')
  const detail = await actions.getIssueThread(ISSUE, ORIGIN)
  assert.deepEqual(threadQuestionView(listed), threadQuestionView(detail.thread))
  assert.deepEqual(listed.questionWake, failure)
  assert.equal(listed.question, 'resuming')
  assert.equal(listed.latestRunId, CHILD)
  assert.equal(listed.continuation?.status, 'queued')
  assert.equal(listed.attempts.at(-1)?.status, 'queued', 'the view does not rewrite the run')
  assert.deepEqual(reads, [[pool, OWNER, CHILD], [pool, OWNER, CHILD]])
  assert.deepEqual(wakes, []); assert.deepEqual(ordinary, [])
})

test('an owner list keeps a queued question running when the host has no failed wake', async () => {
  selectedRun = ORIGIN; wakeFailure = null
  const [listed] = (await actions.pollIssueThreads(ISSUE)).threads
  assert.equal(threadQuestionView(listed).status, 'running')
  assert.equal(listed.questionWake ?? null, null)
  assert.deepEqual(reads, [[pool, OWNER, CHILD]])
})

test('the list never reads a wake receipt for waiting, ordinary, claimed or disabled question flows', async () => {
  selectedRun = ORIGIN
  for (const state of ['waiting', null] as const) {
    questionState = state
    const [listed] = (await actions.pollIssueThreads(ISSUE)).threads
    assert.equal(listed.questionWake ?? null, null)
    assert.deepEqual(reads, [])
  }
  questionState = 'resuming'; currentStatus = 'running'
  assert.equal((await actions.pollIssueThreads(ISSUE)).threads[0].questionWake ?? null, null)
  assert.deepEqual(reads, [])
  currentStatus = 'queued'; factoryEnabled = false
  assert.equal((await actions.pollIssueThreads(ISSUE)).threads[0].questionWake ?? null, null)
  assert.deepEqual(reads, [])
})

test('a collaborator may see the list row without receiving the owner wake receipt', async () => {
  selectedRun = ORIGIN; viewer = 'collaborator'; memberIds = [viewer]
  const [listed] = (await actions.pollIssueThreads(ISSUE)).threads
  assert.equal(listed.ownedByCurrentUser, false)
  assert.equal(listed.detail, null)
  assert.equal(listed.question, null)
  assert.equal(listed.questionWake ?? null, null)
  assert.deepEqual(reads, []); assert.deepEqual(wakes, [])
})
