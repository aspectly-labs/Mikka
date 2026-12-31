import test from 'node:test'
import assert from 'node:assert/strict'

import { appExternalUrl, externalUrl, isTrustedFrame, navigationDecision, trimTrailingChar } from './security'
import { allowBundledRequest, allowsOfficialUpdateGate, isOfficialServer, OFFICIAL_SERVER } from './server-policy'

const APP = 'https://app.aspectlylabs.com/mikka'

test('only the exact app origin is trusted', () => {
  assert.equal(isTrustedFrame('https://app.aspectlylabs.com/mikka/en', APP), true)
  assert.equal(isTrustedFrame('https://app.aspectlylabs.com.evil.example/mikka', APP), false)
  assert.equal(isTrustedFrame('https://app.aspectlylabs.com@evil.example/mikka', APP), false)
  assert.equal(isTrustedFrame('https://evil.example/mikka', APP), false)
  assert.equal(isTrustedFrame(undefined, APP), false)
  assert.equal(isTrustedFrame('not a url', APP), false)
})

test('credentials and non-URLs never grant renderer access', () => {
  for (const input of ['https://user:pass@app.aspectlylabs.com/mikka', 'javascript:alert(1)', 'not a url']) {
    assert.equal(isTrustedFrame(input, APP), false)
    assert.equal(isTrustedFrame(APP, input), false)
    assert.equal(navigationDecision(input, APP), 'deny')
    assert.equal(appExternalUrl(APP, input), null)
  }
})

test('navigation keeps only the app, opens every other HTTPS URL externally', () => {
  assert.equal(navigationDecision('https://app.aspectlylabs.com/mikka/issue/1', APP), 'allow')
  assert.equal(navigationDecision('https://github.com/login/oauth/authorize', APP), 'external')
  assert.equal(navigationDecision('https://accounts.google.com/o/oauth2/auth', APP), 'external')
  assert.equal(navigationDecision('https://docs.example/page', APP), 'external')
  assert.equal(navigationDecision('mailto:support@example.com', APP), 'external')
  // A lookalike host never loads in the app window; it goes to the system browser.
  assert.equal(navigationDecision('http://evil.example/mikka', APP), 'external')
  assert.equal(navigationDecision('file:///etc/passwd', APP), 'deny')
  assert.equal(navigationDecision('javascript:alert(1)', APP), 'deny')
})

