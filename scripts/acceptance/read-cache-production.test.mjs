import assert from 'node:assert/strict'
import test from 'node:test'
import { cacheReadActions, readRpcActions } from '@mikka/protocol/renderer-actions'
import { READ_ACTIONS } from './read-cache.mjs'
import { rpcReadRequest } from './read-action-transport.mjs'
import { decode, encode } from '../../lib/desktop-rpc/wire.ts'
import { SCENARIOS, attestProductionReadCache, mergeReadChat, mergeReadList, productionGuard, productionOutcome,
  productionRequestAllowed, publicFailure, runProductionReadCache } from './read-cache-production.mjs'

const APP = 'a'.repeat(40), OTHER = 'b'.repeat(40), NOW = Date.parse('2026-11-05T12:00:00Z')
const ORIGIN = 'https://app.aspectlylabs.com', REPOSITORY = 'aspectly-labs/Mikka'
const id = n => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const OWNER = 'synthetic-smoke-owner', WORKSPACE = id(1), BOT = id(2), TASK = id(3)
const EMAIL = 'fixture+mikka-smoke-owner@example.invalid', PASSWORD = 'SYNTHETIC-PASSWORD-NOT-EVIDENCE'
const COOKIE = 'SYNTHETIC-COOKIE-NOT-EVIDENCE', PRIVATE = 'PRIVATE-CONTENT-NOT-EVIDENCE'
const V1 = '1'.repeat(32), V2 = '2'.repeat(32), PREFIX = '3'.repeat(32)
const refs = cacheReadActions
const env = () => ({ GITHUB_REPOSITORY: REPOSITORY, GITHUB_SHA: APP, GITHUB_REF: 'refs/heads/main',
  GITHUB_EVENT_NAME: 'workflow_dispatch', GH_TOKEN: 'SYNTHETIC-GH-TOKEN', SMOKE_OWNER_EMAIL: EMAIL, SMOKE_OWNER_PASSWORD: PASSWORD })
const event = () => ({ repository: { full_name: REPOSITORY }, inputs: { application_sha: APP } })
const repositoryApi = `https://api.github.com/repos/${REPOSITORY}`
const webRelease = () => ({ id: 10, name: 'Web deploy', path: '.github/workflows/web-deploy.yml',
  url: `${repositoryApi}/actions/runs/10`, event: 'push', head_branch: 'main', head_sha: APP,
  repository: { full_name: REPOSITORY }, head_repository: { full_name: REPOSITORY }, status: 'completed', conclusion: 'success' })
const automaticEnv = () => ({ ...env(), GITHUB_EVENT_NAME: 'workflow_run' })
const automaticEvent = () => ({ action: 'completed', repository: { full_name: REPOSITORY }, workflow_run: webRelease() })
const issue = () => ({ number: 1372, url: `${repositoryApi}/issues/1372`, repository_url: repositoryApi, state: 'open' })
const noCredentials = values => new Proxy(values, { get(target, key) {
  if (String(key).startsWith('SMOKE_')) assert.fail('smoke credentials accessed before authorization')
  return target[key]
} })
const attestation = () => ({ purpose: 'production-readiness', status: 'partial', repository: REPOSITORY,
  applicationSha: APP, driverRevision: APP, mode: 'readonly', metadataReadAuthorized: true, executionReady: false,
  runtime: { status: 'unproven', code: 'release_missing', sourceCommit: null, workerSha: null },
  checkedAt: new Date(NOW).toISOString() })
const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } })
const rpc = value => json({ version: 1, ok: true, result: encode(value) })
// The public action list of the Vite web release (apps/frontend/scripts/build.mjs).
const manifest = { version: 1, target: 'web', usedActions: Object.values(readRpcActions) }
const row = value => ({ id: value, title: PRIVATE })
const position = (value, revision = V1) => ({ id: value, version: revision })
const live = () => ({ ownerId: OWNER, workspaceId: WORKSPACE, selectedWorkspaceId: WORKSPACE })
const requestCookies = value => new Map((value ?? '').split('; ').filter(Boolean).map(part => {
  const at = part.indexOf('=')
  return [part.slice(0, at), part.slice(at + 1)]
}))

