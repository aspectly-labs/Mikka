import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { desktopActions } from './registry'
import { z } from 'zod'
import { createBrowserRpc } from '../browser-rpc/handler'
import { createDesktopRpc, desktopBearerHeaders, humanSessionHeaders } from './handler'
import { desktopActionSchemas } from './schemas'
import { currentDesktopSession, withDesktopReadSession, safeDesktopSession } from './session'
import { decode, encode, UPDATE_REQUIRED } from './wire'
import { withRequestLog } from '../request-log'

const tokenA = 'A'.repeat(32)
const tokenB = 'B'.repeat(32)
const owner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const peer = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const sessions = new Map([[tokenA, { user: { id: owner }, session: { id: 'sessionA' } }], [tokenB, { user: { id: peer }, session: { id: 'sessionB' } }]])
const request = (action = 'fixture.read', args: unknown[] = [], headers: Record<string, string> = {}, version = 1) => new Request('https://app.example/mikka/api/desktop/rpc', {
  method: 'POST', headers: { authorization: `Bearer ${tokenA}`, 'content-type': 'application/json', 'x-mikka-desktop-protocol': String(version), ...headers },
  body: JSON.stringify({ version, action, args: encode(args) }),
})
function fixture() {
  let calls = 0
  const handle = createDesktopRpc({
    authenticate: async headers => { assert.equal(headers.has('cookie'), false); return sessions.get(headers.get('authorization')!.slice(7)) ?? null },
    scope: (session, work) => withDesktopReadSession(session, { fresh: true, refresh: assert.fail }, work),
    actions: {
      'agents.startThread': { args: desktopActionSchemas['agents.startThread'], invoke: async () => { calls++; return {} } },
      'fixture.read': { args: z.tuple([]), invoke: async () => { calls++; return { session: currentDesktopSession(), at: new Date(0), optional: undefined } } },
      'model-order.getModelOrder': { args: z.tuple([]), invoke: async () => { calls++; return [] } },
      'fixture.owned': { args: z.tuple([z.uuid()]), invoke: async ([id]) => {
        calls++
        const session = currentDesktopSession() as { user: { id: string } }
        if (session.user.id !== id) throw new Error('private-other-tenant-diagnostic')
        return { owner: id }
      } },
    },
  })
  return { handle, calls: () => calls }
}

test('RPC never authenticates a cookie-only, revoked, invalid or delegated token', async () => {
  const f = fixture()
  for (const authorization of ['', 'Basic invalid', 'Bearer missing_12345678901234567890', `Bearer mkp_${'a'.repeat(43)}`, `Bearer mka_${'a'.repeat(43)}`, `Bearer mkr_${'a'.repeat(43)}`, `Bearer mkmr_${'a'.repeat(43)}`]) {
    const response = await f.handle(request('fixture.read', [], { authorization, cookie: 'better-auth.session_token=valid-other-account' }))
    assert.equal(response.status, 401)
  }
  const cookieOnly = request(); cookieOnly.headers.delete('authorization'); cookieOnly.headers.set('cookie', 'valid=browser')
  assert.equal((await f.handle(cookieOnly)).status, 401)
  assert.equal(f.calls(), 0)
})

test('authenticated bearer wins over foreign cookies and the original action sees its real session', async () => {
  const response = await fixture().handle(request('fixture.read', [], { cookie: 'better-auth.session_token=account-B' }))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('vary'), 'Authorization')
  const value = decode((await response.json()).result) as { session: unknown; at: Date }
  assert.deepEqual(value.session, sessions.get(tokenA)); assert.deepEqual(value.at, new Date(0))
  assert.equal(currentDesktopSession(), undefined)
})

test('retired standalone starts require a client update and cannot create an unbound thread', async () => {
  const f = fixture()
  const draft = { requestId: owner, expectedOwnerId: owner, expectedWorkspaceId: peer, message: 'Start here' }
  for (const legacy of [draft, { ...draft, botId: null }, { ...draft, model: { id: 'old' } }]) {
    const response = await f.handle(request('agents.startThread', [legacy]))
    assert.equal(response.status, 426)
    assert.equal((await response.json()).error.code, UPDATE_REQUIRED)
  }
  assert.equal((await f.handle(request('agents.startThread', [{ ...draft, botId: 'invalid' }]))).status, 400)
  assert.equal(f.calls(), 0)
  assert.equal((await f.handle(request('agents.startThread', [{ ...draft, botId: peer }]))).status, 200)
  assert.equal(f.calls(), 1)
})

