import assert from 'node:assert/strict'
import { composerSelector } from './composer-diagnostics.mjs'
import test from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { Window } from 'happy-dom'
import { captureParityReadReceipts, parityReadKeys } from './parity-reads.mjs'
import { observeReads, pageReady, pageReadRequirements, selectParityWorkspace } from './parity-page-ready.mjs'
import { isolatedCatalogScenario, settingsReadRequirements } from './parity-settings-ready.mjs'
import { compareImages } from './parity-images.mjs'

const ids = { run: 'run', workspace: 'workspace', thread: 'thread', epoch: '2026-01-01T00:00:00.000Z', coordinator: 'coordinator-bot', bot: 'bot', coordinatorUser: 'c1', coordinatorReply: 'c2', botUser: 'b1', botReply: 'b2' }

for (const restored of [false, true]) test(`workspace capture completes the ${restored ? 'restored' : 'cold'} two-message history through its real button`, async () => {
  const history = Promise.withResolvers()
  const events = []
  const earlier = {
    isVisible: async () => restored,
    click: async () => { events.push('history-click') },
    waitFor: async options => {
      assert.equal(options.state, 'hidden')
      if (restored) await history.promise
      events.push('history-complete')
    },
  }
  const ready = { getByRole: () => ready, first: () => ready, getByText: () => ready, waitFor: async () => {} }
  const conversation = {
    getByRole: (_role, options) => { assert.equal(options.name, '加载更早的消息'); return earlier },
    getByText: value => ({ waitFor: async () => { events.push(value) } }),
  }
  const page = { getByRole: role => role === 'region' ? conversation : ready }
  let completed = false
  const pending = pageReady(page, 'workspace-link', {}).then(() => { completed = true })
  await new Promise(setImmediate)
  assert.equal(completed, !restored)
  if (restored) {
    assert.deepEqual(events, ['history-click'])
    history.resolve()
  }
  await pending
  assert.deepEqual(events, [...(restored ? ['history-click'] : []), 'history-complete',
    'What should we review today?', 'Review the desktop workspace, including conversations, tasks, artifacts and settings.'])
})

