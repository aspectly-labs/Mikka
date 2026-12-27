import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_POSTHOG_API_HOST } from '../public-env.mjs'
import {
  DEFAULT_LOCAL_APP_ORIGIN,
  DEFAULT_LOCAL_DEV_ORIGIN,
  DEFAULT_LOCAL_EVE_ORIGIN,
  INTERNAL_PRODUCT_ORIGIN,
  isLoopbackHost,
  isLoopbackHttpOrigin,
  loopbackUrl,
  resolveEveProxyOrigin,
  resolveEveServerEndpoint,
  resolveInternalProductOrigin,
  resolveLocalAppOrigin,
  resolveLocalDevOrigin,
  syntheticLocalRequest,
} from './hosts'
import {
  getNodeEnv,
  getPublicBasePath,
  getPublicPosthogHost,
  getPublicPosthogKey,
  getPublicUiOverlaySha,
  getTestBuildSha,
  isProductionEnv,
  publicEnv,
} from './public'
import { envExact, envString, readEnv } from './server'

test('server readers distinguish raw, trimmed, absent and exact settings', () => {
  const env = Object.freeze({ BLANK: '   ', EMPTY: '', ENABLED: '1', PADDED: ' 1 ' })
  assert.equal(readEnv('BLANK', env), '   ')
  assert.equal(readEnv('EMPTY', env), '')
  assert.equal(readEnv('UNSET', env), undefined)
  assert.equal(envString('BLANK', env), undefined)
  assert.equal(envString('PADDED', env), '1')
  assert.equal(envExact('ENABLED', undefined, env), true)
  assert.equal(envExact('PADDED', '1', env), false)
  assert.equal(envExact('EMPTY', '', env), true)
})

test('public env boundary validates public settings and preserves legacy NEXT_PUBLIC fallback', () => {
  const env = {
    NODE_ENV: 'production',
    MIKKA_BASE_PATH: '/mikka',
    MIKKA_PUBLIC_POSTHOG_KEY: 'phc_new',
    POSTHOG_HOST: 'https://eu.i.posthog.com/',
    NEXT_PUBLIC_TURNSTILE_SITE_KEY: 'turnstile_legacy',
  }
  assert.equal(getNodeEnv(env), 'production')
  assert.equal(publicEnv('MIKKA_DAEMON_PACKAGE_NAME', env, '@aspectlylabs/mikka'), '@aspectlylabs/mikka')
  assert.equal(getPublicBasePath(env), '/mikka')
  assert.equal(getPublicPosthogKey(env), 'phc_new')
  assert.equal(getPublicPosthogHost(env), 'https://eu.i.posthog.com')
  assert.equal(getPublicPosthogHost({}), DEFAULT_POSTHOG_API_HOST)
  // N2: getPublicPosthogHost trims whitespace and falls back on blank or invalid http(s) URLs
  assert.equal(getPublicPosthogHost({ POSTHOG_HOST: '  https://eu.i.posthog.com///  ' }), 'https://eu.i.posthog.com')
  assert.equal(getPublicPosthogHost({ POSTHOG_HOST: 'https://eu.i.posthog.com/ingest/' }), 'https://eu.i.posthog.com/ingest')
  assert.equal(getPublicPosthogHost({ POSTHOG_HOST: '' }), DEFAULT_POSTHOG_API_HOST)
  assert.equal(getPublicPosthogHost({ POSTHOG_HOST: '   ' }), DEFAULT_POSTHOG_API_HOST)
  assert.equal(getPublicPosthogHost({ POSTHOG_HOST: '///' }), DEFAULT_POSTHOG_API_HOST)
  assert.equal(getPublicPosthogHost({ POSTHOG_HOST: 'https:///' }), DEFAULT_POSTHOG_API_HOST)
  assert.equal(getPublicPosthogHost({ POSTHOG_HOST: 'ftp://eu.i.posthog.com' }), DEFAULT_POSTHOG_API_HOST)
  assert.equal(getPublicPosthogHost({ POSTHOG_HOST: 'javascript:alert(1)' }), DEFAULT_POSTHOG_API_HOST)
  assert.equal(getPublicPosthogHost({ POSTHOG_HOST: 'not a valid url' }), DEFAULT_POSTHOG_API_HOST)
  assert.equal(publicEnv('MIKKA_PUBLIC_TURNSTILE_SITE_KEY', env), 'turnstile_legacy')
  assert.equal(getPublicUiOverlaySha({ MIKKA_UI_OVERLAY_SHA: 'abc1234' }), 'abc1234')
  assert.equal(getPublicUiOverlaySha({}), '')
  assert.equal(getTestBuildSha({ MIKKA_TEST_BUILD_SHA: 'def5678' }), 'def5678')
  assert.equal(getTestBuildSha({}), '')
  assert.equal(isProductionEnv(env), true)
  assert.equal(isProductionEnv({ NODE_ENV: 'development' }), false)
})

