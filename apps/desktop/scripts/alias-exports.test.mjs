import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { compileApplication, needsOfficialUi, officialUi } from '@mikka/frontend/scripts/application-test-build'

const repository = fileURLToPath(new URL('../../../', import.meta.url))

test('the desktop renderer CLI cannot select a web build or change output paths', () => {
  const script = fileURLToPath(new URL('./build-renderer.mjs', import.meta.url))
  for (const arg of ['web', '--outdir=elsewhere']) {
    const result = spawnSync(process.execPath, [script, arg], { encoding: 'utf8' })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /DESKTOP_RENDERER_ARGUMENTS_INVALID/)
  }
})

test('the desktop graph rejects server modules and Node builtins', async () => {
  for (const name of ['@/app/actions/billing', 'node:fs', 'electron', 'server-only']) {
    await assert.rejects(compileApplication(`import ${JSON.stringify(name)}`, 'desktop'), /FRONTEND_SERVER_IMPORT/)
  }
})

test('desktop bundles the shared application and client without a browser runtime or server code', { skip: needsOfficialUi }, async () => {
  const { inventory } = await compileApplication(`import ${JSON.stringify(officialUi.application.entry)}`, 'desktop', [], officialUi)
  const root = relative(repository, officialUi.dir).split(sep).join('/')
  for (const path of ['apps/web/src/main.tsx', 'apps/web/src/session.ts', 'packages/client/src/desktop.ts', 'packages/client/src/transport.ts']) {
    assert.ok(inventory.inputs.includes(`${root}/${path}`), path)
  }
  assert.deepEqual(inventory.serverModules, [])
  assert.equal(inventory.target, 'desktop')
  assert.ok(!inventory.inputs.some(name => /^apps\/(?:desktop\/src\/(?:main|preload)|frontend\/src\/web)\//.test(name)))
  assert.ok(inventory.usedActions.includes('workspace.switchWorkspace'))
})