function fixture(options = {}) {
  const calls = [], actions = [], counts = new Map()
  let versions = 0
  const list = (name, read, args) => {
    const ids = name === 'syncIssueList' ? [TASK, id(4)] : name === 'syncThreadList' ? [id(5), id(6)] : [id(7), id(8)]
    const changed = options.changed && read >= 2, current = changed ? V2 : V1
    const offset = name === 'pollIssueActivityPage' ? 1 : 0
    if (read === 1 || args[offset] == null && args[offset + 1] == null) return {
      version: current,
      items: ids.map(value => ({ ...row(value), ...(options.rejectedNonChat ? { credential: PRIVATE } : {}) })),
      positions: ids.map(value => position(value, current)), live: live(),
    }
    if (changed && read === 2) return { version: current, delta: true, items: [row(ids[0]), row(id(9))],
      positions: [position(ids[0], V2), position(id(9), V2)], live: live() }
    if (changed && read === 4) return { version: current, delta: true, items: [], positions: [position(ids[0], V2)], live: live() }
    if (args[offset] == null && Array.isArray(args[offset + 1])) {
      const positions = (changed ? [ids[0]] : ids).map(value => position(value, current))
      const previous = new Map(args[offset + 1].map(value => [value.id, value.version]))
      return { version: current, delta: true, positions,
        items: positions.filter(value => previous.get(value.id) !== value.version).map(value => row(value.id)), live: live() }
    }
    return { version: current, unchanged: true, live: live() }
  }
  const respond = async (input, init = {}) => {
    const url = new URL(input), headers = new Headers(init.headers), method = init.method ?? 'GET'
    calls.push({ path: url.pathname + url.search, method, cookie: headers.get('cookie'), body: init.body, release: headers.get('x-deployment-id') })
    assert.equal(url.origin, ORIGIN)
    assert.equal(init.redirect, 'error')
    assert.equal(headers.get('authorization'), null, 'a GitHub token never reaches the application')
    if (url.pathname === '/mikka/api/version') return json({ build: ++versions === options.buildChangeAt ? OTHER : APP,
      apiBuild: versions >= (options.apiChangeAt ?? Infinity) ? OTHER : APP })
    if (url.pathname === '/mikka/api/auth/sign-in/email') {
      assert.equal(headers.get('cookie'), null, 'the driver cannot inherit another session')
      assert.deepEqual(JSON.parse(init.body), { email: EMAIL, password: PASSWORD })
      return json({}, options.loginStatus ?? 200, { 'set-cookie': `better-auth.session_token=${COOKIE}; Path=/; HttpOnly; Secure` })
    }
    assert.equal(requestCookies(headers.get('cookie')).get('better-auth.session_token'), options.sessionCookie?.() ?? COOKIE)
    if (!options.responseCookies) assert.equal(headers.get('cookie'), `better-auth.session_token=${COOKIE}`)
    if (url.pathname === '/mikka/api/auth/sign-out') return json({}, options.logoutStatus ?? 200)
    if (url.pathname === '/mikka/api/auth/get-session') return json({ user: { id: OWNER, email: options.foreignEmail ? 'other@example.invalid' : EMAIL } })
    if (url.pathname === '/mikka/api/bots') {
      if (options.redirect) return new Response('', { status: 302, headers: { location: 'https://foreign.invalid/private' } })
      if (options.requestError) throw new Error(PASSWORD + COOKIE + PRIVATE)
      return json(options.noBot ? [] : [{ id: BOT, ownerId: options.foreignBot ? 'other-owner' : OWNER, workspaceId: WORKSPACE, name: PRIVATE }])
    }
    if (url.pathname === '/mikka/api/settings/issue-prefix') return json({ suggested: PRIVATE, teamKeys: [PRIVATE] })
    if (url.pathname === '/mikka/api/rpc' && method === 'POST') {
      const body = JSON.parse(init.body), name = READ_ACTIONS.find(value => refs[value] === body.action)
      assert.ok(name, 'only a server cache read action can be invoked')
      assert.equal(headers.get('x-mikka-rpc'), '1')
      const args = decode(body.args), read = (counts.get(name) ?? 0) + 1
      counts.set(name, read); actions.push({ name, args, read })
      assert.match(headers.get('traceparent'), /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
      if (options.accessLost && name === 'pollIssue') return rpc({ error: 'issueNotFound' })
      if (name === 'syncIssueList' || name === 'syncThreadList') return rpc({ snapshot: options.noTask && name === 'syncIssueList'
        ? { version: V1, items: [], positions: [], live: live() } : list(name, read, args) })
      if (name === 'pollIssueActivityPage') {
        const current = options.changed && read >= 2 ? V2 : V1
        if (args[1] === current) return rpc({ viewerId: OWNER, snapshot: { version: current, unchanged: true } })
        return rpc({ viewerId: OWNER, snapshot: { version: current, hasMore: false, predecessor: null,
          items: [id(7), id(8)].map((value, index) => ({ id: value, revision: index + 1,
            ...(options.rejectedNonChat ? { credential: PRIVATE } : {}) })), live: live() } })
      }
      if (name === 'loadEarlierIssueActivity') {
        assert.deepEqual(args, [TASK, 2, id(8)])
        return rpc({ viewerId: OWNER, page: { items: [], hasMore: false, predecessor: null, cursor: null } })
      }
      if (name === 'pollIssue') {
        const current = options.changed && read >= 2 ? V2 : V1
        return rpc({ viewerId: options.foreignViewer ? 'foreign' : OWNER, version: current,
          ...(args[1] === current ? { unchanged: true } : { issue: { id: TASK, title: PRIVATE, content: {
            type: 'doc', content: PRIVATE, ...(options.rejectedNonChat ? { attrs: { integrationPayload: PRIVATE } } : {}),
          } } }) })
      }
      const current = options.changed && read >= 2 ? V2 : V1
      const cursor = (options.toolMetadata ? 4 : 2) + (options.changed && read >= 2 ? 1 : 0), previous = args[2]
      if (args[1] === current) return rpc({ chat: { botId: BOT, version: current, cursor, unchanged: true, live: live() } })
      const after = previous?.after ?? -1
      const failedTool = ['errorCode', 'errorDetail'].includes(options.toolMetadata)
      return rpc({ chat: { botId: BOT, version: current, cursor, live: live(), sources: {}, artifacts: {},
        items: Array.from({ length: cursor }, (_, index) => ({ position: index + 1, from: index === 2 ? 'person' : 'coordinator', text: PRIVATE,
          ...(options.toolMetadata && index === 0 ? { activity: { tools: [{ call: 'tool-call', name: 'github_call', state: failedTool ? 'error' : 'done', at: 1, [options.toolMetadata]: PRIVATE }] } } : {}),
        })).filter(item => item.position > after && !(options.toolMetadata && item.position === 2)),
        continuation: { after: cursor - 1, cursor, prefix: PREFIX },
        ...(previous?.restoreToolMetadata ? { toolMetadata: { baseCursor: previous.cursor, prefix: previous.prefix, rows: options.incompleteMetadata ? [] : [
          { position: 1, parts: [{ ordinal: 1, type: 'tool-call', toolCallId: 'tool-call', toolName: 'github_call',
            ...(options.toolMetadata === 'target' ? { target: PRIVATE } : {}), ...(options.toolMetadata === 'displayName' ? { operationName: PRIVATE } : {}) }] },
          { position: 2, parts: [{ ordinal: 1, type: 'tool-result', toolCallId: 'tool-call', status: failedTool ? 'error' : 'done',
            ...(failedTool ? { [options.toolMetadata]: PRIVATE } : {}) }] },
        ] } } : {}),
        ...(previous ? { after, baseCursor: previous.cursor, metadataRefresh: true } : {}) } })
    }
    if (url.pathname === '/mikka' || url.pathname === '/mikka/settings') return new Response('<script type="module" src="/mikka/assets/index-realbuild.js'
      + (options.pin ? '?dpl=' + options.pin : '') + '"></script>')
    if (url.pathname === '/mikka/renderer-manifest.json') return json(manifest)
    assert.fail('unexpected request')
  }
  const fetchImpl = async (input, init = {}) => {
    const response = await respond(input, init)
    for (const cookie of options.responseCookies?.({ url: new URL(input), method: init.method ?? 'GET', response }) ?? [])
      response.headers.append('set-cookie', cookie)
    return response
  }
  return { calls, actions, run: args => runProductionReadCache({ env: env(), event: event(), attestation: attestation(), fetchImpl, now: options.now ?? (() => NOW), ...args }) }
}

test('manual triggers require main', () => {
  assert.deepEqual(productionGuard(env(), event()), { applicationSha: APP, driverRevision: APP, mode: 'readonly' })
  for (const change of [{ GITHUB_EVENT_NAME: 'push' }, { GITHUB_REF: 'refs/heads/acceptance/proactive-1157-1163' },
    { GITHUB_EVENT_NAME: 'pull_request' }, { GITHUB_REPOSITORY: 'foreign/repo' }, { GITHUB_REPOSITORY: 'alexj11324/Mikka' }])
    assert.throws(() => productionGuard({ ...env(), ...change }, event()), /trigger_rejected/)
  for (const full_name of ['foreign/repo', 'alexj11324/Mikka'])
    assert.throws(() => productionGuard(env(), { ...event(), repository: { full_name } }), /trigger_rejected/)
  assert.throws(() => productionGuard(env(), { ...event(), inputs: { application_sha: APP, mode: 'active' } }), /trigger_rejected/)
})

test('workflow_run accepts only the real successful same-repository main push Web deploy event', () => {
  assert.deepEqual(productionGuard(automaticEnv(), automaticEvent()), {
    applicationSha: APP, driverRevision: APP, mode: 'readonly', trigger: 'workflow_run',
  })
  for (const patch of [{ id: -1 }, { id: 11 }, { name: 'Other deploy' }, { path: '.github/workflows/untrusted.yml' },
    { url: 'https://api.github.com/repos/foreign/repo/actions/runs/10' }, { event: 'pull_request' }, { event: 'workflow_dispatch' },
    { head_branch: 'feature' }, { head_sha: OTHER }, { repository: { full_name: 'foreign/repo' } },
    { head_repository: { full_name: 'foreign/repo' } }, { status: 'in_progress' }, { conclusion: 'failure' }])
    assert.throws(() => productionGuard(automaticEnv(), { ...automaticEvent(), workflow_run: { ...webRelease(), ...patch } }), /trigger_rejected/)
  for (const patch of [{ GITHUB_REF: 'refs/heads/other' }, { GITHUB_REPOSITORY: 'foreign/repo' }, { GITHUB_SHA: OTHER }])
    assert.throws(() => productionGuard({ ...automaticEnv(), ...patch }, automaticEvent()), /trigger_rejected/)
  assert.throws(() => productionGuard(automaticEnv(), { ...automaticEvent(), action: 'requested' }), /trigger_rejected/)
  assert.throws(() => productionGuard(automaticEnv(), { ...automaticEvent(), repository: { full_name: 'foreign/repo' } }), /trigger_rejected/)
  assert.throws(() => productionGuard(automaticEnv(), {}), /trigger_rejected/)
})

function automaticProof(options = {}) {
  const calls = []
  let versions = 0
  const fetchImpl = async (input, init) => {
    const url = new URL(input); calls.push(url.toString())
    assert.equal(init.method, 'GET'); assert.equal(init.redirect, 'error')
    if (url.origin === 'https://api.github.com') {
      assert.equal(init.headers.authorization, 'Bearer SYNTHETIC-GH-TOKEN')
      assert.ok(url.pathname.endsWith('/issues/1372'))
      return json({ ...issue(), ...options.issue })
    }
    assert.equal(url.toString(), `${ORIGIN}/mikka/api/version`)
    assert.equal(init.headers.authorization, undefined)
    return json({ build: ++versions === options.buildChangeAt ? OTHER : APP })
  }
  return { calls, attest: () => attestProductionReadCache({ env: noCredentials(automaticEnv()), event: automaticEvent(), fetchImpl, now: () => NOW }) }
}

test('automatic proof checks the open issue and the live public build before credentials', async () => {
  const f = automaticProof(), proof = await f.attest()
  assert.equal(proof.status, 'ready'); assert.equal(proof.purpose, 'production-read-cache')
  assert.equal(proof.metadataReadAuthorized, true); assert.equal(proof.readable, true)
  assert.equal(proof.issueNumber, 1372); assert.equal(proof.issueState, 'open')
  assert.deepEqual(f.calls, [`${repositoryApi}/issues/1372`, `${ORIGIN}/mikka/api/version`])
  assert.deepEqual(productionOutcome(proof, true), { readable: true, exitCode: 0 })
  const accepted = await fixture().run({ env: automaticEnv(), event: automaticEvent(), attestation: proof })
  if (accepted.status !== 'pass') console.log('REPORT', JSON.stringify(accepted))
  assert.equal(accepted.status, 'pass'); assert.equal(accepted.sessionClosed, true)
  assert.equal(accepted.trigger, 'workflow_run')
})

test('an event alone cannot authorize secrets when the issue identity or production SHA disagrees', async () => {
  for (const patch of [{ number: 999 }, { url: `${repositoryApi}/issues/999` }, { repository_url: 'https://api.github.com/repos/foreign/repo' },
    { pull_request: { url: 'https://api.github.com/pulls/1372' } }, { state: 'unknown' }])
    await assert.rejects(automaticProof({ issue: patch }).attest(), /issue_proof/)
  for (const buildChangeAt of [1]) await assert.rejects(automaticProof({ buildChangeAt }).attest(), /build_mismatch/)
  const proof = await automaticProof().attest()
  for (const attestation of [{ ...proof, issueNumber: 999 }, { ...proof, issueState: 'closed' },
    { ...proof, trigger: 'workflow_dispatch' }, { ...proof, purpose: 'production-readiness' }])
    await assert.rejects(runProductionReadCache({ env: noCredentials(automaticEnv()), event: automaticEvent(), attestation,
      now: () => NOW, fetchImpl: () => assert.fail('application read before proof') }), /attestation_required/)
})

test('closed issue skips automatically with readable=false and exit zero without credentials or application requests', async () => {
  const f = automaticProof({ issue: { state: 'closed' } }), proof = await f.attest()
  assert.equal(proof.status, 'skipped'); assert.equal(proof.code, 'issue_closed')
  assert.deepEqual(f.calls, [`${repositoryApi}/issues/1372`])
  assert.deepEqual(productionOutcome(proof, true), { readable: false, exitCode: 0 })
  const report = await runProductionReadCache({ env: noCredentials(automaticEnv()), event: automaticEvent(), attestation: proof,
    now: () => NOW, fetchImpl: () => assert.fail('closed issue must not call production') })
  assert.deepEqual(productionOutcome(report), { readable: false, exitCode: 0 })
  assert.deepEqual(productionOutcome({ status: 'blocked' }, true), { readable: false, exitCode: 1 })
})

test('the live version check runs before smoke credentials and binds both public version observations', async () => {
  const guarded = new Proxy(env(), { get(target, key) { if (String(key).startsWith('SMOKE_')) assert.fail('credentials read before proof'); return target[key] } })
  const calls = []
  const actual = await attestProductionReadCache({ env: guarded, event: event(), now: () => NOW, fetchImpl: async (input, init) => {
    const url = new URL(input); calls.push(url)
    assert.equal(init.redirect, 'error')
    if (url.origin === 'https://api.github.com') {
      assert.equal(init.headers.authorization, 'Bearer SYNTHETIC-GH-TOKEN')
      return json({ workflow_runs: [{ id: 10, name: 'Web deploy', path: '.github/workflows/web-deploy.yml',
        event: 'push', head_branch: 'main', head_sha: APP, head_repository: { full_name: REPOSITORY }, status: 'completed', conclusion: 'success' }] })
    }
    assert.equal(init.headers.authorization, undefined)
    return json({ build: APP })
  } })
  assert.deepEqual(actual, attestation())
  assert.equal(calls.filter(url => url.pathname === '/mikka/api/version').length, 2)
})

test('wrong or stale proof fails before credentials or application requests', async () => {
  const guarded = new Proxy(env(), { get(target, key) { if (String(key).startsWith('SMOKE_')) assert.fail('credentials read'); return target[key] } })
  for (const patch of [{ purpose: 'other' }, { applicationSha: OTHER }, { driverRevision: OTHER }, { repository: 'foreign/repo' },
    { mode: 'active' }, { executionReady: true }, { metadataReadAuthorized: false },
    { checkedAt: new Date(NOW - 300001).toISOString() }, { checkedAt: new Date(NOW + 1).toISOString() }])
    await assert.rejects(runProductionReadCache({ env: guarded, event: event(), attestation: { ...attestation(), ...patch },
      now: () => NOW, fetchImpl: () => assert.fail('network before proof') }), /attestation_required/)
  await assert.rejects(fixture().run({ env: { ...env(), SMOKE_OWNER_EMAIL: 'ordinary@example.invalid' } }), /account_required/)
})

test('business allowlist rejects auth writes, data writers, arbitrary actions, redirects and credential overrides', () => {
  const { init } = rpcReadRequest('pollIssue', [], { origin: ORIGIN, basePath: '/mikka' }, refs)
  assert.equal(productionRequestAllowed('/mikka/api/rpc', init, refs), true)
  assert.equal(productionRequestAllowed('/mikka', init, refs), false)
  assert.equal(productionRequestAllowed('/mikka/api/bots'), true)
  assert.equal(productionRequestAllowed('/mikka/en'), false)
  assert.equal(productionRequestAllowed('/mikka/en', init, refs), false)
  for (const path of ['/mikka/api/auth/sign-in/email', '/mikka/api/auth/sign-out', '/mikka/api/bots', '/mikka/api/coordinator/messages', '/mikka/api/settings/issue-prefix'])
    assert.equal(productionRequestAllowed(path, init, refs), false)
  assert.equal(productionRequestAllowed('/mikka/api/rpc', { ...init, body: init.body.replace('issues.pollIssue', 'issues.deleteIssue') }, refs), false)
  assert.equal(productionRequestAllowed('/mikka/api/rpc', init), false)
  for (const path of ['https://foreign.invalid/mikka/api/version', 'https://user@app.aspectlylabs.com/mikka/api/version',
    '/mikka/api/bots?workspace=' + WORKSPACE, '/mikka/assets/%2e%2e/private.js', '/mikka/api/settings/secrets'])
    assert.equal(productionRequestAllowed(path), false)
  for (const header of ['authorization', 'cookie', 'host']) assert.equal(productionRequestAllowed('/mikka/api/bots', { headers: { [header]: PRIVATE } }), false)
  for (const method of ['PUT', 'PATCH', 'DELETE']) assert.equal(productionRequestAllowed('/mikka/api/bots', { method }), false)
})

test('stable production cursors cover four HTTP scenarios with only a normal owned session and safe evidence', async () => {
  const f = fixture(), report = await f.run()
  assert.equal(report.status, 'pass')
  assert.equal(report.normalSessionObserved, true)
  assert.equal(report.sessionClosed, true)
  assert.equal(report.browserCacheVerified, false)
  assert.equal(report.reads.length, 28)
  assert.equal(report.businessMutationRequests, 0)
  assert.equal(report.modelCalls, 0)
  assert.equal(report.fixturesCreated, 0)
  for (const scenario of SCENARIOS) assert.equal(report.reads.filter(read => read.scenario === scenario).length, scenario === 'cold' ? 7 : 6)
  for (const read of report.reads) {
    assert.ok(read.httpBytes > 0 && read.resultBytes > 0)
    assert.equal(read.httpStatus, 200)
    assert.match(read.traceId, /^[0-9a-f]{32}$/)
  }
  for (const name of ['syncIssueList', 'syncThreadList']) {
    const reads = f.actions.filter(action => action.name === name)
    assert.deepEqual(reads[0].args, [])
    for (const read of reads.slice(1, 4)) { assert.equal(read.args[0], V1); assert.equal(read.args[1].length, 2) }
  }
  const chats = f.actions.filter(action => action.name === 'syncCoordinatorChat')
  assert.equal(chats[1].args[1], V1)
  for (const read of chats.slice(2, 4)) { assert.equal(read.args[1], undefined); assert.equal(read.args[2].cursor, 2) }
  assert.equal(f.calls.filter(call => call.path === '/mikka/api/auth/sign-out').length, 1)
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 26)
  const evidence = JSON.stringify(report)
  for (const secret of [EMAIL, PASSWORD, COOKIE, PRIVATE, OWNER, WORKSPACE, BOT, TASK, refs.pollIssue]) assert.equal(evidence.includes(secret), false)
  assert.deepEqual(publicFailure(new Error(PASSWORD + COOKIE)), { status: 'fail', code: 'acceptance_failed' })
})