const coordinator = { conversationId: 'coordinator', lastReadMessageId: 'c2', lastReadPosition: 2 }
function fixture(initial = []) {
  const state = { reads: initial, messages: [{ id: 'c2', position: 2, botId: ids.coordinator }, { id: 'b2', position: 2, botId: ids.bot }], deletes: [] }
  return { state, client: { query: async (sql, args) => {
    assert.equal(args[0], 'leased-owner', 'every read and deletion retains the leased owner')
    if (sql.startsWith('SELECT "conversationId"')) return { rows: state.reads }
    if (sql.startsWith('SELECT id::text')) return { rows: state.messages }
    if (sql.startsWith('DELETE')) { state.deletes.push(args); return { rowCount: 1 } }
    assert.fail('unexpected query')
  } } }
}
test('receipt reservation uses actual fresh Bot and run keys, never raw IDs or the shared coordinator label', () => {
  assert.deepEqual(parityReadKeys(ids), ['bot:coordinator-bot', 'bot:bot', 'run:run'])
})
test('a pre-existing coordinator receipt is refused without any deletion', async () => {
  const { client, state } = fixture([coordinator])
  await assert.rejects(captureParityReadReceipts(client, 'leased-owner', ids), /PARITY_READ_BASELINE_PRESENT/)
  assert.equal(state.deletes.length, 0)
})
test('only new receipts for the seeded owner messages and exact positions are removed', async () => {
  const { client, state } = fixture()
  const clean = await captureParityReadReceipts(client, 'leased-owner', ids)
  state.reads = [coordinator, { conversationId: 'bot:bot', lastReadMessageId: 'b2', lastReadPosition: 2 }]
  await clean(client)
  assert.deepEqual(state.deletes, [['leased-owner', 'coordinator', 'c2', 2], ['leased-owner', 'bot:bot', 'b2', 2]])
})
test('a thread receipt needs the seeded run and its exact observed activity', async () => {
  const receipt = { conversationId: 'run:run', lastReadMessageId: null, lastReadPosition: 0, exactRead: true, activity: ids.epoch }
  const { client, state } = fixture()
  const clean = await captureParityReadReceipts(client, 'leased-owner', ids, async tx => {
    assert.equal(tx, client)
    return [{ value: state.run }]
  })
  state.reads = [coordinator, { ...receipt, exactRead: false }]
  await assert.rejects(clean(client), /PARITY_READ_OWNERSHIP_UNPROVEN/)
  assert.deepEqual(state.deletes, [])
  const run = { id: ids.run, userId: 'leased-owner', workspaceId: ids.workspace, thread_id: ids.thread, lastReplyAt: ids.epoch, finishedAt: ids.epoch }
  state.reads = [coordinator, receipt]
  for (const field of Object.keys(run)) {
    state.run = { ...run, [field]: 'different' }
    await assert.rejects(clean(client), /PARITY_READ_OWNERSHIP_UNPROVEN/)
    assert.deepEqual(state.deletes, [])
  }
  state.run = run
  state.reads = [receipt]
  await clean(client)
  assert.deepEqual(state.deletes, [['leased-owner', 'run:run', null, 0]])
})
test('foreign messages, changed positions and unproven message owners fail before any row deletion', async () => {
  for (const patch of [{ lastReadMessageId: 'foreign-message' }, { lastReadPosition: 3 }, { conversationId: 'bot:foreign' }, null]) {
    const { client, state } = fixture()
    const clean = await captureParityReadReceipts(client, 'leased-owner', ids)
    state.reads = [{ ...coordinator, ...patch }]
    if (!patch) state.messages = []
    await assert.rejects(clean(client), /PARITY_READ_OWNERSHIP_UNPROVEN/)
    assert.equal(state.deletes.length, 0)
  }
})

function observedResponse({ requirement, args = [], action = 'agents.listDevices', path, browser = false, status = 200, headers = {}, finished = async () => null, json = async () => ({ version: 1, ok: true, result: [] }) } = {}) {
  const calls = { body: 0, json: 0 }
  const request = { method: () => path ? 'GET' : 'POST', headers: () => browser ? { 'x-mikka-rpc': '1' } : {}, postDataJSON: () => ({ version: 1, action, args }) }
  const response = {
    request: () => request, url: () => `http://localhost:3004/mikka${path ?? (browser ? '/api/rpc' : '/api/desktop/rpc')}`,
    ok: () => status >= 200 && status < 300, status: () => status,
    headers: () => ({ 'content-type': 'application/json', ...headers }),
    finished: () => { calls.body++; return finished() },
    json: () => { calls.json++; return json() },
  }
  const page = {
    waitForResponse: async predicate => { assert.equal(predicate(response), true); return response },
    evaluate: async () => undefined,
  }
  return { calls, finish: observeReads(page, [requirement ?? (path ? { path } : { action })], '/mikka') }
}

test('thread reads bind the requested Thread, task, owner and latest run on both transports', async () => {
  const fixture = { thread: 'thread', issue: 'task', run: 'run' }
  const thread = { threadId: fixture.thread, issueId: fixture.issue, ownedByCurrentUser: true, latestRunId: fixture.run }
  for (const browser of [false, true]) {
    const read = (id, overrides) => observedResponse({
      requirement: pageReadRequirements('thread', fixture)[0], browser, action: 'agents.getIssueThread', args: [null, id],
      json: async () => ({ version: 1, ok: true, result: { thread: { ...thread, ...overrides } } }),
    }).finish()
    await read(fixture.thread)
    await assert.rejects(read(fixture.run), /persistent Thread/)
    for (const key in thread) await assert.rejects(read(fixture.thread, { [key]: null }), /Unexpected Thread/)
  }
})

