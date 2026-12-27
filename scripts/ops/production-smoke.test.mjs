import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { markdown, runSmoke } from './production-smoke.mjs'
import { decode, encode } from '../../lib/desktop-rpc/wire.ts'

const env = { SMOKE_OWNER_EMAIL: 'test+mikka-smoke-owner@example.com', SMOKE_OWNER_PASSWORD: 'SECRET_PASSWORD', SMOKE_BASE_URL: 'https://app.example.com', SMOKE_EXPECT_ON: 'credentialVault,cloudComputer' }
const botId = '11111111-1111-4111-8111-111111111111'
const ownerId = '22222222-2222-4222-8222-222222222222'
const teamId = '33333333-3333-4333-8333-333333333333'
const personalId = '44444444-4444-4444-8444-444444444444'
function fixture(overrides = {}, poll = { items: [{ id: botId, name: 'Renamed Coordinator', coordinator: true }], live: { ownerId, workspaceId: teamId } }, { failCreate = false, failDelete = false, leftovers = [] } = {}) {
  const calls = [], actions = []
  // The smoke's own team exists only between its create and delete.
  const state = { team: null, deleted: false, leftovers: [...leftovers], swept: [] }
  const current = options => options.headers.cookie?.match(/mikka-workspace=([0-9a-f-]{36})/)?.[1] ?? personalId
  const responses = {
    '/api/auth/sign-in/email': () => Response.json({}, { headers: { 'set-cookie': 'session=SECRET_COOKIE; Path=/; Secure; HttpOnly' } }),
    '/api/auth/get-session': () => Response.json({ user: { id: ownerId, email: env.SMOKE_OWNER_EMAIL } }),
    '': () => new Response('<html>account</html>', { headers: { 'content-type': 'text/html' } }),
    '/en': url => Response.redirect(new URL('/mikka', url), 307),
    '/api/coordinator/runtime': () => Response.json({ runtime: { harness: 'ai_sdk' } }),
    '/api/credentials': () => Response.json({ logins: [] }),
    '/api/approved-writes': () => Response.json({ enabled: false }),
    '/api/workspace': (url, options) => {
      const id = url.searchParams.get('workspace') ?? current(options)
      const team = id === teamId && state.team
      return Response.json({ currentUserId: ownerId, role: team ? 'admin' : 'member', workspace: { id: team ? teamId : personalId, kind: team ? 'team' : 'personal' },
        choices: [...state.leftovers, ...(state.team ? [{ id: teamId, kind: 'team', name: state.team }] : []), { id: personalId, kind: 'personal' }],
        members: team ? [{ userId: ownerId, email: env.SMOKE_OWNER_EMAIL, role: 'admin', status: 'active' }] : [] })
    },
    '/api/rpc': (_url, options) => {
      const body = JSON.parse(options.body), args = decode(body.args)
      actions.push(body.action)
      const ok = (data, headers) => Response.json({ version: 1, ok: true, result: encode({ ok: true, data }) }, { headers })
      if (body.action === 'workspace.createWorkspace') {
        if (failCreate) return Response.json({ version: 1, ok: true, result: encode({ ok: false, error: 'SECRET_PROVIDER' }) })
        assert.match(args[0].name, /^Smoke run \d{8}T\d{4}Z [0-9a-f]{12}$/)
        assert.match(args[0].slug, /^smoke-run-\d{8}t\d{4}-[0-9a-f]{12}$/)
        state.team = args[0].name
        return ok({ workspaceId: teamId, slug: args[0].slug })
      }
      if (body.action === 'workspace.switchWorkspace') {
        assert.ok([personalId, teamId].includes(args[0]))
        return ok({ workspaceId: args[0] }, { 'set-cookie': 'mikka-workspace=' + args[0] + '; Path=/mikka; Secure' })
      }
      if (body.action === 'workspace-settings.deleteWorkspace' && args[0] !== teamId) {
        const leftover = state.leftovers.find(team => team.id === args[0])
        assert.equal(args[1], leftover?.name)
        state.leftovers = state.leftovers.filter(team => team !== leftover); state.swept.push(leftover.name)
        return ok({ bots: 0, threads: 0, tasks: 0 })
      }
      if (body.action === 'workspace-settings.deleteWorkspace') {
        assert.deepEqual(args, [teamId, state.team])
        if (failDelete) return Response.json({ version: 1, ok: true, result: encode({ ok: false, error: 'SECRET_PROVIDER' }) })
        state.team = null; state.deleted = true
        return ok({ bots: 1, threads: 0, tasks: 0 })
      }
      assert.equal(body.action, 'bots.pollBots'); assert.deepEqual(args, [])
      assert.ok(options.headers.cookie.includes('mikka-workspace=' + teamId))
      return ok(poll)
    },
    '/api/bots': () => Response.json([{ id: botId, name: 'Renamed Coordinator', coordinator: true }]),
    [`/api/bots/${botId}/computer/runtimes`]: () => Response.json({ runtimes: [] }),
    ...overrides,
  }
  return { calls, actions, state, fetchImpl: async (url, options) => {
    calls.push({ path: url.pathname, options })
    const respond = responses[url.pathname.replace('/mikka', '')]
    assert.ok(respond, 'unexpected endpoint')
    return respond(url, options)
  } }
}