test('parallel users retain separate request scopes and original tenant checks', async () => {
  const f = fixture()
  const [a, b, cross] = await Promise.all([
    f.handle(request('fixture.owned', [owner])), f.handle(request('fixture.owned', [peer], { authorization: `Bearer ${tokenB}` })),
    f.handle(request('fixture.owned', [peer])),
  ])
  assert.equal(a.status, 200); assert.equal(b.status, 200); assert.equal(cross.status, 500)
  assert.deepEqual(await cross.json(), { version: 1, ok: false, error: { code: 'desktop_rpc_failed' } })
  assert.equal(currentDesktopSession(), undefined)
})

test('current and previous versions work and unsupported versions return the fixed update code', async () => {
  const f = fixture()
  for (const version of [0, 1]) {
    const response = await f.handle(request('fixture.read', [], {}, version))
    assert.equal(response.status, 200)
    assert.equal((await response.json()).version, version)
  }
  for (const version of [-1, 2, 99]) {
    const response = await f.handle(request('fixture.read', [], {}, version))
    assert.equal(response.status, 426); assert.equal((await response.json()).error.code, UPDATE_REQUIRED)
  }
  assert.equal((await f.handle(request('fixture.read', [], { 'x-mikka-desktop-protocol': '99' }))).status, 426)
})

test('closed whitelist rejects arbitrary exports and prototype names before dispatch', async () => {
  const f = fixture()
  for (const name of ['constructor', 'toString', '__proto__', 'auth.getSession', '../auth', 'fixture.hidden']) assert.equal((await f.handle(request(name))).status, 404)
  assert.equal(f.calls(), 0)
})

test('request attribution records only registry-owned RPC actions without arguments or credentials', async () => {
  const lines: string[] = []
  const handler = withRequestLog('/api/desktop/rpc', fixture().handle, line => { lines.push(line) })
  const cases = [
    { request: request(), status: 200, action: 'fixture.read' },
    { request: request('model-order.getModelOrder'), status: 200, action: 'model-order.getModelOrder' },
    { request: request('fixture.read', ['PRIVATE_ARGUMENT']), status: 400, action: 'fixture.read' },
    { request: request('fixture.owned', [peer]), status: 500, action: 'fixture.owned' },
    { request: request('private.actionCanary'), status: 404 },
    { request: request('constructor'), status: 404 },
    { request: request('fixture.read', [], { authorization: '' }), status: 401 },
    { request: request('fixture.read', [], {}, 99), status: 426 },
  ]
  for (const value of cases) {
    const response = await handler(value.request)
    assert.equal(response.status, value.status)
    // Only an unknown action tells the page it is older than the server (lib/app-build.ts).
    assert.equal(response.headers.get('x-mikka-action-not-found'), value.status === 404 ? '1' : null)
    const entry = JSON.parse(lines.at(-1)!)
    assert.equal(entry.rpcAction, value.action)
    assert.equal(Object.hasOwn(entry, 'rpcAction'), value.action !== undefined)
  }
  assert.doesNotMatch(lines.join('\n'), /PRIVATE_ARGUMENT|private\.actionCanary|private-other-tenant-diagnostic/)
  assert.equal(lines.some(line => line.includes(tokenA)), false)
})

test('all parameters are validated, including extras and malformed nested wire tags', async () => {
  const f = fixture()
  for (const args of [[], [null], ['invalid'], [owner, 'extra']]) assert.equal((await f.handle(request('fixture.owned', args))).status, 400)
  const malformed = new Request(request().url, { method: 'POST', headers: request().headers, body: JSON.stringify({ version: 1, action: 'fixture.read', args: { $mikka: 'date', value: 'invalid' } }) })
  assert.equal((await f.handle(malformed)).status, 400)
  assert.equal((await f.handle(request('fixture.read', [], { 'content-type': 'text/plain' }))).status, 415)
  assert.equal(f.calls(), 0)
})

test('safe session summary omits token, timestamps, network and provider credentials', () => {
  const input = { user: { id: owner, name: 'Fixture', email: 'fixture@example.test', image: null, emailVerified: true, secret: 'do not include' }, session: { id: 'session', token: 'do not include', ipAddress: 'private', expiresAt: new Date() } }
  assert.deepEqual(safeDesktopSession(input), { user: { id: owner, name: 'Fixture', email: 'fixture@example.test', image: null, emailVerified: true }, session: { id: 'session' } })
})

test('native header adapter preserves browser authority but strips all bearer cookies', () => {
  const cookie = new Request('https://app.example', { headers: { cookie: 'browser=1' } })
  assert.equal(humanSessionHeaders(cookie), cookie.headers)
  assert.equal(humanSessionHeaders(new Request('https://app.example')), null)
  assert.equal(desktopBearerHeaders(request('fixture.read', [], { cookie: 'browser=1' }))?.has('cookie'), false)
})