test('after discovery the business reads are pinned to the verified web release', async () => {
  const pin = '370cc898-local-prebuilt-1', f = fixture({ pin }), report = await f.run()
  assert.equal(report.status, 'pass')
  const listed = f.calls.findIndex(call => call.path.startsWith('/mikka/renderer-manifest.json'))
  const scoped = f.calls.slice(listed + 1).filter(call => call.path.startsWith('/mikka/api/') && call.path !== '/mikka/api/version' && !call.path.startsWith('/mikka/api/auth/'))
  assert.ok(scoped.some(call => call.path === '/mikka/api/rpc') && scoped.some(call => call.path === '/mikka/api/settings/issue-prefix'))
  assert.ok(scoped.every(call => call.release === pin))
  assert.ok(f.calls.filter(call => call.path === '/mikka/api/version' || call.path.startsWith('/mikka/api/auth/')).every(call => call.release === null))
  assert.ok(f.calls.slice(0, listed).every(call => call.release === null))
})

test('page discovery cookies accompany later chunks, actions, Settings and sign-out', async () => {
  const f = fixture({ responseCookies: ({ url, method }) => url.pathname === '/mikka' && method === 'GET'
    ? ['mikka-locale=zh-CN; Path=/mikka; Secure; SameSite=Lax'] : [] })
  const report = await f.run()
  assert.equal(report.status, 'pass'); assert.equal(report.sessionClosed, true)
  const landing = f.calls.findIndex(call => call.path === '/mikka' && call.method === 'GET')
  assert.ok(landing > 0)
  const later = f.calls.slice(landing + 1)
  for (const path of ['/mikka/settings?section=preferences', '/mikka/renderer-manifest.json', '/mikka/api/rpc',
    '/mikka/api/settings/issue-prefix', '/mikka/api/auth/sign-out']) assert.ok(later.some(call => call.path === path), path)
  for (const call of later) {
    assert.equal(requestCookies(call.cookie).get('mikka-locale'), 'zh-CN', call.path)
    assert.equal(requestCookies(call.cookie).get('better-auth.session_token'), COOKIE, call.path)
  }
  assert.equal(report.reads.length, 28)
  assert.equal(JSON.stringify(report).includes('mikka-locale'), false)
})