test('normal login carries session only to same-origin read probes; reports contain no credentials', async () => {
  const io = fixture()
  const report = await runSmoke({ env, fetchImpl: io.fetchImpl })
  assert.equal(report.status, 'pass')
  assert.equal(report.results.length, 4)
  assert.equal(io.calls[2].path, '/mikka')
  // Its own team: made, selected, read, deleted, and back to the account's own workspace.
  assert.deepEqual(io.actions, ['workspace.createWorkspace', 'workspace.switchWorkspace', 'bots.pollBots',
    'workspace-settings.deleteWorkspace', 'workspace.switchWorkspace'])
  assert.deepEqual(report.team, { temporary: true, workspaceId: teamId, deleted: true })
  assert.equal(io.state.team, null)
  assert.ok(io.calls.slice(1).every(call => call.options.headers.cookie.startsWith('session=SECRET_COOKIE')))
  assert.ok(io.calls.every(call => call.options.redirect === 'error'))
  assert.ok(!JSON.stringify(report).includes('SECRET'))
  assert.ok(!markdown(report).includes(env.SMOKE_OWNER_EMAIL))
})

test('a disabled required capability or failed Coordinator read fails the smoke', async () => {
  const off = fixture({ [`/api/bots/${botId}/computer/runtimes`]: () => Response.json({ error: 'SECRET_PROVIDER' }, { status: 503 }) })
  assert.equal((await runSmoke({ env, fetchImpl: off.fetchImpl })).status, 'fail')
  const unavailable = fixture({ '/api/coordinator/runtime': () => Response.json({ error: 'unavailable' }, { status: 503 }) })
  assert.equal((await runSmoke({ env: { ...env, SMOKE_EXPECT_ON: '' }, fetchImpl: unavailable.fetchImpl })).status, 'fail')
})

test('missing cookies and mismatched account fail before application probes', async () => {
  const noCookie = fixture({ '/api/auth/sign-in/email': () => Response.json({ token: 'SECRET' }) })
  await assert.rejects(runSmoke({ env, fetchImpl: noCookie.fetchImpl }), /smoke_session_cookie_missing/)
  assert.equal(noCookie.calls.length, 1)
  const wrongAccount = fixture({ '/api/auth/get-session': () => Response.json({ user: { email: 'other@example.com' } }) })
  await assert.rejects(runSmoke({ env, fetchImpl: wrongAccount.fetchImpl }), /smoke_session_invalid/)
  assert.equal(wrongAccount.calls.length, 2)
})

test('the computer read requires the unique Coordinator and exact authorized owner/workspace', async () => {
  const coordinator = { id: botId, name: 'Coordinator', coordinator: true }
  for (const poll of [
    { items: [{ ...coordinator, name: 'Smoke Bot', coordinator: false }], live: { ownerId, workspaceId: teamId } },
    { items: [coordinator, coordinator], live: { ownerId, workspaceId: teamId } },
    { items: [coordinator], live: { ownerId: 'other-owner', workspaceId: teamId } },
    { items: [coordinator], live: { ownerId, workspaceId: personalId } },
  ]) {
    const io = fixture({}, poll)
    await assert.rejects(runSmoke({ env, fetchImpl: io.fetchImpl }), /smoke_coordinator_missing/)
    assert.equal(io.calls.some(call => call.path.endsWith('/computer/runtimes')), false)
    assert.equal(io.state.deleted, true, 'a failed check still deletes the run\'s team')
  }
})