test('signed bearer padding stays trailing and inside the existing total length limit', () => {
  for (const token of ['a'.repeat(512), 'a'.repeat(511) + '=', 'a'.repeat(510) + '==']) {
    assert.ok(desktopBearerHeaders(request('fixture.read', [], { authorization: `Bearer ${token}` })))
  }
  for (const token of ['a'.repeat(512) + '=', 'a'.repeat(31), 'a'.repeat(32) + '===', 'a'.repeat(32) + '=b']) {
    assert.equal(desktopBearerHeaders(request('fixture.read', [], { authorization: `Bearer ${token}` })), null)
  }
})

test('native bearer requests cannot import another origin or cross-site fetch metadata', async () => {
  const f = fixture()
  for (const headers of [{ origin: 'https://attacker.example' }, { origin: 'null' }, { 'sec-fetch-site': 'cross-site' }] as Record<string, string>[]) {
    assert.equal((await f.handle(request('fixture.read', [], headers))).status, 403)
  }
  assert.equal(f.calls(), 0)
  const ownOrigin = new URL(request().url).origin
  assert.equal((await f.handle(request('fixture.read', [], { origin: ownOrigin }))).status, 200)
})

test('registry schemas reject forged authority, malformed nested input and extra arguments', () => {
  const cases: [keyof typeof desktopActionSchemas, unknown[]][] = [
    ['desktop.workspaceLink', ['valid-slug', { userId: peer }]],
    ['desktop.workspaceLink', ['../private']],
    ['workspace.switchWorkspace', [{ workspaceId: owner, ownerId: peer }]],
    ['issue-metadata.updateIssueMetadata', [{ id: owner, revision: 1, patch: { userId: peer } }]],
    ['account.changePassword', [{ currentPassword: 'password', newPassword: 'password', userId: peer }]],
    ['workspace-secrets.createSecret', [{ name: 'KEY', kind: 'secret', value: 'fixture', scope: { type: 'repository', repository: {} } }]],
    ['preferences.updatePreferences', [{ administrator: true }]],
    ['artifacts.listArtifacts', ['unwanted']],
    ['artifacts.listRunArtifacts', ['invalid']],
    ['artifacts.listTaskArtifacts', ['invalid']],
    ['thread-title-settings.saveThreadTitleSettings', [{ scope: 'mine', instructions: 'x'.repeat(1001) }]],
    ['usage.getUsage', ['2026-13']],
    ['teams.deleteTeam', ['not-a-team', 'Design']],
    ['teams.deleteTeam', [owner]],
    ['teams.getTeamDeletionImpact', [owner, { workspaceId: peer }]],
    ['agents.createDeviceToken', [{ name: '' }]],
    ['agents.createDeviceToken', [{ name: 'x'.repeat(61) }]],
    ['agents.createDeviceToken', [{ name: 'MacBook', userId: peer }]],
  ]
  for (const [name, args] of cases) assert.equal(desktopActionSchemas[name].safeParse(args).success, false, name)
  assert.equal(desktopActionSchemas['agents.createDeviceToken'].safeParse([{ name: 'MacBook Pro' }]).success, true)
  assert.equal(desktopActionSchemas['coordinator.pollCoordinatorChat'].safeParse([null, undefined, { after: 2, cursor: 1, prefix: 'a'.repeat(32) }]).success, true)
})

test('browser workspace settings saves forward valid patches and reject invalid input before writing', async () => {
  const origin = 'https://app.example'
  const workspace = 'workspace-settings.updateWorkspace'
  const calls: unknown[][] = []
  const invoke = async (args: never[]) => { calls.push(args); return args[0] }
  const handle = createBrowserRpc({
    trustedBaseURL: origin,
    authenticate: async headers => headers.get('cookie') === 'session=settings' ? owner : null,
    scope: async (_session, work) => work(),
    actions: { [workspace]: { args: desktopActionSchemas[workspace], invoke } },
  })
  const save = (patch: object) => handle(new Request(`${origin}/api/rpc`, {
    method: 'POST',
    headers: { origin, cookie: 'session=settings', 'x-mikka-rpc': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ version: 1, action: workspace, args: encode([patch, owner]) }),
  }))
  const valid = { taskPrefix: 'QAPR' }
  const response = await save(valid)
  assert.equal(response.status, 200)
  assert.deepEqual(decode((await response.json()).result), valid)
  for (const patch of [{ taskPrefix: 'TOOLONG' }, { allowPrivate: true }, { userId: peer }]) {
    const rejected = await save(patch)
    assert.equal(rejected.status, 400, JSON.stringify(patch))
    assert.equal((await rejected.json()).error.code, 'desktop_rpc_request_invalid')
  }
  assert.deepEqual(calls, [[valid, owner]])
})

