import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bundledProtocol } from './bundled-protocol'
import { RENDERER_URL } from './bundled-policy'

const owner = '84c182d1-661c-461b-bca2-10410cb646d4'
const observedAt = '2026-11-05T23:45:00.000Z'

test('the native proxy forwards verified approval owner and server clock headers while stripping credentials', async () => {
  const serve = bundledProtocol('/unused', { request: async path => {
    assert.equal(path, '/api/pending-actions')
    return Response.json([], { headers: {
      'x-mikka-viewer': encodeURIComponent(owner), 'x-mikka-observed-at': observedAt,
      'set-cookie': 'session_token=private', authorization: 'private',
      'x-mikka-session-token': 'private', 'x-mikka-session-cache': 'private',
    } })
  } })
  const response = await serve(new Request(`${RENDERER_URL}/api/pending-actions`))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), [])
  assert.equal(response.headers.get('x-mikka-viewer'), encodeURIComponent(owner))
  assert.equal(response.headers.get('x-mikka-observed-at'), observedAt)
  for (const header of ['set-cookie', 'authorization', 'x-mikka-session-token', 'x-mikka-session-cache']) {
    assert.equal(response.headers.get(header), null, header)
  }
})

for (const viewer of [undefined, 'different-owner']) {
  test(`the native proxy does not manufacture approval ownership for ${viewer ?? 'missing'} viewer proof`, async () => {
    const serve = bundledProtocol('/unused', { request: async () => Response.json([], {
      headers: viewer ? { 'x-mikka-viewer': viewer, 'x-mikka-observed-at': observedAt } : {},
    }) })
    const response = await serve(new Request(`${RENDERER_URL}/api/pending-actions`))
    assert.equal(response.headers.get('x-mikka-viewer'), viewer ?? null)
  })
}
