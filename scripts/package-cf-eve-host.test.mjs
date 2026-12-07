import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import test from 'node:test'
import { packageCloudflareEveHost } from './package-cf-eve-host.mjs'

const sourceSha = 'a'.repeat(40), uiSha = 'b'.repeat(40)
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'mikka-cf-eve-package-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, '.output/eve/server'), { recursive: true })
  await writeFile(join(root, '.output/eve/server/index.mjs'), 'export default {}')
  await mkdir(join(root, '.output/eve/packages/subscription-worker/bin'), { recursive: true })
  await writeFile(join(root, '.output/eve/packages/subscription-worker/bin/mikka-subscription-worker'), 'subscription-worker-fixture')
  await writeFile(join(root, '.output/eve/mikka-eve-build.json'), JSON.stringify({
    version: 1, eve: '1.9.0', revision: sourceSha, preset: 'node-server',
    world: '@workflow/world-postgres', worldVersion: '5.2.0',
  }))
  await mkdir(join(root, 'cloudflare/eve-runtime'), { recursive: true })
  await cp(new URL('../cloudflare/eve-runtime/runtime', import.meta.url), join(root, 'cloudflare/eve-runtime/runtime'), { recursive: true })
  await mkdir(join(root, 'scripts'))
  await writeFile(join(root, 'scripts/eve-service.mjs'), 'export const startEveService = () => {}')
  return { root, sourceSha, uiSha, releaseId: 'fixture-1' }
}

test('a private runtime image contains the Eve artifact and public release metadata', async t => {
  const options = await fixture(t)
  const result = await packageCloudflareEveHost(options)
  assert.deepEqual(JSON.parse(await readFile(join(result.output, 'eve-host.json'), 'utf8')), {
    version: 1, sourceSha, uiSha, releaseId: 'fixture-1', uiSource: 'official',
  })
  assert.equal(await readFile(join(result.output, 'eve/server/index.mjs'), 'utf8'), 'export default {}')
  const dockerfile = await readFile(new URL('../cloudflare/eve-runtime/Dockerfile', import.meta.url), 'utf8')
  const copyDirectory = [...dockerfile.slice(0, dockerfile.indexOf('COPY ')).matchAll(/^WORKDIR (.+)$/gm)].at(-1)[1]
  const workDirectory = [...dockerfile.matchAll(/^WORKDIR (.+)$/gm)].at(-1)[1]
  const command = JSON.parse(dockerfile.match(/^CMD (.+)$/m)[1])
  const runtimeDirectory = join(result.output, relative(copyDirectory, workDirectory))
  assert.equal(await readFile(join(runtimeDirectory, command[1]), 'utf8'), 'export default {}')
  assert.equal(await readFile(join(runtimeDirectory, 'packages/subscription-worker/bin/mikka-subscription-worker'), 'utf8'), 'subscription-worker-fixture')
  await assert.rejects(packageCloudflareEveHost(options), /CF_EVE_IMAGE_OUTPUT_NOT_EMPTY/)
})

test('materialized local Workflow data is never packaged as the PG host', async t => {
  const options = await fixture(t)
  await mkdir(join(options.root, '.output/eve/.eve/.workflow-data'), { recursive: true })
  await assert.rejects(packageCloudflareEveHost(options), /CF_EVE_IMAGE_LOCAL_STATE_REFUSED/)
})

test('runtime credentials in an environment file are not accepted into a reusable image', async t => {
  const options = await fixture(t)
  await writeFile(join(options.root, '.output/eve/server/.env'), 'PRIVATE_FIXTURE=do-not-package')
  await assert.rejects(packageCloudflareEveHost(options), /CF_EVE_IMAGE_ENV_FILE_REFUSED/)
})

test('relative dependency links remain portable after the entire build source is removed', async t => {
  const options = await fixture(t)
  await mkdir(join(options.root, '.output/eve/server/dependency'))
  await writeFile(join(options.root, '.output/eve/server/dependency/package.json'), '{"name":"fixture-dependency"}')
  await symlink('dependency', join(options.root, '.output/eve/server/linked'), 'dir')
  const { output } = await packageCloudflareEveHost(options)
  await rm(join(options.root, '.output/eve'), { recursive: true })
  assert.equal(await readlink(join(output, 'eve/server/linked')), 'dependency')
  assert.equal(JSON.parse(await readFile(join(output, 'eve/server/linked/package.json'), 'utf8')).name, 'fixture-dependency')
})

test('an artifact that still depends on the build checkout is refused before image creation', async t => {
  const options = await fixture(t)
  await symlink(options.root, join(options.root, '.output/eve/build-checkout'), 'dir')
  await assert.rejects(packageCloudflareEveHost(options), /CF_EVE_IMAGE_EXTERNAL_LINK_REFUSED/)
})

test('server-only qualification resources are pinned to the public source', async t => {
  const options = await fixture(t)
  await assert.rejects(packageCloudflareEveHost({ ...options, uiSource: 'public-server' }), /CF_EVE_UI_SOURCE_MISMATCH/)
  const { host } = await packageCloudflareEveHost({ ...options, uiSha: sourceSha, uiSource: 'public-server' })
  assert.equal(host.uiSource, 'public-server')
  assert.equal(host.uiSha, sourceSha)
})