test('tracker writes accept plain records and revisioned edits and reject execution options', () => {
  const schema = desktopActionSchemas['issues.saveIssue']
  const record = { title: 'Release notes', content: { type: 'doc' }, priority: 'low', status: 'todo' }
  const edit = { ...record, id: owner, revision: 3, stateId: peer }
  for (const value of [record, edit]) {
    assert.deepEqual(schema.parse([value]), [value])
    for (const extra of [{ assignee: { kind: 'bot', id: peer } }, { delegate: { kind: 'bot', id: peer } },
      { taskCommand: {} }, { taskDestination: { kind: 'cloud' } }, { intent: 'create_and_dispatch' }]) {
      assert.equal(schema.safeParse([{ ...value, ...extra }]).success, false)
    }
  }
  for (const extra of [{ id: owner }, { revision: 1 }, { stateId: peer }, { id: owner, revision: 0 }]) {
    assert.equal(schema.safeParse([{ ...record, ...extra }]).success, false)
  }
})

test('Board status moves accept an optional checked block change across the shared RPC boundary', () => {
  const schema = desktopActionSchemas['issues.moveIssue']
  const move = { id: owner, revision: 3, status: 'doing' }
  for (const input of [move, { ...move, block: { blocked: false, runId: null } }, { ...move, block: { blocked: false, runId: 'last-run' } }]) {
    assert.deepEqual(schema.parse([input]), [input])
  }
  for (const block of [null, { blocked: false }, { blocked: 'false', runId: null }, { blocked: false, runId: null, issueId: peer }]) {
    assert.equal(schema.safeParse([{ ...move, block }]).success, false)
  }
})

test('the live RPC surface matches the input schemas and the released output ledger', () => {
  const ledger = JSON.parse(readFileSync(new URL('../../scripts/desktop-output-schema-baseline.json', import.meta.url), 'utf8'))
  const registered = Object.keys(desktopActions).sort()
  assert.deepEqual(registered, [...ledger.frozenActions, ...ledger.unfrozenActions].sort())
  assert.deepEqual(registered, Object.keys(desktopActionSchemas).sort())
  for (const name of registered) {
    assert.ok(name.length <= 120, name)
    assert.match(name, /^[a-z][\w-]*\.[a-z]\w*$/i)
  }
})

test('the server rejects retired methods, other module exports and inherited properties', async () => {
  const handle = createDesktopRpc({
    authenticate: async () => sessions.get(tokenA)!,
    scope: (session, work) => withDesktopReadSession(session, { fresh: true, refresh: assert.fail }, work),
    actions: desktopActions,
  })
  for (const name of [
    'pending-actions.decidePendingAction', 'agents.listSubagentRuns', 'settings-activity.listActivity',
    'devices.updatePolicy', 'devices.upsertRepository', 'billing.saveAutoRechargePolicy', 'ops-metrics.getWorkspaceOpsMetrics',
    'onboarding.saveOnboardingStep', 'onboarding.setupChecklist', 'onboarding.onboardingDone',
    'agents.openThreadTerminal', 'agents.openThreadBrowser', 'agents.getThreadGitHistory', 'automations.automationRunAsChoices',
    'desktop-notifications.chooseDesktopNotifications',
    'settings.getSettings', 'settings.patchPersonalSettings', 'settings.getInstructionPreview',
    'review-settings.saveCodeReviewRepository', 'review-settings.deleteCodeReviewRepository',
    'passkeys.renamePasskey', 'passkeys.deletePasskey',
    'bots.setBotEffort', 'bots.setBotAccess', 'bots.followBot',
    'bots.transferBot', 'bots.saveBotInstructions',
    'collaboration.exchangeDocument', 'task-comments.getTaskCommentState',
    'task-comments.editTaskComment', 'task-comments.deleteTaskComment', 'task-comments.setTaskCommentReaction',
    'issues.createTaskOnly', 'issues.getDispatchedTaskReceipt', 'issue-metadata.getNewTaskOptions', 'issues.createIssueForTeam',
    'agents.pollTaskDetail', 'issues.setIssueScope', 'issues.pollIssueVersionSummaries', 'desktop.desktopConfig', 'account.constructor', 'toString',
  ]) {
    const response = await handle(request(name))
    assert.equal(response.status, 404, name)
    assert.equal(response.headers.get('x-mikka-action-not-found'), '1', name)
  }
})

