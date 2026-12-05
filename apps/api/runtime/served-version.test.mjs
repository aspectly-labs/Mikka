import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { compiledNightlyWeb } from '../build-contract.mjs'
import { servedVersion } from './served-version.mjs'

test('binds the isolated Web pair to the verified current-source receipt and staged document', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mikka-nightly-compiled-web-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, '.cache/nightly'), { recursive: true })
  const source = 'a'.repeat(40), webSource = 'b'.repeat(40), overlay = 'c'.repeat(40)
  const html = '<html><script src="/mikka/assets/current.js"></script></html>'
  const indexDigest = 'sha256:' + createHash('sha256').update(html).digest('hex')
  const receipt = { source, webSource, overlay, indexDigest, reused: true }
  const save = value => writeFile(join(root, '.cache/nightly/ui-origin.json'), JSON.stringify(value))
  const database = 'postgresql://fixture:fake@localhost:5432/mikka_e2e'
  const env = { CI: 'true', GITHUB_ACTIONS: 'true', MIKKA_MVP_E2E: '1', MIKKA_TEST_MODE: '1',
    E2E_DATABASE_URL: database, MIKKA_DATABASE_URL: database, DATABASE_URL: database,
    MIKKA_TEST_DEPLOYMENT_SHA: source, MIKKA_NIGHTLY_WEB_BUILD: webSource, MIKKA_UI_OVERLAY_SHA: overlay }
  assert.equal(await compiledNightlyWeb(root, source, html, {}), undefined)
  await save(receipt)
  assert.deepEqual(await compiledNightlyWeb(root, source, html, env), { build: webSource, overlaySha: overlay })
  await assert.rejects(compiledNightlyWeb(root, source, '<html>stale</html>', env), /API_NIGHTLY_WEB_RECEIPT_MISMATCH/)
  await assert.rejects(compiledNightlyWeb(root, source, html, { ...env, VERCEL: '1' }), /cannot run on a deployment/)
  for (const key of ['source', 'webSource', 'overlay', 'indexDigest']) {
    await save({ ...receipt, [key]: 'd'.repeat(40) })
    await assert.rejects(compiledNightlyWeb(root, source, html, env), /API_NIGHTLY_WEB_RECEIPT_MISMATCH/)
  }
  await save({ ...receipt, webSource: source, reused: false })
  assert.deepEqual(await compiledNightlyWeb(root, source, html, { ...env, MIKKA_NIGHTLY_WEB_BUILD: source }), { build: source, overlaySha: overlay })
})

test('isolated Node version keeps legacy fields and projects both actual pins for compatible clients', async () => {
  const build = 'a'.repeat(40), overlaySha = 'b'.repeat(40)
  const raw = { build, overlaySha, minMobileBuild: 1, mobileUpdateUrl: '', minDesktopVersion: null }
  const web = { build: 'c'.repeat(40), overlaySha: 'd'.repeat(40) }
  const compatibility = { apiVersion: 2, minApiVersion: 1 }
  const request = new Request('http://localhost/mikka/api/version')
  const response = body => Response.json(body, { headers: { 'cache-control': 'no-store, max-age=0' } })
  const ordinary = response(raw)
  assert.equal(await servedVersion(request, Promise.resolve(ordinary)), ordinary)
  const legacy = await servedVersion(request, response(raw), web)
  assert.deepEqual(await legacy.json(), { ...raw, ...web })
  assert.equal(legacy.headers.get('cache-control'), 'no-store, max-age=0')
  for (const identity of [web, { build, overlaySha }]) {
    const negotiated = await servedVersion(request, response({ ...raw, ...compatibility }), identity)
    assert.deepEqual(await negotiated.json(), { ...raw, ...compatibility, ...identity, apiBuild: build, apiOverlaySha: overlaySha })
  }
  const rejected = new Response(null, { status: 503 })
  assert.equal(await servedVersion(request, rejected, web), rejected)
  for (const other of [new Request(request, { method: 'HEAD' }), new Request('http://localhost/mikka/api/test-environment')]) {
    const unchanged = response(raw)
    assert.equal(await servedVersion(other, unchanged, web), unchanged)
  }
})