test('response cookies replace the session and nonce, expire, and use Max-Age before Expires', async () => {
  const rotated = 'SYNTHETIC-ROTATED-SESSION', firstNonce = 'SYNTHETIC-NONCE=FIRST', lastNonce = 'SYNTHETIC-NONCE-LAST'
  const past = new Date(NOW - 1000).toUTCString(), future = new Date(NOW + 60000).toUTCString()
  let clock = NOW, sessionCookie = COOKIE
  const f = fixture({ now: () => clock, sessionCookie: () => sessionCookie, responseCookies: ({ url, method }) => {
    if (url.pathname === '/mikka/api/auth/get-session' && sessionCookie === COOKIE) {
      sessionCookie = rotated
      return [`better-auth.session_token=${rotated}; Path=/; Secure; HttpOnly`,
        `nonce=${firstNonce}; Path=/mikka; Max-Age=120; Expires=${past}`,
        'short-lived=SHORT-LIVED-SECRET; Path=/mikka; Max-Age=1',
        `date-limited=DATE-LIMITED-SECRET; Path=/mikka; Expires=${new Date(NOW + 1000).toUTCString()}`,
        'drop-by-age=DROP-BY-AGE-SECRET; Path=/mikka; Max-Age=120',
        'drop-by-date=DROP-BY-DATE-SECRET; Path=/mikka; Max-Age=120']
    }
    if (url.pathname === '/mikka' && method === 'GET') {
      clock += 2000
      return [`nonce=${lastNonce}; Path=/mikka; Max-Age=120`,
        `drop-by-age=; Path=/mikka; Max-Age=0; Expires=${future}`, `drop-by-date=; Path=/mikka; Expires=${past}`]
    }
    return []
  } })
  const report = await f.run()
  assert.equal(report.status, 'pass'); assert.equal(report.sessionClosed, true)
  const before = requestCookies(f.calls.find(call => call.path === '/mikka/api/bots').cookie)
  assert.equal(before.get('better-auth.session_token'), rotated)
  assert.equal(before.get('nonce'), firstNonce, 'positive Max-Age overrides the past Expires date')
  assert.equal(before.get('short-lived'), 'SHORT-LIVED-SECRET')
  assert.equal(before.get('date-limited'), 'DATE-LIMITED-SECRET')
  const landing = f.calls.findIndex(call => call.path === '/mikka' && call.method === 'GET')
  for (const call of f.calls.slice(landing + 1)) {
    const cookies = requestCookies(call.cookie)
    assert.equal(cookies.get('better-auth.session_token'), rotated, call.path)
    assert.equal(cookies.get('nonce'), lastNonce, call.path)
    for (const name of ['short-lived', 'date-limited', 'drop-by-age', 'drop-by-date']) assert.equal(cookies.has(name), false, name)
  }
  const logout = f.calls.filter(call => call.path === '/mikka/api/auth/sign-out')
  assert.equal(logout.length, 1)
  assert.equal(requestCookies(logout[0].cookie).get('better-auth.session_token'), rotated)
  const evidence = JSON.stringify(report)
  for (const secret of [COOKIE, rotated, firstNonce, lastNonce, 'SHORT-LIVED-SECRET', 'DATE-LIMITED-SECRET']) assert.equal(evidence.includes(secret), false)
})