test('workspace links must resolve the requested slug to the leased workspace', async () => {
  const fixture = { workspaceSlug: 'desktop-review', workspace: 'fixture' }
  const [requirement] = pageReadRequirements('workspace-link', fixture)
  const read = (slug, workspaceId) => observedResponse({
    requirement, action: 'desktop.workspaceLink', args: [slug],
    json: async () => ({ version: 1, ok: true, result: { workspaceId } }),
  }).finish()
  await read(fixture.workspaceSlug, fixture.workspace)
  await assert.rejects(read('other', fixture.workspace), assert.AssertionError)
  await assert.rejects(read(fixture.workspaceSlug, 'other'), assert.AssertionError)
})

test('ordinary RPC waits for both the body and parsed JSON', { timeout: 1000 }, async () => {
  for (const browser of [false, true]) {
    const body = Promise.withResolvers()
    const data = Promise.withResolvers()
    const { finish, calls } = observedResponse({ browser, finished: () => body.promise, json: () => data.promise })
    let completed = false
    const result = finish().then(value => { completed = true; return value })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(calls, { body: 1, json: 0 })
    assert.equal(completed, false)
    body.resolve(null)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(calls, { body: 1, json: 1 })
    assert.equal(completed, false)
    data.resolve({ version: 1, ok: true, result: [] })
    assert.deepEqual(await result, { linearUnavailable: false })
  }
})

test('browser RPC refuses missing protocol results and business failures after real JSON completion', async () => {
  for (const data of [{ ok: true, result: [] }, { version: 1, ok: true },
    { version: 1, ok: false, error: { code: 'denied' } },
    { version: 1, ok: true, result: { error: 'denied' } }]) {
    await assert.rejects(observedResponse({ browser: true, json: async () => data }).finish(), assert.AssertionError)
  }
})

test('HTTP success does not hide API/RPC error data or a non-JSON redirect page', async () => {
  for (const options of [
    { json: async () => ({ ok: false, error: { code: 'denied' } }) },
    { path: '/api/settings/model-order', json: async () => ({ error: 'denied' }) },
    { headers: { 'content-type': 'text/html' } },
  ]) await assert.rejects(observedResponse(options).finish(), assert.AssertionError)
})

test('a non-JSON RPC response is not successful completion', async () => {
  for (const headers of [{ 'content-type': 'text/x-component' }, { 'content-type': 'text/html' }]) {
    await assert.rejects(observedResponse({ browser: true, headers }).finish(), assert.AssertionError)
  }
})

test('the catalog exception needs explicit local desktop selection without an identity', () => {
  const args = ['--isolated-no-skills-identity']
  const local = { kind: 'isolated-ci' }
  assert.equal(isolatedCatalogScenario([], local, 'desktop', {}), false)
  assert.equal(isolatedCatalogScenario(args, local, 'desktop', {}), true)
  assert.throws(() => isolatedCatalogScenario(['--other'], local, 'desktop', {}))
  assert.throws(() => isolatedCatalogScenario(args, local, 'web-capture', {}))
  assert.throws(() => isolatedCatalogScenario(args, { kind: 'isolated-docker' }, 'desktop', {}))
  for (const key of ['SKILLS_CATALOG_API_TOKEN', 'SKILLS_SH_TOKEN', 'VERCEL_OIDC_TOKEN'])
    assert.throws(() => isolatedCatalogScenario(args, local, 'desktop', { [key]: 'configured' }))
})