test('the smoke never depends on a shared team: it makes its own and a team it cannot delete fails the run', async () => {
  const io = fixture()
  assert.equal((await runSmoke({ env, fetchImpl: io.fetchImpl })).status, 'pass')
  assert.ok(io.calls.every(call => !call.options.body?.includes('alex@')))
  const refused = fixture({}, undefined, { failCreate: true })
  await assert.rejects(runSmoke({ env, fetchImpl: refused.fetchImpl }), error => error.message === 'smoke_team_create_failed' && !error.message.includes('SECRET'))
  const stuck = fixture({}, undefined, { failDelete: true })
  await assert.rejects(runSmoke({ env, fetchImpl: stuck.fetchImpl }), error => error.message === 'smoke_team_cleanup_failed')
})

test('configuration cannot send credentials to insecure targets or silently ignore misspelled required features', async () => {
  const io = fixture()
  for (const override of [
    { SMOKE_BASE_URL: 'http://remote.example.com' },
    { SMOKE_BASE_URL: 'https://user:SECRET@example.com' },
    { SMOKE_BASE_URL: 'https://app.example.com/unexpected' },
    { SMOKE_EXPECT_ON: 'cloudCompter' },
    { SMOKE_OWNER_EMAIL: 'ordinary@example.com' },
    { SMOKE_POLICY_ADMIN_EMAIL_SHA256: 'not-a-digest' },
  ]) await assert.rejects(runSmoke({ env: { ...env, ...override }, fetchImpl: io.fetchImpl }), /smoke_/)
  assert.equal(io.calls.length, 0)
})

test('transport errors never expose cookies, URLs or provider error messages', async () => {
  await assert.rejects(runSmoke({ env, fetchImpl: async () => { throw new Error('SECRET_COOKIE https://private.example.com') } }), error => error.message === 'smoke_request_failed')
})

test('staging names its own fixture team admin by digest; another admin is not accepted there', async () => {
  const stagingAdmin = 'delivered+mikka-smoke-staging-admin@example.com'
  const digest = createHash('sha256').update(stagingAdmin).digest('hex')
  const staging = (admin) => fixture({ '/api/workspace': (url, options) => {
    const selected = url.searchParams.get('workspace') === teamId || options.headers.cookie?.includes('mikka-workspace=' + teamId)
    return Response.json({ currentUserId: ownerId, role: 'member', workspace: { id: selected ? teamId : personalId, kind: selected ? 'team' : 'personal' },
      choices: [{ id: teamId, kind: 'team' }, { id: personalId, kind: 'personal' }], members: selected ? [
        { userId: ownerId, email: env.SMOKE_OWNER_EMAIL, role: 'member', status: 'active' },
        { userId: 'admin', email: admin, role: 'admin', status: 'active' },
      ] : [] })
  } })
  const passed = await runSmoke({ env: { ...env, SMOKE_POLICY_ADMIN_EMAIL_SHA256: digest }, fetchImpl: staging(stagingAdmin).fetchImpl })
  assert.equal(passed.status, 'pass')
  assert.equal(passed.team.teamOwnerAttribution, 'configured-fixture-admin-digest')
  await assert.rejects(runSmoke({ env: { ...env, SMOKE_POLICY_ADMIN_EMAIL_SHA256: digest }, fetchImpl: staging('someone-else@example.invalid').fetchImpl }), /team_workspace_failed/)
})

test('a run deletes leftover temporary teams of runs that stopped early, and nothing else', async () => {
  const stale = { id: '55555555-5555-4555-8555-555555555555', kind: 'team', name: 'Smoke run 20200101T0000Z 0123456789ab' }
  const fresh = { id: '66666666-6666-4666-8666-666666666666', kind: 'team', name: 'Smoke run 29990101T0000Z 0123456789ab' }
  const real = { id: '77777777-7777-4777-8777-777777777777', kind: 'team', name: 'Acme Inc.' }
  const io = fixture({}, undefined, { leftovers: [stale, fresh, real] })
  const report = await runSmoke({ env, fetchImpl: io.fetchImpl })
  assert.equal(report.status, 'pass')
  assert.deepEqual(io.state.swept, [stale.name])
  assert.deepEqual(io.state.leftovers, [fresh, real])
})