test('response cookies obey domains, default paths and path boundaries without merging same-name scopes', async () => {
  const f = fixture({ responseCookies: ({ url, method }) => {
    if (url.pathname === '/mikka' && method === 'GET') return [
      'scope=WIDE-SECRET; Domain=.aspectlylabs.com; Path=/mikka; Secure',
      'scope=NARROW-SECRET; Domain=.aspectlylabs.com; Path=/mikka/api/settings; Secure',
      'api=API-SECRET; Path=/mikka/api; Secure',
      'boundary=BOUNDARY-SECRET; Path=/mikka/api/settings/issue',
      'foreign=FOREIGN-SECRET; Domain=foreign.invalid; Path=/',
      'suffix=SUFFIX-SECRET; Domain=app.aspectlylabs.com.foreign.invalid; Path=/',
    ]
    if (url.pathname === '/mikka/settings') return ['default-path=DEFAULT-PATH-SECRET; Secure']
    return []
  } })
  const report = await f.run()
  assert.equal(report.status, 'pass'); assert.equal(report.sessionClosed, true)
  const settings = f.calls.find(call => call.path === '/mikka/api/settings/issue-prefix').cookie
  assert.ok(settings.includes('scope=NARROW-SECRET')); assert.ok(settings.includes('scope=WIDE-SECRET'))
  assert.ok(settings.indexOf('scope=NARROW-SECRET') < settings.indexOf('scope=WIDE-SECRET'))
  assert.equal(requestCookies(settings).get('api'), 'API-SECRET')
  const actionList = f.calls.filter(call => call.path === '/mikka/renderer-manifest.json')
  const actions = f.calls.filter(call => call.path === '/mikka/api/rpc')
  assert.ok(actionList.length > 0 && actions.length > 0)
  for (const call of [...actionList, ...actions]) {
    assert.equal(requestCookies(call.cookie).get('scope'), 'WIDE-SECRET')
    assert.equal(requestCookies(call.cookie).get('default-path'), 'DEFAULT-PATH-SECRET')
    assert.equal(requestCookies(call.cookie).has('api'), actions.includes(call), call.path)
    assert.equal(call.cookie.includes('NARROW-SECRET'), false)
  }
  for (const call of f.calls) for (const name of ['boundary', 'foreign', 'suffix']) assert.equal(requestCookies(call.cookie).has(name), false, name)
})

