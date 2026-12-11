import assert from 'node:assert/strict'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { validateZeroInstallProtocol, ZERO_INSTALL_PROTOCOL_MANIFEST } from './zero-install-protocol.mjs'

const root = fileURLToPath(new URL('../..', import.meta.url))

function fixture(mutate) {
  const directory = join(tmpdir(), `mikka-zero-install-${process.pid}-${Math.random().toString(16).slice(2)}`)
  for (const file of [ZERO_INSTALL_PROTOCOL_MANIFEST, 'packages/protocol/src/public-env-names.mjs', 'scripts/release/zero-install-protocol/public-env-names.mjs']) {
    mkdirSync(dirname(join(directory, file)), { recursive: true })
    cpSync(join(root, file), join(directory, file))
  }
  mutate?.(directory)
  return directory
}

test('the checked-in zero-install protocol closure is byte-identical to the canonical protocol source', () => {
  const entries = validateZeroInstallProtocol(root)
  assert.deepEqual(entries.map(entry => entry.export), ['./public-env-names'])
})

test('zero-install protocol validation fails closed on artifact or digest drift', () => {
  for (const mutate of [
    directory => writeFileSync(join(directory, 'scripts/release/zero-install-protocol/public-env-names.mjs'), readFileSync(join(directory, 'scripts/release/zero-install-protocol/public-env-names.mjs'), 'utf8') + '\n// drift\n'),
    directory => writeFileSync(join(directory, ZERO_INSTALL_PROTOCOL_MANIFEST), readFileSync(join(directory, ZERO_INSTALL_PROTOCOL_MANIFEST), 'utf8').replace('55d36bfa', '00000000')),
    directory => rmSync(join(directory, 'packages/protocol/src/public-env-names.mjs')),
  ]) {
    const directory = fixture(mutate)
    assert.throws(() => validateZeroInstallProtocol(directory))
    rmSync(directory, { recursive: true, force: true })
  }
})
