import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { GET } from '../../app/api/web/complete/route'
import { webAuthSignInPath } from './auth'
import { webAuthConfirmedNavigation, webAuthStateHash, webBearer } from './auth-server'
import { officialWebCallback, webConnectionURL } from './policy'
import { desktopAuthState } from '../desktop-auth'
import { sha256Hex } from '../desktop-auth-server'

const flow = { state: 'abcdefghijklmnop', callback: 'https://app.aspectlylabs.com/mikka/api/web/complete' }
test('web handoff targets sign-in with a single state and exact callback', () => {
  const url = new URL(webAuthSignInPath(flow), 'https://selfhost.example')
  assert.match(url.pathname, /\/sign-in$/)
  assert.deepEqual([...url.searchParams], [['web', '1'], ['web_state', flow.state], ['web_callback', flow.callback]])
  assert.equal(desktopAuthState([flow.state, flow.state]), null)
  assert.equal(officialWebCallback('http://evil.example/api/web/complete', {}), null)
  assert.notEqual(webAuthStateHash(flow.state), sha256Hex(flow.state))
})

test('binding requires same-origin confirmation; bearer parsing never accepts cookies', () => {
  const request = (headers: Record<string, string>) => new Request('https://selfhost.example/api/web/return', { headers })
  assert.equal(webAuthConfirmedNavigation(request({ 'sec-fetch-site': 'same-origin' })), true)
  assert.equal(webAuthConfirmedNavigation(request({ 'sec-fetch-site': 'cross-site', referer: 'https://selfhost.example/sign-in' })), false)
  assert.equal(webAuthConfirmedNavigation(request({})), false)
  assert.equal(webBearer(request({ cookie: 'session=someone' })), null)
  assert.equal(webBearer(request({ authorization: 'Bearer token, Bearer other' })), null)
})

test('completion posts code and state only to the configured opener from the selected installation', async () => {
  const path = '/tenant/api/web/complete'
  const response = await GET(new Request('https://selfhost.example' + path, { headers: { 'X-Request-Id': 'web-complete' } }))
  assert.equal(response.headers.get('X-Request-Id'), 'web-complete')
  const html = await response.text()
  const script = /<script>([\s\S]+)<\/script>/.exec(html)![1]
  const digest = createHash('sha256').update(script).digest('base64')
  assert.ok(response.headers.get('content-security-policy')?.includes(`'sha256-${digest}'`))
  assert.equal(response.headers.has('set-cookie'), false)
  assert.match(response.headers.get('cache-control')!, /no-store/)
  const origin = new URL(webConnectionURL()!).origin
  const code = 'x'.repeat(43)
  const proof = '#' + new URLSearchParams({ state: flow.state, code, opener: origin, token: 'ignored' })
  const cleared = ['clear', null, '', path]
  function run(fragment: string, mode = 'opener') {
    const calls: unknown[] = []
    const opener = { closed: mode === 'closed', postMessage: (message: unknown, to: string) => calls.push(['message', JSON.parse(JSON.stringify(message)), to]) }
    const window = { opener: mode === 'missing' ? null : opener, close: () => calls.push(['close']), top: {} }
    if (mode !== 'iframe') window.top = window
    runInNewContext(script, {
      location: { hash: fragment, pathname: path, search: '?ignored', origin: 'https://selfhost.example' },
      history: { replaceState: (...args: unknown[]) => calls.push(['clear', ...args]) },
      URLSearchParams, window,
      BroadcastChannel: class { constructor() { assert.fail('cross-window broadcast') } },
    })
    return calls
  }
  assert.deepEqual(run(proof), [
    cleared,
    ['message', { type: 'mikka.web.handoff', state: flow.state, code }, origin],
    ['close'],
  ])
  for (const mode of ['missing', 'closed', 'iframe']) assert.deepEqual(run(proof, mode), [cleared])
  for (const fragment of [proof + '&state=other', proof + '&code=other', proof + '&opener=other',
    proof.replace(encodeURIComponent(origin), 'https://foreign.test'), '#state=' + flow.state + '&code=' + code]) {
    assert.deepEqual(run(fragment), [cleared])
  }
})