test('a refused redirect or foreign response cannot replace the session used for cleanup', async () => {
  for (const redirect of [true, false]) {
    const f = fixture({ redirect, responseCookies: ({ url, response }) => {
      if (url.pathname !== '/mikka/api/bots') return []
      if (!redirect) Object.defineProperty(response, 'url', { value: 'https://foreign.invalid/mikka/api/bots' })
      return ['better-auth.session_token=UNTRUSTED-REDIRECT-COOKIE; Path=/; Secure']
    } })
    const report = await f.run()
    assert.equal(report.code, 'redirect_refused'); assert.equal(report.sessionClosed, true)
    const logout = f.calls.find(call => call.path === '/mikka/api/auth/sign-out')
    assert.equal(logout.cookie, `better-auth.session_token=${COOKIE}`)
    assert.equal(JSON.stringify(report).includes('UNTRUSTED-REDIRECT-COOKIE'), false)
  }
})

test('a failed sign-out remains blocked when its response deletes the last cookie', async () => {
  const f = fixture({ logoutStatus: 500, responseCookies: ({ url }) => url.pathname === '/mikka/api/auth/sign-out'
    ? ['better-auth.session_token=; Path=/; Max-Age=0; Secure'] : [] })
  const report = await f.run()
  assert.equal(report.status, 'blocked'); assert.equal(report.code, 'session_close_failed')
  assert.equal(report.normalSessionObserved, true); assert.equal(report.sessionClosed, false)
  assert.equal(f.calls.filter(call => call.path === '/mikka/api/auth/sign-out').length, 1)
})

test('one-item repairs drop only client-held data and reuse genuine row and chat prefix proofs', async () => {
  const f = fixture(), report = await f.run()
  assert.equal(report.status, 'pass')
  assert.equal(report.cacheMissProbe, 'discard-one-held-item-with-server-issued-proofs')
  const repairs = report.reads.filter(read => read.scenario === 'one-item-cache-miss')
  assert.deepEqual(repairs.map(read => [read.action, read.responseMode, read.receivedItems]), [
    ['syncIssueList', 'delta', 1], ['syncThreadList', 'delta', 1], ['syncCoordinatorChat', 'delta', 1],
  ])
  for (const name of ['syncIssueList', 'syncThreadList']) {
    const reads = f.actions.filter(action => action.name === name)
    assert.deepEqual(reads[4].args, [undefined, reads[3].args[1].slice(0, 1)])
  }
  const chats = f.actions.filter(action => action.name === 'syncCoordinatorChat')
  assert.deepEqual(chats[4].args, [BOT, undefined, { after: 1, cursor: 1, prefix: PREFIX, sourceIds: [], artifactIds: [] }])
  assert.equal(report.businessMutationRequests, 0)
  assert.equal(report.fixturesCreated, 0)
})

test('live deltas update restored proofs, remove absent rows and do not require every warm response to be unchanged', async () => {
  const f = fixture({ changed: true }), report = await f.run()
  assert.equal(report.status, 'pass')
  assert.ok(report.reads.some(read => read.scenario === 'warm' && read.responseMode === 'delta'))
  for (const name of ['syncIssueList', 'syncThreadList']) {
    const replay = f.actions.find(action => action.name === name && action.read === 3)
    assert.equal(replay.args[0], V2)
    assert.deepEqual(replay.args[1].map(item => item.version), [V2, V2])
  }
  const replay = f.actions.find(action => action.name === 'syncCoordinatorChat' && action.read === 3)
  assert.equal(replay.args[1], undefined)
  assert.equal(replay.args[2].cursor, 3)
  const previous = { version: V1, items: [row(TASK), row(id(4))], positions: [position(TASK), position(id(4))] }
  const next = { version: V2, delta: true, positions: [position(TASK, V2)], items: [{ id: TASK, title: 'changed' }] }
  assert.deepEqual(mergeReadList(previous, next, 100).items, next.items)
  assert.throws(() => mergeReadList(previous, { ...next, items: [] }, 100), /list_merge_invalid/)
  assert.throws(() => mergeReadChat({ cursor: 2, version: V1, items: [] }, { cursor: 3, version: V2, after: 1, baseCursor: 1, items: [] }), /chat_merge_invalid/)
})

test('plain chat persistence retains its continuation and measures an incremental restored read', async () => {
  const f = fixture(), report = await f.run()
  assert.equal(report.status, 'pass')
  assert.equal(report.browserCacheVerified, false)
  const replay = f.actions.find(action => action.name === 'syncCoordinatorChat' && action.read === 3)
  assert.equal(replay.args[1], undefined)
  assert.deepEqual(replay.args[2], { after: 1, cursor: 2, prefix: PREFIX, sourceIds: [], artifactIds: [] })
  const measure = report.reads.find(read => read.action === 'syncCoordinatorChat' && read.scenario === 'reload-restored')
  assert.equal(measure.responseMode, 'delta')
  assert.equal(measure.receivedItems, 1)
})