test('machine moves accept the issued task and run tuple with a single device or cloud target', () => {
  const move = desktopActionSchemas['agents.moveThreadToTarget']
  assert.ok(move.safeParse([null, owner, { deviceId: 'cloud' }]).success)
  assert.ok(move.safeParse([owner, peer, { deviceId: owner }]).success)
  for (const args of [[owner, peer, { deviceId: 'local' }], [null, peer, { deviceId: owner, issueId: owner }], [peer, { deviceId: owner }]])
    assert.equal(move.safeParse(args).success, false)
})

const held = (length: number) => Array.from({ length }, (_, index) => ({ id: `aaaaaaaa-aaaa-4aaa-8aaa-${index.toString(16).padStart(12, '0')}`, version: 'a'.repeat(32) }))

test('issue thread lists normalize the 2513 fallback and current requests to one task ID', () => {
  const schema = desktopActionSchemas['agents.pollIssueThreads']
  const version = 'a'.repeat(32)
  const position = { id: peer, version }
  const positions = held(51)
  assert.deepEqual(schema.parse([owner]), [owner])
  for (const cursor of [{}, { version: undefined, positions: undefined }, { positions: [] },
    { version: undefined, positions: [position] }, { version, positions }]) {
    assert.deepEqual(schema.parse([owner, true, cursor]), [owner])
  }
  for (const args of [
    [], ['invalid'], [owner, true], [owner, false], [owner, false, {}], ['invalid', true, {}],
    [owner, true, null], [owner, true, undefined], [owner, true, {}, 1],
    [owner, true, { version }], [owner, true, { version, positions: undefined }], [owner, true, { positions: [position, position] }],
    [owner, true, { version: 'invalid', positions }], [owner, true, { positions: [...positions, position] }],
    [owner, true, { positions: [{ id: 'invalid', version }] }], [owner, true, { positions: [{ id: peer, version: 'invalid' }] }],
    [owner, true, { positions: [{ ...position, owner }] }], [owner, true, { positions, paged: true }],
  ]) assert.equal(schema.safeParse(args).success, false)
})

test('collaboration normalizes invite addresses and bounds member IDs before dispatch', () => {
  assert.deepEqual(desktopActionSchemas['collaboration.listMembers'].parse([owner]), [owner])
  assert.deepEqual(desktopActionSchemas['collaboration.inviteMember'].parse([owner, 'Name@EXAMPLE.COM']), [owner, 'name@example.com'])
  for (const [action, args] of [['removeMember', []], ['setMemberRole', ['owner']], ['setMemberSubscribed', [true]]] as const) {
    const member = desktopActionSchemas[`collaboration.${action}`]
    assert.equal(member.safeParse([owner, 'a'.repeat(128), ...args]).success, true)
    assert.equal(member.safeParse([owner, 'a'.repeat(129), ...args]).success, false)
  }
})

test('memory RPC exposes manual, review, scope and undo actions with closed owner-free inputs', () => {
  const schemas = desktopActionSchemas as Record<string, z.ZodType | undefined>
  const manual = { requestId: owner, kind: 'preference', subject: 'Synthetic fact', scope: { kind: 'global', ids: [] } }
  assert.deepEqual(desktopActionSchemas['memory.addFact'].parse([{ ...manual, scope: undefined }]), [manual])
  assert.deepEqual(desktopActionSchemas['memory.updateFact'].parse([owner, '  revised  ']), [owner, 'revised'])
  const valid: [string, unknown[]][] = [
    ['memory.addFact', [manual]], ['memory.clearMemory', []],
    ['memory.reviewFact', [owner, 'approve']], ['memory.reviewFact', [owner, 'reject']],
    ['memory.setFactScope', [owner, { kind: 'workspaces', ids: [peer] }]],
    ['memory.setFactScope', [owner, { kind: 'projects', ids: [peer] }]], ['memory.undoRemoveFact', [owner]],
  ]
  for (const [name, args] of valid) assert.equal(schemas[name]?.safeParse(args).success, true, name)
  const invalid: [string, unknown[]][] = [
    ['memory.addFact', [{ ...manual, userId: peer }]],
    ['memory.addFact', [{ ...manual, subject: '' }]], ['memory.updateFact', [owner, '  ']],
    ['memory.addFact', [{ ...manual, kind: 'administrator' }]],
    ['memory.addFact', [{ ...manual, scope: { kind: 'global', ids: [peer] } }]],
    ['memory.reviewFact', [owner, 'approve', peer]], ['memory.reviewFact', [owner, 'force']],
    ['memory.setFactScope', [owner, { kind: 'projects', ids: [] }]],
    ['memory.setFactScope', [owner, { kind: 'workspaces', ids: [peer], admin: true }]],
    ['memory.undoRemoveFact', [owner, peer]], ['memory.clearMemory', [peer]],
  ]
  for (const [name, args] of invalid) assert.equal(schemas[name]?.safeParse(args).success, false, name)
})

