// Zero-install distribution closure for pure protocol modules. Release and
// operational validation jobs can run before workspace dependencies exist, so
// they consume only the checked-in artifacts listed here. The protocol package
// remains the canonical owner; this closure is valid only when each artifact is
// byte-identical to its recorded protocol source and digest.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const ZERO_INSTALL_PROTOCOL_MANIFEST = 'scripts/release/zero-install-protocol-manifest.json'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const relative = value => typeof value === 'string' && value !== '' && !value.startsWith('/') && !value.split('/').includes('..')

export function validateZeroInstallProtocol(root, manifestPath = ZERO_INSTALL_PROTOCOL_MANIFEST) {
  const manifest = JSON.parse(readFileSync(join(root, manifestPath), 'utf8'))
  assert.equal(manifest.schema, 'mikka.zero-install-protocol.v1')
  assert.ok(Array.isArray(manifest.entries) && manifest.entries.length > 0, 'zero-install protocol entries required')
  const seen = new Set()
  return manifest.entries.map(entry => {
    assert.equal(typeof entry.export, 'string')
    assert.ok(entry.export.startsWith('./'), 'protocol export must be a package subpath')
    assert.ok(relative(entry.source), 'source must be repository-relative')
    assert.ok(relative(entry.artifact), 'artifact must be repository-relative')
    assert.match(entry.sha256 ?? '', /^[a-f0-9]{64}$/)
    const key = `${entry.export}\0${entry.artifact}`
    assert.ok(!seen.has(key), 'duplicate zero-install protocol entry')
    seen.add(key)
    const source = readFileSync(join(root, entry.source))
    const artifact = readFileSync(join(root, entry.artifact))
    assert.equal(digest(source), entry.sha256, `${entry.export} source digest differs from the manifest`)
    assert.deepEqual(artifact, source, `${entry.artifact} is not byte-identical to ${entry.source}`)
    return { export: entry.export, source: entry.source, artifact: entry.artifact, sha256: entry.sha256 }
  })
}
