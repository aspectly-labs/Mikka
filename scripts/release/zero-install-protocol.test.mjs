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
  for (const file of [ZERO_INSTALL_PROTOCOL_MANIFEST, 'packages/protocol/package.json', 'packages/protocol/src/public-env-names.mjs']) {
    mkdirSync(dirname(join(directory, file)), { recursive: true })
    cpSync(join(root, file), join(directory, file))
  }
  return directory
}

test('the zero-install protocol runfiles closure links the owning package without copying source', async () => {
  const entries = await validateZeroInstallProtocol(root)
  assert.deepEqual(entries.map(entry => `${entry.package}/${entry.export.slice(2)}`), ['@mikka/protocol/public-env-names'])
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