test('Task presentation batch rejects forged authority and oversized input before invoking its reader', async () => {
  const action = 'task-domain.getTaskPresentations'
  let calls = 0
  const handle = createDesktopRpc({
    authenticate: async () => sessions.get(tokenA)!,
    scope: (session, work) => withDesktopReadSession(session, { fresh: true, refresh: assert.fail }, work),
    actions: { [action]: { args: desktopActionSchemas[action], invoke: async () => { calls++; return { version: 1, workspaceId: owner, items: {} } } } },
  })
  for (const args of [
    [{ workspaceId: owner, issueIds: [peer], userId: peer }],
    [{ workspaceId: owner, issueIds: [peer], includeDeleted: true }],
    [{ workspaceId: owner, issueIds: [peer] }, { role: 'admin' }],
    [{ workspaceId: 'invalid', issueIds: [] }],
    [{ workspaceId: owner, issueIds: ['invalid'] }],
    [{ workspaceId: owner, issueIds: Array.from({ length: 201 }, () => peer) }],
  ]) assert.equal((await handle(request(action, args))).status, 400)
  assert.equal(calls, 0)
  for (const issueIds of [[], Array.from({ length: 200 }, () => peer)]) {
    assert.equal((await handle(request(action, [{ workspaceId: owner, issueIds }]))).status, 200)
  }
  assert.equal(calls, 2, 'empty and bounded inputs still enter the reader and its membership checks')
})

test('retired Coordinator submission has no registered RPC schema', () => {
  assert.equal(Object.hasOwn(desktopActionSchemas, 'coordinator.sendCoordinatorMessage'), false)
})

test('billing re-export consumers accept only the existing workspace selector and purchase amounts', () => {
  const verification = desktopActionSchemas['billing.startCardVerification']
  for (const args of [[], [undefined], [owner]]) assert.equal(verification.safeParse(args).success, true)
  for (const args of [[null], ['invalid'], [{ userId: owner }], [owner, peer], [owner, 'https://foreign.test']]) assert.equal(verification.safeParse(args).success, false)
  const purchase = desktopActionSchemas['billing.startPointsPurchase']
  for (const amount of [10, 25, 50]) assert.equal(purchase.safeParse([owner, amount]).success, true)
  for (const args of [[], [owner], [undefined, 10], ['invalid', 10], [owner, '10'], [owner, 0], [owner, -10], [owner, 10.5], [owner, 100], [owner, NaN], [owner, Infinity], [owner, 25, { userId: peer }]]) assert.equal(purchase.safeParse(args).success, false)
})

test('Coordinator history keeps the current bounded page size and previous two-argument calls', () => {
  const schema = desktopActionSchemas['coordinator.coordinatorHistory']
  for (const args of [[null, 0], [owner, 20, undefined], [null, 50, 1], [owner, 500, 200]]) assert.equal(schema.safeParse(args).success, true)
  for (const args of [[null, 20, 0], [null, 20, 201], [null, 20, 1.5], [null, 20, '20'], [null, -1, 20], [null, 20, 20, peer]]) assert.equal(schema.safeParse(args).success, false)
})

test('cached list cursors retain each reader limit, old calls and unique bounded row proofs', () => {
  const readers = [
    ['issues.pollIssues', 100], ['issues.syncIssueList', 100],
    ['task-runs.pollThreads', 200], ['task-runs.syncThreadList', 200],
  ] as const
  for (const [name, limit] of readers) {
    const schema = desktopActionSchemas[name]
    for (const args of [[], ['a'.repeat(32)], [undefined, []], ['a'.repeat(32), held(limit)]]) {
      assert.equal(schema.safeParse(args).success, true, name)
    }
    for (const positions of [held(limit + 1), [held(1)[0], held(1)[0]], [{ id: owner, version: 'invalid' }], [{ id: 'invalid', version: 'a'.repeat(32) }], [{ ...held(1)[0], userId: peer }]]) {
      assert.equal(schema.safeParse(['a'.repeat(32), positions]).success, false, name)
    }
    assert.equal(schema.safeParse(['a'.repeat(32), [], { role: 'admin' }]).success, false, name)
  }
})

