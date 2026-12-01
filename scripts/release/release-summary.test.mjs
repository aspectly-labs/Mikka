import assert from 'node:assert/strict'
import test from 'node:test'
import { releaseSummary, servedVersion } from './release-summary.mjs'

const source = 'a'.repeat(40), overlay = 'b'.repeat(40)

test('the one-button summary says what each stage did and what production serves', () => {
  const released = releaseSummary({ source, staging: 'success', production: 'success', selected: 'selected', served: { build: source, overlay } })
  assert.match(released, /^## Released: main `aaaaaaaaaaaa`/)
  assert.match(released, /\| Production \| promoted \|/)
  assert.match(released, new RegExp(`\\| Served now \\| \`${source}\` \\(UI \`${overlay}\`\\), this release \\|`))
  assert.match(released, /\| Desktop \| starts next/)
  const held = releaseSummary({ source, staging: 'success', production: 'success', selected: 'not-ready', served: { build: 'c'.repeat(40), overlay: null } })
  assert.match(held, /^## Not released/)
  assert.match(held, /\| Production \| held back: .*pipeline-promote/)
  assert.match(held, /not this release/)
  assert.match(held, /\| Desktop \| not started/)
  const failed = releaseSummary({ source, staging: 'failure', production: 'skipped', selected: '', served: null })
  assert.match(failed, /\| Staging \| failed \|/)
  assert.match(failed, /\| Production \| skipped \|/)
  assert.match(failed, /\| Served now \| unreadable \|/)
  assert.match(releaseSummary({ source, staging: 'success', production: 'success', selected: 'selected', served: { build: 'c'.repeat(40) } }),
    /^## Promoted; the served build differs/)
})

test('only a Cloudflare answer with a commit build counts as what production serves', async () => {
  const answer = (body, headers = { 'cf-ray': 'edge' }, status = 200) => async () => Response.json(body, { status, headers })
  assert.deepEqual(await servedVersion(answer({ build: source, overlaySha: overlay })), { build: source, overlay })
  assert.deepEqual(await servedVersion(answer({ build: source, overlaySha: 'x' })), { build: source, overlay: null })
  for (const fetchImpl of [answer({ build: source }, {}), answer({ build: 'x' }), answer({ build: source }, { 'cf-ray': 'edge' }, 503),
    async () => { throw new Error('offline') }]) assert.equal(await servedVersion(fetchImpl), null)
})
