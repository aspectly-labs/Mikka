import test from 'node:test'
import assert from 'node:assert/strict'

import { desktopAuthState, desktopLoopbackCallback, desktopSameOriginRequest } from './desktop-auth'

const state = 'a'.repeat(48)

test('native handoff origin checks work on any exact server origin and reject cross-site browser traffic', () => {
  for (const origin of ['https://self.example.test', 'http://localhost:3030', 'https://app.aspectlylabs.com']) {
    const request = (headers: Record<string, string>) => new Request(`${origin}/mikka/api/desktop/begin`, { headers })
    assert.equal(desktopSameOriginRequest(request({ origin, 'sec-fetch-site': 'same-origin' })), true)
    assert.equal(desktopSameOriginRequest(request({})), true)
    for (const headers of [{ origin: 'https://attacker.example' }, { origin: 'null' }, { origin, 'sec-fetch-site': 'cross-site' }, { origin, 'sec-fetch-site': 'same-site' }] as Record<string, string>[]) {
      assert.equal(desktopSameOriginRequest(request(headers)), false)
    }
  }
})

test('only an unadorned loopback callback is accepted', () => {
  assert.equal(desktopLoopbackCallback('http://127.0.0.1:49152/auth/callback'), 'http://127.0.0.1:49152/auth/callback')
  assert.equal(desktopLoopbackCallback('http://localhost:49152/auth/callback'), 'http://127.0.0.1:49152/auth/callback')
  const callback = 'http://127.0.0.1:49152/auth/callback'
  assert.equal(desktopLoopbackCallback([callback, callback]), null)
  for (const value of [
    'https://127.0.0.1:49152/auth/callback',
    'https://localhost:49152/auth/callback',
    'http://localhost.evil.test:49152/auth/callback',
    'http://[::1]:49152/auth/callback',
    'http://127.0.0.1/auth/callback',
    'http://localhost/auth/callback',
    'http://127.0.0.1:49152/other',
    'http://127.0.0.1:49152/auth/callback?x=1',
    'http://localhost:49152/auth/callback?target=127.0.0.1',
    'http://localhost:49152/auth/callback#fragment',
    'http://user:pass@127.0.0.1:49152/auth/callback',
    'http://user:pass@localhost:49152/auth/callback',
    'not a url',
  ]) assert.equal(desktopLoopbackCallback(value), null, value)
})

test('the desktop state must be URL-safe and bounded', () => {
  assert.equal(desktopAuthState(state), state)
  assert.equal(desktopAuthState([state, state]), null)
  assert.equal(desktopAuthState('short'), null)
  assert.equal(desktopAuthState(`${'a'.repeat(16)}!`), null)
  assert.equal(desktopAuthState('a'.repeat(129)), null)
})

test('challenge, verifier and code shapes are bounded', async () => {
  const { desktopAuthChallenge, desktopAuthCode, desktopAuthVerifier } = await import('./desktop-auth')
  assert.equal(desktopAuthChallenge('a'.repeat(43)), 'a'.repeat(43))
  assert.equal(desktopAuthChallenge('a'.repeat(42)), null)
  assert.equal(desktopAuthVerifier('a'.repeat(42)), null)
  assert.equal(desktopAuthVerifier('a'.repeat(129)), null)
  assert.equal(desktopAuthCode('a'.repeat(31)), null)
  assert.equal(desktopAuthCode('a'.repeat(43)), 'a'.repeat(43))
})