test('chat continuations bound citation IDs and reject obsolete disk hints or forged authority', () => {
  for (const name of ['coordinator.pollCoordinatorChat', 'coordinator.syncCoordinatorChat'] as const) {
    const schema = desktopActionSchemas[name]
    const continuation = { after: 2, cursor: 1, prefix: 'a'.repeat(32), sourceIds: [owner], artifactIds: [peer] }
    assert.equal(schema.safeParse([]).success, true)
    assert.equal(schema.safeParse([null, undefined, continuation]).success, true)
    assert.equal(schema.safeParse([null, 'not-a-version', continuation]).success, false)
    for (const change of [
      { after: -1 }, { cursor: Number.MAX_SAFE_INTEGER + 1 }, { prefix: 'invalid' },
      { restoreToolMetadata: true }, { sourceIds: Array(401).fill(owner) }, { artifactIds: Array(401).fill(peer) }, { ownerId: peer },
    ]) {
      assert.equal(schema.safeParse([null, undefined, { ...continuation, ...change }]).success, false)
    }
  }
  assert.equal(Object.hasOwn(desktopActionSchemas, 'coordinator.getCoordinatorChat'), false)
})

test('cached detail and bootstrap accept identity-free selectors while preserving legacy bootstrap', () => {
  assert.equal(desktopActionSchemas['issues.pollIssue'].safeParse([owner]).success, true)
  assert.equal(desktopActionSchemas['issues.pollIssue'].safeParse([owner, 'a'.repeat(32)]).success, true)
  for (const args of [[], ['invalid'], [owner, 'invalid'], [owner, 'a'.repeat(32), { viewerId: peer }]]) {
    assert.equal(desktopActionSchemas['issues.pollIssue'].safeParse(args).success, false)
  }
  for (const args of [[], [undefined], [owner]]) assert.equal(desktopActionSchemas['desktop.bootstrap'].safeParse(args).success, true)
  for (const args of [[null], ['invalid'], [{ workspaceId: owner, role: 'admin' }], [owner, peer]]) assert.equal(desktopActionSchemas['desktop.bootstrap'].safeParse(args).success, false)
})

test('自动化 lists accept 我的 and 定时 and nothing wider', () => {
  const list = desktopActionSchemas['automations.listAutomations']
  const workspace = '3f0c9d2e-5b1a-4c7e-9f00-1a2b3c4d5e6f'
  assert.equal(list.safeParse([{ owner: 'me', trigger: 'schedule', deleted: false }, workspace]).success, true)
  assert.equal(list.safeParse([{ owner: 'someone' }, workspace]).success, false)
  assert.equal(list.safeParse([{ trigger: 'github' }, workspace]).success, false)
  assert.equal(list.safeParse([{ cursor: '2026-10-01T00:00:00.000000Z/' + workspace }, workspace]).success, true)
  for (const input of [{ cursor: 'invalid' }, { scheduleId: workspace }, { limit: 1 }, { action: 'cancel' }])
    assert.equal(list.safeParse([input, workspace]).success, false)
})

test('bundled desktop can continue one or all paused runs on a credits model', () => {
  for (const [action, prefix] of [['agents.resumeQuotaPausedRunOnCredits', [owner]], ['agents.resumeAllQuotaPausedOnCredits', []]] as const) {
    const { args } = desktopActions[action]
    assert.ok(args.safeParse([...prefix, 'vendor/model']).success)
    assert.equal(args.safeParse([...prefix, 'a'.repeat(129)]).success, false)
    assert.equal(args.safeParse([...prefix, 'vendor/model', peer]).success, false)
  }
  assert.equal(desktopActionSchemas['agents.resumeQuotaPausedRunOnCredits'].safeParse(['invalid', 'vendor/model']).success, false)
})