test('only the first empty skills search can prove the isolated missing-identity contract', async () => {
  const base = 'http://localhost:3004/mikka'
  const catalog = address => settingsReadRequirements('skills-mcp', { workspace: crypto.randomUUID() }, address)
    .find(read => read.path === '/api/skills/search')
  const error = 'skills_search_identity_unavailable'
  const read = (requirement, { status = 503, data = { error }, query = 'q=&page=0' } = {}) =>
    observedResponse({ requirement, path: requirement.path + '?' + query, status, json: async () => data }).finish()
  const normal = catalog()
  await read(normal, { status: 200, data: { data: [] } })
  await assert.rejects(read(normal), assert.AssertionError)
  const isolated = catalog(base)
  assert.deepEqual((await read(isolated)).catalogUnavailable, { status: 503, error })
  for (const mismatch of [
    { status: 200, data: { data: [] } }, { status: 502 }, { data: { error: 'skills_search_identity_rejected' } },
    { data: { error: 'skills_search_unavailable' } }, { data: { error, extra: true } },
    { query: 'page=0' }, { query: 'q=other&page=0' }, { query: 'q=&page=1' }, { query: 'q=&page=0&page=0' },
  ]) await assert.rejects(read(isolated, mismatch), assert.AssertionError)
  await assert.rejects(read(catalog('mikka://app/mikka')), assert.AssertionError)
  await assert.rejects(read({ ...isolated, path: '/api/skills' }), assert.AssertionError)
})

test('only the exact successful Linear unavailable payload enables its existing status message', async () => {
  for (const [path, status, data, expected] of [
    ['/api/integrations/linear/status', 200, { enabled: false, state: 'unavailable' }, true],
    ['/api/integrations/linear/status', 201, { enabled: false, state: 'unavailable' }, false],
    ['/api/integrations/linear/status', 200, { enabled: true, state: 'unavailable' }, false],
    ['/api/integrations/linear/status', 200, { enabled: false, state: 'disabled' }, false],
    ['/api/integrations/linear/status', 200, { state: 'unavailable' }, false],
    ['/api/integrations/github', 200, { enabled: false, state: 'unavailable' }, false],
  ]) {
    assert.deepEqual(await observedResponse({ path, status, json: async () => data }).finish(), { linearUnavailable: expected })
  }
})

const finalReply = 'The review is complete. Conversations, task details and artifacts are ready.'
const artifactFixture = { artifactTitle: 'Desktop review notes', htmlTitle: 'Desktop review preview', finalReply }

