import assert from 'node:assert/strict'
import { test } from 'node:test'
import { localeHref } from '@/lib/client-runtime/location'

test('localeHref: API paths are never prefixed with a locale', () => {
  for (const locale of ['en', 'zh-CN']) {
    assert.equal(localeHref('/api/integrations/composio/connect?intent=coi_x', locale), '/api/integrations/composio/connect?intent=coi_x', locale)
    assert.equal(localeHref('/api/auth/session', locale), '/api/auth/session', locale)
  }
})

test('localeHref: pages stay unprefixed and legacy locale prefixes are stripped', () => {
  assert.equal(localeHref('/sign-in?next=%2F', 'en'), '/sign-in?next=%2F')
  assert.equal(localeHref('/sign-in?next=%2F', 'zh-CN'), '/sign-in?next=%2F')
  assert.equal(localeHref('/', 'en'), '/')
  assert.equal(localeHref('/en/settings?section=general#top', 'en'), '/settings?section=general#top')
  assert.equal(localeHref('/zh-CN/settings', 'zh-CN'), '/settings')
  assert.equal(localeHref('https://example.test/x', 'en'), 'https://example.test/x')
  assert.equal(localeHref('//evil.test/x', 'en'), '//evil.test/x')
})