test('projected tool metadata is measured as a prefix overlay without retransmitting cached message bodies', async () => {
  for (const toolMetadata of ['target', 'displayName', 'errorCode', 'errorDetail']) {
    const f = fixture({ toolMetadata }), report = await f.run()
    assert.equal(report.status, 'pass', toolMetadata)
    assert.equal(report.browserCacheVerified, false)
    const chats = f.actions.filter(action => action.name === 'syncCoordinatorChat')
    assert.equal(chats[1].args[1], V1, 'the preceding warm read still has its complete in-memory snapshot')
    assert.equal(chats[2].args[1], undefined, 'the restored view is reauthorized before known-version reads')
    assert.deepEqual(chats[2].args[2], { after: 3, cursor: 4, prefix: PREFIX, restoreToolMetadata: true, sourceIds: [], artifactIds: [] })
    assert.equal(chats[3].args[1], undefined)
    assert.equal(chats[3].args[2].cursor, 4, 'the repair response supplies the next incremental continuation')
    assert.equal(chats[3].args[2].restoreToolMetadata, undefined, 'the successful repair consumes its hint')
    const reads = report.reads.filter(read => read.action === 'syncCoordinatorChat')
    assert.equal(reads[2].responseMode, 'delta')
    assert.equal(reads[2].receivedItems, 1, 'only the overlapping tail includes message bodies')
    assert.equal(reads[2].toolMetadataRows, 2, 'both prefix metadata rows are included in measured HTTP bytes')
    assert.equal(reads[3].responseMode, 'delta')
    assert.equal(reads[3].receivedItems, 1)
    assert.equal(JSON.stringify(report).includes(PRIVATE), false)
  }
})

test('an incomplete metadata repair counts its one full reset and resumes normal cursor reads', async () => {
  const f = fixture({ toolMetadata: 'target', incompleteMetadata: true }), report = await f.run()
  assert.equal(report.status, 'pass')
  assert.equal(report.browserCacheVerified, false)
  const reloads = report.reads.filter(read => read.action === 'syncCoordinatorChat' && read.scenario === 'reload-restored')
  assert.deepEqual(reloads.map(read => read.responseMode), ['delta', 'snapshot'])
  const chats = f.actions.filter(action => action.name === 'syncCoordinatorChat')
  assert.deepEqual(chats[3].args, [BOT])
  assert.equal(chats[4].args[2].restoreToolMetadata, undefined)
})

test('rejected task, thread and activity records reload without their former version or row proofs', async () => {
  const f = fixture({ rejectedNonChat: true }), report = await f.run()
  assert.equal(report.status, 'pass')
  assert.equal(report.browserCacheVerified, false)
  for (const name of ['syncIssueList', 'syncThreadList', 'pollIssue', 'pollIssueActivityPage']) {
    const reads = f.actions.filter(action => action.name === name)
    const offset = name === 'pollIssue' || name === 'pollIssueActivityPage' ? 1 : 0
    assert.equal(reads[1].args[offset], V1, 'warm memory remains usable before restart')
    assert.ok(reads[2].args[offset] == null, `${name} cannot send a rejected version`)
    assert.ok(reads[2].args[offset + 1] == null, `${name} cannot send rejected row proofs`)
    assert.equal(reads[3].args[offset], V1, `${name} uses the freshly authorized response on the next read`)
    assert.equal(report.reads.find(read => read.action === name && read.scenario === 'reload-restored').responseMode, 'snapshot')
  }
  assert.equal(JSON.stringify(report).includes(PRIVATE), false)
})

test('missing existing resources are blocked and never cause fixture creation', async () => {
  for (const [options, code] of [[{ noBot: true }, 'existing_bot_missing'], [{ noTask: true }, 'existing_task_missing']]) {
    const f = fixture(options), report = await f.run()
    assert.equal(report.status, 'blocked'); assert.equal(report.code, code)
    assert.equal(report.sessionClosed, true)
    assert.equal(f.calls.filter(call => call.path === '/mikka/api/auth/sign-out').length, 1)
    assert.equal(report.fixturesCreated, 0)
  }
})

test('identity/access changes and response redirects stop the read sequence and still close only this login cookie', async () => {
  for (const [options, code] of [[{ foreignEmail: true }, 'session_identity'], [{ foreignBot: true }, 'scope_changed'],
    [{ foreignViewer: true }, 'scope_changed'], [{ accessLost: true }, 'read_access_changed'], [{ redirect: true }, 'redirect_refused'],
    [{ requestError: true }, 'request_failed'], [{ buildChangeAt: 2 }, 'build_mismatch'], [{ apiChangeAt: 2 }, 'build_mismatch']]) {
    const f = fixture(options), report = await f.run()
    assert.equal(report.code, code)
    assert.notEqual(report.status, 'pass')
    assert.equal(report.sessionClosed, true)
    const logouts = f.calls.filter(call => call.path === '/mikka/api/auth/sign-out')
    assert.equal(logouts.length, 1)
    assert.equal(logouts[0].cookie, `better-auth.session_token=${COOKIE}`)
    const evidence = JSON.stringify(report)
    for (const secret of [EMAIL, PASSWORD, COOKIE, PRIVATE, OWNER, BOT, TASK]) assert.equal(evidence.includes(secret), false)
  }
})

test('a failed sign-out blocks success, and a pre-login build mismatch never sends a credential', async () => {
  const failed = await fixture({ logoutStatus: 500 }).run()
  assert.equal(failed.status, 'blocked'); assert.equal(failed.code, 'session_close_failed'); assert.equal(failed.sessionClosed, false)
  const f = fixture({ buildChangeAt: 1 }), report = await f.run()
  assert.equal(report.code, 'build_mismatch')
  assert.equal(f.calls.some(call => call.path.includes('/api/auth/')), false)
})