// Offline DOM locators: changes explicitly release visibility waits. No browser,
// application request, sleep or screenshot is involved in this readiness check.
function artifactPage(t, { reply = true, frameReady = true } = {}) {
  const window = new Window()
  const document = window.document
  const pending = new Set()
  const card = title => `<li data-slot="artifact-card"><button><span>${title}</span><span>Document · v1</span></button></li>`
  document.body.innerHTML = `<div id="background">${finalReply}${card(artifactFixture.artifactTitle)}${card(artifactFixture.htmlTitle)}</div>
    <div role="region" aria-label="线程消息"><p id="reply">${reply ? finalReply : ''}</p></div>
    <aside data-slot="context-panel"><div role="tablist" aria-label="线程检查器"><button role="tab">文件</button></div>
    <ul data-slot="thread-artifacts-list"></ul></aside>
    <main data-slot="artifact-detail" hidden><h2>Desktop review</h2><iframe></iframe>
    <div data-slot="artifact-markdown-preview"><p>The workspace shares its components with the web application.</p></div>
    <div id="other-cards">${card(artifactFixture.artifactTitle)}${card(artifactFixture.htmlTitle)}</div></main>`
  const frame = document.querySelector('iframe').contentDocument
  frame.body.innerHTML = frameReady ? '<h1>Desktop review</h1>' : ''
  function locator(roots) {
    const descendants = selector => roots().flatMap(root => [...root.querySelectorAll(selector)])
    const matches = (node, value, exact) => exact ? node.textContent.trim() === value : node.textContent.includes(value)
    const visible = () => roots().some(node => !node.closest?.('[hidden]'))
    return {
      locator: selector => locator(() => descendants(selector)),
      frameLocator: selector => locator(() => descendants(selector).map(node => node.contentDocument)),
      getByRole: (role, { name, exact = false } = {}) => locator(() => descendants(role === 'heading' ? 'h1,h2,h3,h4,h5,h6' : `[role="${role}"]`)
        .filter(node => name instanceof RegExp ? name.test(node.textContent) : node.getAttribute('aria-label') === name || matches(node, name, exact))),
      click: async () => {
        assert.equal(visible(), true)
        const target = roots()[0]
        if (target.getAttribute('role') === 'tab') return
        assert.ok(target.closest('[data-slot="thread-artifacts-list"] button'))
        document.querySelector('main').hidden = false
      },
      getByText: (value, { exact = false } = {}) => locator(() => descendants('*').filter(node => matches(node, value, exact)
        && ![...node.children].some(child => matches(child, value, exact)))),
      waitFor: async () => {
        if (visible()) return
        await new Promise((resolve, reject) => pending.add({ visible, resolve, reject }))
      },
    }
  }
  const update = change => {
    change(document)
    for (const wait of pending) if (wait.visible()) { pending.delete(wait); wait.resolve() }
  }
  const expire = () => {
    for (const wait of pending) wait.reject(new Error('PARITY_FIXTURE_WAIT_TIMEOUT'))
    pending.clear()
  }
  t.after(() => { expire(); window.close() })
  const page = locator(() => [document])
  return { update, expire, frame, addCard: (title, hidden = false) => update(() => {
    const cards = document.querySelector('aside [data-slot="thread-artifacts-list"]')
    cards.insertAdjacentHTML('beforeend', card(title))
    cards.lastElementChild.hidden = hidden
  }), start: name => {
    const state = { completed: false }
    const result = pageReady(page, name, artifactFixture).then(() => { state.completed = true })
    void result.catch(() => {})
    return { state, result }
  } }
}

const nextTurn = () => new Promise(resolve => setImmediate(resolve))

const lifecycleSource = await readFile(new URL('./lifecycle.mjs', import.meta.url), 'utf8')
const selectFixtureSource = lifecycleSource.match(/async function selectFixture\(page\) \{[\s\S]*?\n\}/)?.[0]
const fixtureWorkspace = { workspaceName: 'Fixture', workspace: 'expected' }
const owner = { userId: 'owner' }
const refreshed = (currentAccountId = owner.userId, id = fixtureWorkspace.workspace) => ({
  ok: () => true, json: async () => ({ currentAccountId, workspace: { id } }),
})

function workspacePage({ current = false, clickError, lifecycle = false } = {}) {
  const result = Promise.withResolvers(), calls = []
  const menu = {
    click: async () => calls.push('open'),
    and: title => { assert.equal(title, 'Fixture'); return { waitFor: async () => calls.push('ready') } },
  }
  const item = {
    filter: ({ has }) => { calls.push(has); return item },
    waitFor: async () => {},
    locator: selector => { assert.equal(selector, '[aria-label="当前工作区"]'); return { count: () => Number(current) } },
    click: async () => { calls.push('click'); if (clickError) throw clickError },
  }
  const page = {
    getByRole(role, options) {
      if (role === 'button') { assert.equal(options.name, '切换工作区'); return menu }
      assert.equal(role, 'menuitem')
      return item
    },
    getByText: (text, options) => { assert.ok(options.exact); return text },
    getByTitle: (text, options) => { assert.ok(options.exact); return text },
    evaluate: async () => 'zh-CN',
    waitForResponse(predicate, { timeout }) {
      assert.equal(timeout, lifecycle ? 60_000 : 45_000)
      calls.push('observe')
      const response = (url, method = 'GET') => ({ url: () => url, request: () => ({ method: () => method }) })
      assert.ok(predicate(response('mikka://app/mikka/api/workspace/switcher')))
      assert.ok(predicate(response('https://example.test/mikka/api/workspace/switcher')))
      assert.ok(!predicate(response('https://example.test/mikka/api/rpc', 'POST')))
      assert.ok(!predicate(response('https://example.test/mikka/api/workspace/switcher', 'POST')))
      return result.promise
    },
  }
  const select = lifecycle ? vm.runInNewContext('(' + selectFixtureSource + ')', {
    selectParityWorkspace, scope: { owner }, fixtures: { fixture: fixtureWorkspace },
    ownerEmail: 'owner@example.test', usable: async () => calls.push('usable'),
  }) : page => selectParityWorkspace(page, fixtureWorkspace, owner.userId)
  return { calls, result, start: () => select(page) }
}