test('retired model favorite RPCs are removed while model menu, route and option RPCs stay registered', () => {
  const retired = [
    'execution-settings.addModelFavorite',
    'execution-settings.updateModelFavorite',
    'execution-settings.removeModelFavorite',
    'execution-settings.reorderModelFavorites',
    'execution-settings.chooseModelFavorite',
    'model-api-keys.updateApiKeyShare',
  ]
  for (const name of retired) {
    assert.equal(Object.hasOwn(desktopActionSchemas, name), false, `${name} must not have an RPC schema`)
    assert.equal(Object.hasOwn(desktopActions, name), false, `${name} must not be registered in registry.ts`)
  }
  const menu = desktopActionSchemas['execution-settings.getBotModelMenu']
  assert.equal(menu.safeParse([null]).success, true)
  assert.equal(menu.safeParse([owner,peer]).success, true)
  assert.equal(menu.safeParse([owner,peer,owner]).success, true)
  for (const args of [[null,peer,owner],[owner,undefined,peer],[owner,peer,'cloud']])
    assert.equal(menu.safeParse(args).success, false)
  assert.equal(desktopActionSchemas['execution-settings.refreshBotModelMenuAction'].safeParse([owner]).success, true)
  assert.equal(desktopActionSchemas['execution-settings.chooseBotModel'].safeParse([owner, 'credits:anthropic/claude-sonnet-5.5']).success, true)
  assert.equal(desktopActionSchemas['execution-settings.setPreferredModelRoute'].safeParse([owner, 'anthropic/claude-sonnet-5-5', 'credits:anthropic/claude-sonnet-5.5']).success, true)
  assert.equal(desktopActionSchemas['execution-settings.setChatModelOptions'].safeParse([owner, { modes: { fast: false, ultrafast: false, pro: true, daybreak: false } }]).success, true)
  assert.equal(desktopActionSchemas['execution-settings.setChatModelOptions'].safeParse([owner, { modes: { fast: false, ultrafast: false, pro: false, daybreak: true } }]).success, true)
  assert.equal(desktopActionSchemas['execution-settings.setChatModelOptions'].safeParse([owner, { modes: { fast: true, ultrafast: false, pro: false, daybreak: true } }]).success, true)
  assert.equal(Object.hasOwn(desktopActionSchemas, 'model-api-keys.refreshApiKeyDaybreak'), true)
  assert.equal(Object.hasOwn(desktopActions, 'model-api-keys.refreshApiKeyDaybreak'), true)
  assert.equal(desktopActionSchemas['model-api-keys.refreshApiKeyDaybreak'].safeParse([owner]).success, true)
  assert.equal(desktopActionSchemas['model-api-keys.refreshApiKeyDaybreak'].safeParse(['not-a-uuid']).success, false)
})

test('artifacts.saveArtifactVersion RPC is registered and rejects forged authority or malformed inputs', () => {
  const action = 'artifacts.saveArtifactVersion'
  assert.equal(Object.hasOwn(desktopActionSchemas, action), true)
  assert.equal(Object.hasOwn(desktopActions, action), true)
  const schema = desktopActionSchemas[action]
  assert.equal(schema.safeParse([owner, { content: '# Edited' }]).success, true)
  assert.equal(schema.safeParse([owner, { title: 'Spec v2', content: '# Edited', expectedVersion: 2 }]).success, true)
  for (const args of [
    [],
    [owner],
    ['not-a-uuid', { content: '# Edited' }],
    [owner, { content: '# Edited', expectedVersion: 0 }],
    [owner, { content: '# Edited', expectedVersion: 1.5 }],
    [owner, { content: '# Edited', userId: peer }],
    [owner, { content: '# Edited', workspaceId: peer }],
    [owner, { content: '# Edited', authorName: 'Forged' }],
    [owner, { content: '# Edited', kind: 'html' }],
    [owner, { content: '# Edited' }, 'extra'],
  ]) {
    assert.equal(schema.safeParse(args).success, false, JSON.stringify(args))
  }
})


test('producer outputs are schema-checked before encoding without leaking internals', async () => {
  const canary = 'PRIVATE_OUTPUT_SHAPE_CANARY'
  const handle = createDesktopRpc({
    authenticate: async () => ({ user: { id: owner }, session: { id: 'session' } }),
    scope: (session, work) => withDesktopReadSession(session, { fresh: true, refresh: assert.fail }, work),
    actions: {
      'fixture.read': { args: z.tuple([]), result: z.strictObject({ id: z.uuid() }), invoke: async () => { throw new Error('unreachable') } },
      'fixture.badOutput': { args: z.tuple([]), result: z.strictObject({ id: z.uuid() }), invoke: async () => ({ id: canary }) },
      'fixture.goodOutput': { args: z.tuple([]), result: z.strictObject({ id: z.uuid() }), invoke: async () => ({ id: owner }) },
    } as never,
  })
  const bad = await handle(request('fixture.badOutput'))
  assert.equal(bad.status, 500)
  const raw = await bad.text()
  assert.equal(raw.includes(canary), false)
  assert.deepEqual(JSON.parse(raw), { version: 1, ok: false, error: { code: 'desktop_rpc_failed' } })
  const good = await handle(request('fixture.goodOutput'))
  assert.equal(good.status, 200)
  assert.deepEqual(decode((await good.json()).result), { id: owner })
})
