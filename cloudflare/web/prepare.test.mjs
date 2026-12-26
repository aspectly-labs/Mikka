import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gatewayConfig, prepareRelease } from './prepare.mjs'

test('gateway config can bind a discrete webhook service for both current and rollback gateways', () => {
  const retained = ['abcdef0-1-1', 'abcdef0-2-1']
  for (const current of retained) {
    const input = { current, retained }
    assert.ok(gatewayConfig(input).services.every(s => s.binding !== 'GITHUB_WEBHOOK'))
    assert.deepEqual(gatewayConfig({ ...input, githubWebhook: 'github-events' }).services.at(-1),
      { binding: 'GITHUB_WEBHOOK', service: 'github-events' })
    for (const githubWebhook of [null, '', 'https://example.test', 'mikka-app-gateway', 'mikka-app-release-' + current]) {
      assert.throws(() => gatewayConfig({ ...input, githubWebhook }), /WEB_GITHUB_WEBHOOK_SERVICE_INVALID/)
    }
  }
})

test('release config requires the official compiled shell, matching pins and private service bindings', async t => {
  const assets = await mkdtemp(join(tmpdir(), 'cf-web-'))
  t.after(() => rm(assets, { recursive: true, force: true }))
  const input = { sourceSha: 'abcdef0' + '0'.repeat(33), overlaySha: 'b'.repeat(40), id: 'abcdef0-1-1', assets, api: 'mikka-api-fixture', cloud: 'mikka-cloud-fixture' }
  const inventory = { version: 1, rendererBuild: 'a'.repeat(64), usedActions: ['issues.pollIssue'],
    modules: { issues: ['pollIssue', 'unusedAction'], internal: ['privateExport'] }, target: 'web', serverModules: [], inputs: ['components/slots/workspace-entry.tsx'] }
  const put = data => writeFile(join(assets, 'renderer-manifest.json'), JSON.stringify(data))
  const parent = await mkdtemp(join(tmpdir(), 'cf-web-publish-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  await put(inventory)
  await writeFile(join(assets, 'index.html'), '<script src="/mikka/assets/main.js?dpl=abcdef0-1-1"></script>')
  await assert.rejects(prepareRelease(input, parent), /OFFICIAL_UI_REQUIRED/)
  const entry = '.hosted-ui/apps/web/src/main.tsx'
  const transport = '.hosted-ui/packages/client/src/transport.ts'
  for (const inputs of [[entry], [transport], ['.hosted-ui/routes/workspace-entry.tsx']]) {
    await put({ ...inventory, inputs })
    await assert.rejects(prepareRelease(input, parent), /OFFICIAL_UI_REQUIRED/)
  }
  await put({ ...inventory, inputs: [entry, transport], headless: true })
  await assert.rejects(prepareRelease(input, parent), /OFFICIAL_UI_REQUIRED/)
  await put({ ...inventory, inputs: [entry, transport] })
  await assert.rejects(prepareRelease({ ...input, id: 'abcdef0-2-1' }, parent), /PIN_MISMATCH/)
  await mkdir(join(assets, '.vite'))
  await writeFile(join(assets, '.vite', 'manifest.json'), '{}')
  await writeFile(join(assets, '_redirects'), '/old /new')
  const ready = await prepareRelease(input, parent)
  assert.deepEqual(ready.vars, { RELEASE_SHA: input.sourceSha, OVERLAY_SHA: input.overlaySha }, 'the Web release never freezes the mutable API source in its environment')
  assert.equal(ready.workers_dev, false)
  assert.equal(ready.preview_urls, false)
  assert.equal(ready.assets.run_worker_first, true)
  assert.equal(ready.assets.html_handling, 'none')
  assert.deepEqual((await readdir(ready.assets.directory)).sort(), ['index.html', 'renderer-actions.json'])
  const actions = JSON.parse(await readFile(join(ready.assets.directory, 'renderer-actions.json'), 'utf8'))
  assert.deepEqual(actions, { version: 1, target: 'web', rendererBuild: 'a'.repeat(64),
    usedActions: ['issues.pollIssue'], modules: { issues: ['pollIssue'] } })
  assert.equal(await readFile(join(ready.assets.directory, 'index.html'), 'utf8'), await readFile(join(assets, 'index.html'), 'utf8'))
  assert.ok((await readFile(join(assets, 'renderer-manifest.json'), 'utf8')).includes('.hosted-ui'))
  await assert.rejects(prepareRelease(input, assets), /OUTPUT_INSIDE_BUILD/)
  await writeFile(join(assets, 'chunk.js.map'), '{}')
  await assert.rejects(prepareRelease(input, parent), /sourceInOutput/)
  assert.throws(() => gatewayConfig({ current: 'new', retained: ['old'] }), /RETENTION_INVALID/)
  const routes = gatewayConfig({ current: input.id, retained: ['abcdef0-0-1', input.id] })
  assert.deepEqual(routes.version_metadata, { binding: 'CF_VERSION_METADATA' })
  assert.equal(routes.services[1].service, ready.name)
})

