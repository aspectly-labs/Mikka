import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { ensureZeroInstallProtocol, validateZeroInstallProtocol, ZERO_INSTALL_PROTOCOL_MANIFEST } from './zero-install-protocol.mjs'

const root = fileURLToPath(new URL('../..', import.meta.url))

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'mikka-zero-install-'))
  for (const file of [ZERO_INSTALL_PROTOCOL_MANIFEST, 'packages/protocol/package.json', 'packages/protocol/src/public-env-names.mjs', 'packages/protocol/src/deployment-id.mjs']) {
    mkdirSync(dirname(join(directory, file)), { recursive: true })
    cpSync(join(root, file), join(directory, file))
  }
  return directory
}

test('the zero-install protocol runfiles closure links the owning package without copying source', async () => {
  const entries = await validateZeroInstallProtocol(root)
  assert.deepEqual(entries.map(entry => `${entry.package}/${entry.export.slice(2)}`), ['@mikka/protocol/public-env-names', '@mikka/protocol/deployment-id'])
  assert.ok(entries[0].link.endsWith('node_modules/@mikka/protocol'))
})

test('zero-install protocol validation fails closed on foreign or incomplete runfiles', () => {
  const missingExport = fixture()
  const manifest = JSON.parse(readFileSync(join(missingExport, 'packages/protocol/package.json'), 'utf8'))
  delete manifest.exports['./public-env-names']
  writeFileSync(join(missingExport, 'packages/protocol/package.json'), JSON.stringify(manifest))
  assert.throws(() => ensureZeroInstallProtocol(missingExport), /does not export/)
  rmSync(missingExport, { recursive: true, force: true })

  const foreign = fixture()
  mkdirSync(dirname(join(foreign, 'node_modules/@mikka/protocol')), { recursive: true })
  symlinkSync(join(foreign, 'packages'), join(foreign, 'node_modules/@mikka/protocol'), 'junction')
  assert.throws(() => ensureZeroInstallProtocol(foreign), /already exists/)
  rmSync(foreign, { recursive: true, force: true })
})


test('zero-install protocol validation follows an existing node_modules symlink used by narrow CI dependency closures', () => {
  const linked = fixture()
  const external = mkdtempSync(join(tmpdir(), 'mikka-zero-install-node-modules-'))
  symlinkSync(external, join(linked, 'node_modules'), 'junction')
  const entries = ensureZeroInstallProtocol(linked)
  assert.equal(entries.length, 2)
  assert.ok(readFileSync(join(external, '@mikka/protocol/package.json'), 'utf8').includes('@mikka/protocol'))
  rmSync(linked, { recursive: true, force: true })
  rmSync(external, { recursive: true, force: true })
})

test('zero-install workflows link runfiles before importing protocol-dependent release modules', () => {
  for (const [workflow, consumer] of [
    ['cloudflare-api-image.yml', 'scripts/cloudflare-native-oci'],
    ['marketing-build.yml', 'scripts/cloudflare-marketing-ci.mjs'],
    ['production-smoke.yml', 'scripts/ops/egress-monitor'],
    ['mobile-next-ios.yml', 'scripts/cloudflare-native-oci'],
    ['mobile-next-update.yml', 'scripts/cloudflare-native-oci'],
    ['desktop-release.yml', 'scripts/release/cloudflare-promoted-web.mjs'],
    ['e2b-official-runtime.yml', 'scripts/release/cloudflare-promoted-web.mjs'],
    ['e2b-runtime-release.yml', 'scripts/release/cloudflare-promoted-web.mjs'],
    ['production-readiness.yml', 'scripts/acceptance/production-readiness.mjs'],
    ['project-decisions-acceptance.yml', 'scripts/acceptance/project-decisions.mjs'],
    ['task-attachment-production.yml', 'scripts/acceptance/task-attachment-release.mjs'],
  ]) {
    const text = readFileSync(join(root, '.github/workflows', workflow), 'utf8')
    const link = text.indexOf('uses: ./.github/actions/zero-install-protocol')
    const use = text.indexOf(consumer)
    assert.notEqual(use, -1, `${workflow} must still consume ${consumer}`)
    assert.ok(link !== -1 && link < use, `${workflow} must link protocol runfiles before ${consumer}`)
  }
})

test('the zero-install protocol action owns the single linker invocation', () => {
  const action = readFileSync(join(root, '.github/actions/zero-install-protocol/action.yml'), 'utf8')
  assert.ok(action.includes('using: composite'))
  assert.ok(action.includes('run: node scripts/release/zero-install-protocol.mjs'))
})