test('hosts boundary validates loopback checks and resolves local/internal origins deterministically', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true)
  assert.equal(isLoopbackHost('localhost'), true)
  assert.equal(isLoopbackHost('[::1]'), true)
  assert.equal(isLoopbackHost('::1'), true)
  assert.equal(isLoopbackHost('sub.localhost'), false)
  assert.equal(isLoopbackHost('sub.localhost', { allowSubdomain: true }), true)
  assert.equal(isLoopbackHost('a.localhost', { allowSubdomain: true }), true)
  assert.equal(isLoopbackHost('a-b.c-d.localhost', { allowSubdomain: true }), true)
  assert.equal(isLoopbackHost('SUB.LOCALHOST', { allowSubdomain: true }), true)
  assert.equal(isLoopbackHost(`${'a'.repeat(63)}.localhost`, { allowSubdomain: true }), true)
  // Exact RFC 1035 253-character hostname boundary: 253 valid, 254 rejected
  assert.equal(
    isLoopbackHost(
      `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.localhost`,
      { allowSubdomain: true },
    ),
    true,
  )
  // N2: malformed *.localhost subdomains must be rejected
  for (const invalidSubdomain of [
    '.localhost',
    '..localhost',
    'a..localhost',
    '-sub.localhost',
    'sub-.localhost',
    'evil.com/.localhost',
    'evil.com?.localhost',
    'evil.com#.localhost',
    'evil.com@.localhost',
    'sub.localhost:3000',
    'sub.localhost.',
    'sub_name.localhost',
    `${'a'.repeat(64)}.localhost`,
    `${'a'.repeat(61)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.localhost`,
  ]) {
    assert.equal(
      isLoopbackHost(invalidSubdomain, { allowSubdomain: true }),
      false,
      `expected false for ${invalidSubdomain}`,
    )
  }
  assert.equal(isLoopbackHost('example.com'), false)

  assert.equal(isLoopbackHttpOrigin('http://127.0.0.1:3000'), true)
  assert.equal(isLoopbackHttpOrigin('http://localhost:3000'), true)
  assert.equal(isLoopbackHttpOrigin('https://127.0.0.1:3000'), false)
  assert.equal(isLoopbackHttpOrigin('http://example.com:3000'), false)

  assert.equal(resolveLocalAppOrigin({}), DEFAULT_LOCAL_APP_ORIGIN)
  assert.equal(resolveLocalAppOrigin({ MIKKA_APP_ORIGIN: 'https://mikka.example.com/path' }), 'https://mikka.example.com')
  assert.equal(resolveLocalDevOrigin({}), DEFAULT_LOCAL_DEV_ORIGIN)
  assert.equal(resolveInternalProductOrigin(true, {}), INTERNAL_PRODUCT_ORIGIN)
  assert.equal(resolveInternalProductOrigin(false, {}), DEFAULT_LOCAL_APP_ORIGIN)
  assert.equal(resolveEveProxyOrigin({}), DEFAULT_LOCAL_EVE_ORIGIN)
  assert.equal(resolveEveProxyOrigin({ MIKKA_EVE_ORIGIN: 'https://eve.example.com' }), 'https://eve.example.com')
  assert.equal(resolveEveServerEndpoint({}), `${DEFAULT_LOCAL_APP_ORIGIN}/mikka/api/agents`)
  assert.equal(loopbackUrl(4123, '/return'), 'http://127.0.0.1:4123/return')
  assert.equal(new URL(syntheticLocalRequest('/api/mcp').url).pathname, '/api/mcp')
})