for (const lifecycle of [false, true]) {
  const label = lifecycle ? 'lifecycle' : 'parity'
  const prefix = lifecycle ? ['open', 'Fixture', 'owner@example.test'] : ['open', 'Fixture']
  const ready = lifecycle ? ['ready', 'usable'] : ['ready']
  test(label + ' waits for the selected account and workspace before reading the renderer', async () => {
    const f = workspacePage({ lifecycle })
    const done = f.start()
    await nextTurn()
    assert.deepEqual(f.calls, [...prefix, 'observe', 'click'])
    f.result.resolve(refreshed())
    assert.equal(await done, lifecycle ? 'zh-CN' : undefined)
    assert.deepEqual(f.calls, [...prefix, 'observe', 'click', ...ready])
  })
  test(label + ' closes an already selected item exactly once without a refresh', async () => {
    const f = workspacePage({ lifecycle, current: true })
    await f.start()
    assert.deepEqual(f.calls, [...prefix, 'click', ...ready])
  })
  test(label + ' rejects failed reads and stale or same-name cross-account selections', async () => {
    for (const response of [refreshed('peer'), refreshed('owner', 'other'), { ok: () => false }]) {
      const f = workspacePage({ lifecycle })
      const done = f.start()
      f.result.resolve(response)
      await assert.rejects(done, { name: 'AssertionError' })
      assert.deepEqual(f.calls, [...prefix, 'observe', 'click'])
    }
  })
  test(label + ' preserves the refresh failure without retrying the switch', async () => {
    const f = workspacePage({ lifecycle })
    const failed = new Error('SWITCHER_TIMEOUT')
    const done = f.start()
    await nextTurn()
    f.result.reject(failed)
    await assert.rejects(done, error => error === failed)
    assert.deepEqual(f.calls, [...prefix, 'observe', 'click'])
  })
  test(label + ' preserves click failures while observing a later close', async () => {
    const failed = new Error('WORKSPACE_CLICK_FAILED')
    const f = workspacePage({ lifecycle, clickError: failed })
    await assert.rejects(f.start(), error => error === failed)
    f.result.reject(new Error('PAGE_CLOSED'))
    await nextTurn()
    assert.deepEqual(f.calls, [...prefix, 'observe', 'click'])
  })
}

