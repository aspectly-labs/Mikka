import assert from 'node:assert/strict'
import { test } from 'vitest'
import { LEGACY_PUBLIC_ENV, legacyPublicName, publicEnvValue, withLegacyPublicDefines, withLegacyPublicNames } from './public-env-names.mjs'

const NEW = 'MIKKA_PUBLIC_POSTHOG_KEY'
const OLD = LEGACY_PUBLIC_ENV[NEW]

test('the legacy table maps each new name to one NEXT_PUBLIC_* name', () => {
  const legacy = Object.values(LEGACY_PUBLIC_ENV)
  assert.equal(new Set(legacy).size, legacy.length)
  for (const [name, previous] of Object.entries(LEGACY_PUBLIC_ENV)) {
    assert.match(previous, /^NEXT_PUBLIC_[A-Z0-9_]+$/)
    assert.doesNotMatch(name, /^NEXT_/)
    assert.equal(legacyPublicName(name), previous)
  }
  assert.ok(Object.isFrozen(LEGACY_PUBLIC_ENV))
  assert.equal(legacyPublicName('MIKKA_BUILD_REVISION'), undefined)
  assert.equal(legacyPublicName('toString'), undefined)
})

test('the pure lookup follows the empty-string compatibility policy', () => {
  assert.equal(publicEnvValue(NEW, { [NEW]: 'new', [OLD]: 'old' }), 'new')
  assert.equal(publicEnvValue(NEW, { [NEW]: '', [OLD]: 'old' }), 'old')
  assert.equal(publicEnvValue(NEW, { [NEW]: '', [OLD]: '' }, 'fallback'), 'fallback')
  assert.equal(publicEnvValue(NEW, {}, 'fallback'), 'fallback')
  assert.equal(publicEnvValue('MIKKA_BUILD_REVISION', { MIKKA_BUILD_REVISION: 'raw' }, 'fallback'), 'raw')
})

test('allowlists and bundler replacements carry each legacy name beside its new one', () => {
  assert.deepEqual(withLegacyPublicNames(['PATH', NEW]), ['PATH', NEW, OLD])
  assert.deepEqual(withLegacyPublicDefines({ 'process.env.NODE_ENV': '"production"', [`process.env.${NEW}`]: '"key"' }),
    { 'process.env.NODE_ENV': '"production"', [`process.env.${NEW}`]: '"key"', [`process.env.${OLD}`]: '"key"' })
})