test('external opens accept only HTTP(S) and mailto without credentials', () => {
  assert.equal(externalUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1')
  assert.equal(externalUrl('mailto:support@example.com'), 'mailto:support@example.com')
  assert.equal(externalUrl('http://example.com'), 'http://example.com/')
  assert.equal(externalUrl('file:///etc/passwd'), null)
  assert.equal(externalUrl('data:text/html,hi'), null)
  assert.equal(externalUrl('https://user:pass@example.com'), null)
  assert.equal(externalUrl(`https://example.com/${'a'.repeat(2_048)}`), null)
})

test('external app-origin opens stay on the app origin', () => {
  assert.equal(appExternalUrl('https://app.aspectlylabs.com/mikka/sign-in?desktop=1', APP), 'https://app.aspectlylabs.com/mikka/sign-in?desktop=1')
  assert.equal(appExternalUrl('http://localhost:3000/mikka/sign-in', 'http://localhost:3000/mikka'), 'http://localhost:3000/mikka/sign-in')
  assert.equal(appExternalUrl('https://self.example/tools/mikka/sign-in', 'https://self.example/tools/mikka///'), 'https://self.example/tools/mikka/sign-in')
  assert.equal(appExternalUrl('https://app.aspectlylabs.com.evil.example/mikka/sign-in', APP), null)
  assert.equal(appExternalUrl('https://self.example/another/sign-in', 'https://self.example/mikka'), null)
  assert.equal(appExternalUrl('https://self.example/mikka-other/sign-in', 'https://self.example/mikka'), null)
  assert.equal(appExternalUrl('https://evil.example/mikka/sign-in', APP), null)
  assert.equal(appExternalUrl('file:///etc/passwd', APP), null)
  assert.equal(appExternalUrl('https://user:pass@app.aspectlylabs.com/mikka/sign-in', APP), null)
})

test('trimTrailingChar removes repeated trailing delimiters linearly', () => {
  assert.equal(trimTrailingChar('/mikka///', '/'), '/mikka')
  assert.equal(trimTrailingChar('///', '/'), '')
  assert.equal(trimTrailingChar('/mikka', '/'), '/mikka')
  assert.equal(trimTrailingChar('', '/'), '')
  assert.equal(trimTrailingChar('app.aspectlylabs.com...', '.'), 'app.aspectlylabs.com')
})

test('<all_urls> bundled request gate allows only local schemes and active-server network destinations', () => {
  const cloud = { serverUrl: OFFICIAL_SERVER, ownerId: 'owner' }
  const selfHosted = { serverUrl: 'https://self.example/tools/mikka', ownerId: 'owner' }
  for (const local of ['mikka://app/mikka', 'devtools://devtools/bundled/inspector.html', 'data:image/png;base64,AA==', 'blob:mikka://app/id']) {
    assert.equal(allowBundledRequest(null, local), true, local)
    assert.equal(allowBundledRequest(selfHosted, local), true, local)
    assert.equal(allowBundledRequest(cloud, local), true, local)
  }
  for (const denied of ['file:///etc/passwd', 'ftp://files.example/a', 'javascript:alert(1)', 'not-a-url', 'https://user:pass@app.aspectlylabs.com/mikka']) {
    assert.equal(allowBundledRequest(null, denied), false, denied)
    assert.equal(allowBundledRequest(selfHosted, denied), false, denied)
    assert.equal(allowBundledRequest(cloud, denied), false, denied)
  }
  assert.equal(allowBundledRequest(null, 'https://app.aspectlylabs.com/mikka/api/version'), false)
  assert.equal(allowBundledRequest(cloud, 'https://cdn.example/avatar.png'), true)
  assert.equal(allowBundledRequest(selfHosted, 'https://cdn.example/avatar.png'), false)
  assert.equal(allowBundledRequest(selfHosted, 'https://self.example/tools/mikka/api/media'), true)
  assert.equal(allowBundledRequest(selfHosted, 'https://self.example/mikka/api/media'), false)
  assert.equal(allowBundledRequest(selfHosted, 'wss://self.example/tools/mikka/v1/live/socket'), true)
})

test('update gate allows official Cloud when signed out or signed in, never self-hosted or unselected targets', () => {
  const cloud = { serverUrl: OFFICIAL_SERVER, ownerId: 'owner' }
  const selfHosted = { serverUrl: 'https://self.example/mikka', ownerId: 'owner' }
  assert.equal(isOfficialServer(OFFICIAL_SERVER), true)
  assert.equal(isOfficialServer('https://self.example/mikka'), false)
  assert.equal(allowsOfficialUpdateGate(null, OFFICIAL_SERVER, true), true)
  assert.equal(allowsOfficialUpdateGate(null, OFFICIAL_SERVER, false), false)
  assert.equal(allowsOfficialUpdateGate(null, 'https://self.example/mikka', true), false)
  assert.equal(allowsOfficialUpdateGate(cloud, OFFICIAL_SERVER, true), true)
  assert.equal(allowsOfficialUpdateGate(selfHosted, 'https://self.example/mikka', true), false)
})

test('plain-HTTP links open in the system browser like HTTPS; other schemes stay denied', () => {
  assert.equal(externalUrl('http://example.com/docs'), 'http://example.com/docs')
  assert.equal(navigationDecision('http://example.com/docs', APP), 'external')
  assert.equal(externalUrl('http://user:pass@example.com'), null)
  assert.equal(externalUrl('file:///etc/passwd'), null)
  assert.equal(externalUrl('javascript:alert(1)'), null)
})