for (const name of ['artifact-markdown', 'artifact-html']) {
  test(`${name} waits for both visible thread cards, not background or partial matches`, { timeout: 1000 }, async t => {
    const f = artifactPage(t)
    const { state, result } = f.start(name)
    await nextTurn()
    assert.equal(state.completed, false, 'background and dialog-body cards cannot complete the thread')
    f.addCard(artifactFixture.artifactTitle)
    await nextTurn()
    assert.equal(state.completed, false, 'one card is not the completed fixture')
    f.addCard(`${artifactFixture.htmlTitle} incomplete`)
    await nextTurn()
    assert.equal(state.completed, false, 'a partial title match is not the fixture card')
    f.update(document => document.querySelector('aside [data-slot="artifact-card"]:last-child').remove())
    f.addCard(artifactFixture.htmlTitle, true)
    await nextTurn()
    assert.equal(state.completed, false, 'a hidden card cannot be captured')
    f.update(document => { document.querySelector('aside [data-slot="artifact-card"]:last-child').hidden = false })
    await result
    assert.equal(state.completed, true)
  })

  test(`${name} requires the final reply in the open thread`, { timeout: 1000 }, async t => {
    const f = artifactPage(t, { reply: false })
    f.addCard(artifactFixture.artifactTitle)
    f.addCard(artifactFixture.htmlTitle)
    const { state, result } = f.start(name)
    await nextTurn()
    assert.equal(state.completed, false, 'a background reply does not complete the open thread')
    f.update(document => document.querySelector('main').insertAdjacentHTML('beforeend', `<p>${finalReply}</p>`))
    await nextTurn()
    assert.equal(state.completed, false, 'the document is not the thread')
    f.update(document => { document.querySelector('#reply').textContent = finalReply })
    await result
    assert.equal(state.completed, true)
  })

  test(`${name} fails when a required thread card never arrives`, { timeout: 1000 }, async t => {
    const f = artifactPage(t)
    f.addCard(artifactFixture.artifactTitle)
    const { state, result } = f.start(name)
    await nextTurn()
    assert.equal(state.completed, false)
    f.expire()
    await assert.rejects(result, /PARITY_FIXTURE_WAIT_TIMEOUT/)
  })
}

test('artifact HTML still requires the rendered iframe document', { timeout: 1000 }, async t => {
  const f = artifactPage(t, { frameReady: false })
  f.addCard(artifactFixture.artifactTitle)
  f.addCard(artifactFixture.htmlTitle)
  const { state, result } = f.start('artifact-html')
  await nextTurn()
  assert.equal(state.completed, false)
  f.update(() => { f.frame.body.innerHTML = '<h1>Desktop review</h1>' })
  await result
  assert.equal(state.completed, true)
})

const taskFixture = { finalReply, issueTitle: 'Review the desktop workspace', issueIdentifier: 'DEV-1', thread: 'thread' }

function taskReadiness(pending) {
  const waiting = Promise.withResolvers()
  const wait = key => key === pending ? waiting.promise : Promise.resolve()
  const marker = key => ({ waitFor: () => wait(key) })
  const title = {
    _apiName: 'Locator',
    async _expect(expression, options) {
      if (expression === 'to.be.editable') await wait('editable-title')
      else {
        assert.equal(expression, 'to.have.value')
        assert.equal(options.expectedText[0].string, taskFixture.issueTitle)
        await wait('saved-title')
      }
      return { matches: true }
    },
  }
  const task = {
    getByText(value, options) {
      assert.equal(options.exact, true)
      if (value === taskFixture.issueIdentifier) return marker('identifier')
      assert.equal(value, '未关联工厂')
      return marker('presentation')
    },
    getByLabel(label) { assert.equal(label, '任务标题'); return title },
    getByRole(role, { name, exact }) {
      assert.equal(exact, true)
      if (role === 'heading') { assert.equal(name, taskFixture.issueTitle); return marker('heading') }
      assert.equal(role, 'button')
      assert.ok(['编辑', '取消'].includes(name))
      return { click: async () => {} }
    },
    locator(selector) {
      if (selector === '[data-slot="task-description"]') return { getByText(value) {
        assert.equal(value, 'Review conversations, task details, artifacts and workspace settings in the desktop app.')
        return marker('description')
      } }
      assert.equal(selector, '[data-slot="task-thread-item"]')
      return { getByRole: () => ({ ...marker('thread-row'), click: async () => {} }) }
    },
  }
  const page = {
    getByRole(role, { name }) {
      if (role === 'dialog') {
        assert.equal(name, '任务详情')
        return { locator(selector) { assert.equal(selector, '[data-slot="task-detail"]'); return task } }
      }
      assert.equal(role, 'region')
      assert.equal(name, '线程消息')
      return { getByText(value, options) {
        assert.equal(value, finalReply)
        assert.equal(options.exact, true)
        return marker('thread-reply')
      } }
    },
    waitForURL(match) {
      assert.ok(match(new URL('https://example.test/?view=thread:thread')))
      assert.ok(!match(new URL('https://example.test/?view=thread:run')))
      return wait('thread-route')
    },
  }
  return { page, release: waiting.resolve }
}

