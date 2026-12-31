import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { CLIENT_FLAG_KEYS, gatedFeatures, killSwitches, upcomingFeatures } from '@/lib/feature-flags'
import { posthogConfig } from '@/lib/posthog-config'
import { clearFlagCache, FLAG_CACHE_MS, serverFlagEnabled, serverPostHog } from '@/lib/posthog-server'
import { desktopFeatures } from './features'

function remoteFlags(t: TestContext) {
  clearFlagCache()
  t.after(clearFlagCache)
  t.mock.property(process, 'env', { ...process.env, NODE_ENV: 'test', MIKKA_EDITION: 'cloud', MIKKA_FLAG_OVERRIDES: '', POSTHOG_SECRET_KEY: '' })
  t.mock.property(posthogConfig, 'token', 'test-project')
  const requests: { userId: string; keys: string[] }[] = []
  const http = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { distinct_id, flag_keys_to_evaluate } = JSON.parse(String(init.body))
    requests.push({ userId: distinct_id, keys: flag_keys_to_evaluate })
    if (distinct_id === 'stalled') return new Promise<Response>(() => {})
    return Response.json({ featureFlags: distinct_id === 'owner' ? {
      [gatedFeatures.cloudComputer.key]: true,
      [killSwitches.computerTab]: true,
      [upcomingFeatures.product.key]: true,
      [upcomingFeatures.integrations.key]: 'true',
      [gatedFeatures.computerBilling.key]: 'control',
      'mikka-proactive-profile': true,
    } : {} })
  })
  t.after(() => assert.equal(http.mock.callCount(), requests.length))
  return requests
}

test('desktop bootstrap requests the verified person’s client flags once and exposes only strict booleans', async t => {
  const requests = remoteFlags(t)
  const owner = await desktopFeatures('owner', { env: {} })
  assert.equal(owner.cloudComputer, true)
  assert.equal(owner.flags[killSwitches.computerTab], true)
  assert.equal(owner.flags[upcomingFeatures.product.key], true)
  assert.equal(owner.flags[upcomingFeatures.integrations.key], false)
  assert.equal(owner.flags[gatedFeatures.computerBilling.key], false)
  assert.equal(owner.flags[gatedFeatures.memory.key], false)
  assert.deepEqual(Object.keys(owner.flags).sort(), [...CLIENT_FLAG_KEYS].sort())
  assert.deepEqual(await desktopFeatures('owner', { env: {} }), owner)
  assert.equal(await serverFlagEnabled(killSwitches.computerTab, 'owner'), true)
  const peer = await desktopFeatures('peer', { env: {} })
  assert.equal(peer.cloudComputer, false)
  assert.ok(Object.values(peer.flags).every(value => value === false))
  await serverPostHog()?.flush()
  assert.deepEqual(requests, [
    { userId: 'owner', keys: CLIENT_FLAG_KEYS },
    { userId: 'peer', keys: CLIENT_FLAG_KEYS },
  ])
})

test('the snapshot requests only cache misses and never stores local overrides', async t => {
  const requests = remoteFlags(t)
  const cached = killSwitches.computerTab
  const overridden = gatedFeatures.cloudComputer.key
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  assert.equal(await serverFlagEnabled(cached, 'owner'), true)
  now += FLAG_CACHE_MS - 1
  process.env.MIKKA_FLAG_OVERRIDES = JSON.stringify({ [cached]: false, [overridden]: false })
  const snapshot = await desktopFeatures('owner', { env: {} })
  assert.equal(snapshot.flags[cached], false)
  assert.equal(snapshot.cloudComputer, false)
  delete process.env.MIKKA_FLAG_OVERRIDES
  assert.equal((await desktopFeatures('owner', { env: {} })).cloudComputer, true)
  now++
  assert.equal((await desktopFeatures('owner', { env: {} })).flags[cached], true)
  assert.deepEqual(requests.map(request => request.keys), [
    [cached], CLIENT_FLAG_KEYS.filter(key => key !== cached && key !== overridden), [overridden], [cached],
  ])
})

test('a stalled batch fails closed after two seconds without retrying missing keys', async t => {
  const requests = remoteFlags(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = desktopFeatures('stalled', { env: {} })
  t.mock.timers.tick(2_000)
  const snapshot = await pending
  assert.equal(snapshot.cloudComputer, false)
  assert.ok(Object.values(snapshot.flags).every(value => value === false))
  assert.deepEqual(await desktopFeatures('stalled', { env: {} }), snapshot)
  assert.deepEqual(requests, [{ userId: 'stalled', keys: CLIENT_FLAG_KEYS }])
})

test('signed-out config uses public defaults without evaluating an anonymous identity', async t => {
  const requests = remoteFlags(t)
  const features = await desktopFeatures(undefined, { env: {} })
  assert.equal(features.cloudComputer, false)
  assert.deepEqual(features.flags, Object.fromEntries(CLIENT_FLAG_KEYS.map(key => [key, false])))
  assert.deepEqual(requests, [])
})

test('the cloud-computer snapshot keeps the exact existing public environment predicates', async () => {
  for (const [deployment, acceptance, enabled, expected] of [
    ['preview', '1', undefined, true], ['production', undefined, '1', true],
    ['preview', undefined, '1', false], ['production', '1', undefined, false],
    [undefined, '1', '1', false], ['production', undefined, 'true', false],
  ] as const) {
    const features = await desktopFeatures(undefined, { env: { MIKKA_PUBLIC_COMPUTER_DEPLOYMENT: deployment, MIKKA_PUBLIC_COMPUTER_ACCEPTANCE: acceptance, MIKKA_PUBLIC_COMPUTER_ENABLED: enabled, PRIVATE_SECRET: 'never returned' } })
    assert.equal(features.cloudComputer, expected)
    assert.equal(JSON.stringify(features).includes('never returned'), false)
  }
  assert.equal((await desktopFeatures(undefined, { env: { MIKKA_PUBLIC_COMPUTER_MOCK: '1' } })).cloudComputer, true)
})

test('community never activates a configured remote project or reuses its cached flags', async t => {
  const requests = remoteFlags(t)
  await desktopFeatures('owner')
  const count = requests.length
  assert.ok(count > 0)
  process.env.MIKKA_EDITION = 'community'
  assert.equal(serverPostHog(), null)
  await desktopFeatures('owner')
  await desktopFeatures('another-owner')
  assert.equal(requests.length, count)
})