function migrationProof(options = {}) {
  const calls = []
  let mainReads = 0
  const fetchImpl = async (input, init) => {
    const url = new URL(input); calls.push(url.toString())
    assert.equal(init.method, 'GET'); assert.equal(init.redirect, 'error')
    if (url.origin === 'https://api.github.com') {
      assert.equal(init.headers.authorization, 'Bearer SYNTHETIC-GH-TOKEN')
      if (url.pathname.endsWith('/issues/1415')) return json({ number: 1415, url: repositoryApi + '/issues/1415',
        repository_url: repositoryApi, state: 'open', ...options.issue })
      if (url.pathname.endsWith('/git/ref/heads/main')) return json({ ref: 'refs/heads/main', object: { type: 'commit',
        sha: ++mainReads === options.mainChangesAt ? OTHER : APP } })
      assert.fail('unexpected GitHub read ' + url)
    }
    assert.equal(url.toString(), ORIGIN + '/mikka/api/version')
    assert.equal(init.headers.authorization, undefined)
    return json({ build: options.wrongBuild ? OTHER : APP })
  }
  return { calls, attest: () => attestProductionReadCache({ env: noCredentials(automaticEnv()), event: automaticEvent(),
    issueNumber: 1415, fetchImpl, now: () => NOW }) }
}

test('1415 explicitly enables the original real read suite without pretending the closed 1372 is open', async () => {
  const old = await automaticProof({ issue: { state: 'closed' } }).attest()
  assert.equal(old.readable, false)
  const f = migrationProof(), proof = await f.attest()
  assert.equal(proof.issueNumber, 1415); assert.equal(proof.purpose, 'production-read-cache-migration')
  assert.equal(proof.readable, true)
  assert.ok(f.calls.every(url => !url.includes('/issues/1372')))
  assert.equal(f.calls.filter(url => url.endsWith('/git/ref/heads/main')).length, 2)
  const run = fixture()
  const report = await run.run({ env: automaticEnv(), event: automaticEvent(), attestation: proof, issueNumber: 1415 })
  assert.equal(report.status, 'pass'); assert.equal(report.issue, 1415); assert.equal(report.sessionClosed, true)
  assert.ok(run.actions.length > 20, 'the original six cache read actions execute')
  assert.deepEqual([...new Set(run.actions.map(action => action.name))].sort(), [...READ_ACTIONS].sort())
  assert.equal(report.businessMutationRequests, 0)
})

test('1415 closed means no credentials, production calls or standing extra work', async () => {
  const f = migrationProof({ issue: { state: 'closed' } }), proof = await f.attest()
  assert.deepEqual(f.calls, [repositoryApi + '/issues/1415'])
  assert.equal(proof.readable, false)
  const result = await runProductionReadCache({ env: noCredentials(automaticEnv()), event: automaticEvent(),
    issueNumber: 1415, attestation: proof, now: () => NOW, fetchImpl: () => assert.fail('closed migration touched production') })
  assert.deepEqual(productionOutcome(result), { readable: false, exitCode: 0 })
})

test('migration cannot adapt manual events or reuse another issue, stale main or a stale build', async () => {
  await assert.rejects(attestProductionReadCache({ env: noCredentials(env()), event: event(), issueNumber: 1415,
    fetchImpl: () => assert.fail('manual mutation mode reached the network') }), /trigger_rejected/)
  for (const patch of [{ wrongBuild: true }, { mainChangesAt: 1 }, { mainChangesAt: 2 },
    { issue: { number: 1372 } }, { issue: { pull_request: {} } }])
    await assert.rejects(migrationProof(patch).attest())
  const proof = await migrationProof().attest()
  for (const patch of [{ issueNumber: 1372 }, { purpose: 'production-read-cache' }, { applicationSha: OTHER },
    { issueState: 'closed' }, { checkedAt: new Date(NOW - 300_001).toISOString() }])
    await assert.rejects(runProductionReadCache({ env: noCredentials(automaticEnv()), event: automaticEvent(),
      issueNumber: 1415, attestation: { ...proof, ...patch }, now: () => NOW,
      fetchImpl: () => assert.fail('invalid proof read production') }), /attestation_required/)
  await assert.rejects(runProductionReadCache({ env: noCredentials(automaticEnv()), event: automaticEvent(),
    attestation: proof, now: () => NOW, fetchImpl: () => assert.fail('1415 proof silently replaced default mode') }), /attestation_required/)
})

test('deployed target mode separates the actual dispatch driver from the application', () => {
  const environment = { ...env(), GITHUB_SHA: OTHER, GITHUB_REPOSITORY_OWNER: 'aspectly-labs',
    GITHUB_RUN_ID: '7001', GITHUB_RUN_ATTEMPT: '2',
    GITHUB_WORKFLOW_REF: REPOSITORY + '/.github/workflows/issue1415-deployed-production.yml@refs/heads/main',
    MIKKA_ACCEPTANCE_TARGET_MODE: 'deployed-target', APPLICATION_SHA: APP }
  const payload = { repository: { full_name: REPOSITORY, owner: { login: 'aspectly-labs' } },
    inputs: { application_sha: APP } }
  const guard = productionGuard(environment, payload)
  assert.equal(guard.targetMode, 'deployed-target')
  assert.equal(guard.applicationSha, APP); assert.equal(guard.driverRevision, OTHER)
  assert.equal(guard.driverRunId, 7001); assert.equal(guard.driverRunAttempt, 2)
})


test('new deployed mode authorizes only the 1415 attestation and never reopens read/cache measurement', async () => {
  const environment = { ...env(), GITHUB_SHA: OTHER, GITHUB_REPOSITORY_OWNER: 'aspectly-labs',
    GITHUB_RUN_ID: '7001', GITHUB_RUN_ATTEMPT: '2',
    GITHUB_WORKFLOW_REF: REPOSITORY + '/.github/workflows/issue1415-deployed-production.yml@refs/heads/main',
    MIKKA_ACCEPTANCE_TARGET_MODE: 'deployed-target', APPLICATION_SHA: APP }
  const payload = { repository: { full_name: REPOSITORY, owner: { login: 'aspectly-labs' } },
    inputs: { application_sha: APP } }
  const options = { env: noCredentials(environment), event: payload,
    fetchImpl: () => assert.fail('out-of-scope mode reached the network') }
  await assert.rejects(attestProductionReadCache(options), /trigger_rejected/)
  await assert.rejects(runProductionReadCache({ ...options, issueNumber: 1415 }), /trigger_rejected/)
})

test('default consumers cannot adopt an explicit deployed-target attestation', async () => {
  await assert.rejects(runProductionReadCache({ env: noCredentials(env()), event: event(),
    attestation: { ...attestation(), targetMode: 'deployed-target' }, now: () => NOW,
    fetchImpl: () => assert.fail('a new-mode proof entered the default transport') }), /attestation_required/)
})