for (const pending of ['heading', 'identifier', 'presentation', 'editable-title', 'saved-title', 'description', 'thread-row', 'thread-route', 'thread-reply']) {
  test(`task-thread capture waits for ${pending} even when all its other reads are ready`, async t => {
    const { page, release } = taskReadiness(pending)
    t.after(release)
    let completed = false
    let failure
    const ready = pageReady(page, 'task-thread', taskFixture).then(() => { completed = true }, error => { failure = error })
    await new Promise(resolve => setImmediate(resolve))
    assert.ifError(failure)
    assert.equal(completed, false, 'mask collection must not begin while an independent read is unrendered')
    release()
    await ready
    assert.ifError(failure)
    assert.equal(completed, true)
  })
}

const whitePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQImWP4jwYYSBcAAHg8P8HaEZ1pAAAAAElFTkSuQmCC', 'base64')
const blackPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWNgYGD4j4ZJFQAABloP8TIttywAAAAASUVORK5CYII=', 'base64')

test('identical pixels with different mask geometry still fail and retain both geometries', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mikka-parity-masks-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const before = { bytes: whitePng, masks: [{ kind: 'time', x: 0, y: 0, width: 1, height: 1 }] }
  const after = { bytes: whitePng, masks: [{ kind: 'time', x: 1, y: 0, width: 1, height: 1 }] }
  const report = await compareImages(before, after, join(directory, 'diff.png'))
  assert.equal(report.changedPixels, 0)
  assert.equal(report.maskGeometryMatches, false)
  assert.equal(report.passed, false)
  const retained = JSON.parse(JSON.stringify(report))
  assert.deepEqual(retained.masks, before.masks)
  assert.deepEqual(retained.afterMasks, after.masks)
})

test('matching masks preserve the unchanged strict pixel comparison', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mikka-parity-pixels-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const original = { bytes: whitePng, masks: [] }
  const same = await compareImages(original, original, join(directory, 'same.png'))
  assert.equal(same.passed, true)
  const changed = await compareImages(original, { bytes: blackPng, masks: [] }, join(directory, 'different.png'))
  assert.equal(changed.maskGeometryMatches, true)
  assert.equal(changed.changedRatio, 1)
  assert.equal(changed.maximumRatio, 0.001)
  assert.equal(changed.passed, false)
})

test('the cold sample records the measured length only after exact composer readback', async () => {
  const body = lifecycleSource.match(/async function usable\(page, draft = ''\) \{[\s\S]*?\n\}/)?.[0]
  assert.ok(body)
  const expected = 'Lifecycle readiness draft'
  for (const measured of [expected, '', 'x'.repeat(expected.length)]) {
    const evidence = {}
    let fills = 0
    const input = { first: () => input, waitFor: async () => {},
      fill: async value => { assert.equal(value, expected); fills++ }, inputValue: async () => measured }
    const page = { getByRole: role => { assert.equal(role, 'region'); return { getByText: () => input } }, locator: selector => { assert.equal(selector, '[data-slot="composer"] textarea:not([aria-hidden="true"]):visible'); return input },
      waitForFunction: async () => {} }
    const usable = vm.runInNewContext(`(${body})`, { assert, evidence, composerSelector, message: 'seeded chat',
      assertNativeViewport: async () => {}, viewport: {}, readComposerDiagnostics: async () => ({}) })
    if (measured === expected) assert.equal(await usable(page, expected), 25)
    else {
      await assert.rejects(usable(page, expected), { name: 'AssertionError' })
      assert.equal(evidence.composerFailure.expectedLength, 25)
    }
    assert.equal(fills, 1)
  }
})
