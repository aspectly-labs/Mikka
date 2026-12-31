import test from 'node:test'
import assert from 'node:assert/strict'

import { RENDERER_URL } from './bundled-policy'
import { activatedExternalUrl, appExternalUrl, isTrustedFrame, navigationDecision, resolveNotificationDeepLink, trimTrailingChar } from './security'
import { allowBundledRequest, allowsOfficialUpdateGate, isOfficialServer, OFFICIAL_SERVER } from './server-policy'

const APP = 'https://app.aspectlylabs.com/mikka'

test('only bundled mikka://app renderer pages are trusted frames; remote HTTP(S) origins are rejected', () => {
  assert.equal(isTrustedFrame(`${RENDERER_URL}/en`, RENDERER_URL), true)
  assert.equal(isTrustedFrame('https://app.aspectlylabs.com/mikka/en', APP), false)
  assert.equal(isTrustedFrame('https://app.aspectlylabs.com/mikka/en', RENDERER_URL), false)
  assert.equal(isTrustedFrame('http://localhost:3000/mikka', 'http://localhost:3000/mikka'), false)
  assert.equal(isTrustedFrame('mikka://app.evil.example/mikka', RENDERER_URL), false)
  assert.equal(isTrustedFrame('mikka://user@app/mikka', RENDERER_URL), false)
  assert.equal(isTrustedFrame(undefined, RENDERER_URL), false)
  assert.equal(isTrustedFrame('not a url', RENDERER_URL), false)
})

test('credentials and non-URLs never grant renderer access', () => {
  for (const input of ['https://user:pass@app.aspectlylabs.com/mikka', 'mikka://user:pass@app/mikka', 'javascript:alert(1)', 'not a url']) {
    assert.equal(isTrustedFrame(input, RENDERER_URL), false)
    assert.equal(isTrustedFrame(RENDERER_URL, input), false)
    assert.equal(navigationDecision(input, RENDERER_URL), 'deny')
    assert.equal(appExternalUrl(APP, input), null)
  }
})

test('navigation keeps only bundled mikka://app pages and denies every remote or external target', () => {
  assert.equal(navigationDecision(`${RENDERER_URL}/issue/1`, RENDERER_URL), 'allow')
  assert.equal(navigationDecision('mikka://app/', RENDERER_URL), 'allow')
  assert.equal(navigationDecision('https://app.aspectlylabs.com/mikka/issue/1', APP), 'deny')
  assert.equal(navigationDecision('https://github.com/login/oauth/authorize', RENDERER_URL), 'deny')
  assert.equal(navigationDecision('https://github.com/login/oauth/authorize', APP), 'deny')
  assert.equal(navigationDecision('https://accounts.google.com/o/oauth2/auth', RENDERER_URL), 'deny')
  assert.equal(navigationDecision('https://docs.example/page', RENDERER_URL), 'deny')
  assert.equal(navigationDecision('mailto:support@example.com', RENDERER_URL), 'deny')
  assert.equal(navigationDecision('http://evil.example/mikka', RENDERER_URL), 'deny')
  assert.equal(navigationDecision('file:///etc/passwd', RENDERER_URL), 'deny')
  assert.equal(navigationDecision('javascript:alert(1)', RENDERER_URL), 'deny')
})

test('external opens accept only HTTP(S) and mailto without credentials', () => {
  assert.equal(activatedExternalUrl('https://example.com/a?b=1', APP, true), 'https://example.com/a?b=1')
  assert.equal(activatedExternalUrl('mailto:support@example.com', APP, true), 'mailto:support@example.com')
  assert.equal(activatedExternalUrl('http://example.com', APP, true), 'http://example.com/')
  assert.equal(activatedExternalUrl('file:///etc/passwd', APP, true), null)
  assert.equal(activatedExternalUrl('data:text/html,hi', APP, true), null)
  assert.equal(activatedExternalUrl('https://user:pass@example.com', APP, true), null)
  assert.equal(activatedExternalUrl(`https://example.com/${'a'.repeat(2_048)}`, APP, true), null)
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

test('plain-HTTP links open via activatedExternalUrl like HTTPS while renderer navigation stays denied', () => {
  assert.equal(activatedExternalUrl('http://example.com/docs', APP, true), 'http://example.com/docs')
  assert.equal(navigationDecision('http://example.com/docs', RENDERER_URL), 'deny')
  assert.equal(navigationDecision('http://example.com/docs', APP), 'deny')
  assert.equal(activatedExternalUrl('http://user:pass@example.com', APP, true), null)
  assert.equal(activatedExternalUrl('file:///etc/passwd', APP, true), null)
  assert.equal(activatedExternalUrl('javascript:alert(1)', APP, true), null)
})

test('notification deep-links resolve internal relative and mikka://app/mikka/... routes and reject external URLs or traversal', () => {
  assert.deepEqual(
    resolveNotificationDeepLink('/?view=thread%3A123&question=q1'),
    { href: '/?view=thread%3A123&question=q1', deepLink: 'mikka://app/mikka/?view=thread%3A123&question=q1' },
  )
  assert.deepEqual(
    resolveNotificationDeepLink('mikka://app/mikka/?view=thread%3A123'),
    { href: '/?view=thread%3A123', deepLink: 'mikka://app/mikka/?view=thread%3A123' },
  )
  assert.deepEqual(
    resolveNotificationDeepLink('mikka://app/mikka/threads/abc'),
    { href: '/threads/abc', deepLink: 'mikka://app/mikka/threads/abc' },
  )
  for (const denied of [
    'https://evil.example/threads/abc',
    'http://localhost:3000/mikka',
    'file:///etc/passwd',
    'javascript:alert(1)',
    '//evil.example/path',
    'mikka://evil/mikka/threads/abc',
    'mikka://app/mikka/api/secret',
    'mikka://app/mikka/assets/app.js',
    '/api/secret',
    '/../outside',
    '/%2e%2e/outside',
    '/threads/a\nb',
  ]) {
    assert.equal(resolveNotificationDeepLink(denied), null, denied)
  }
})
