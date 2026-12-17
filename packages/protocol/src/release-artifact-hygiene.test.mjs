import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertNoSourceMaps } from './release-artifact-hygiene.mjs'

test('distribution rejects source maps, inline maps, raw UI source and escaping links without exposing paths or content', async () => {
  const path = await mkdtemp(join(tmpdir(), 'release-artifact-hygiene-'))
  try {
    for (const [name, content] of [ ['avatar.js.map', '{}'], ['avatar.js', '//# sourceMappingURL=data:application/json;base64,e30='], ['avatar.css', '/*# sourceMappingURL=avatar.css.map */'], ['avatar.json', '{"sourcesContent":["private"]}'], ['avatar.tsx', 'private source'] ]) {
      await writeFile(join(path, name), content)
      await assert.rejects(assertNoSourceMaps(path), error => /^hostedUi:(sourceInOutput|sourceMapInOutput)$/.test(error.message))
      await rm(join(path, name))
    }
    await symlink('/etc/hostname', join(path, 'escape'))
    await assert.rejects(assertNoSourceMaps(path), /outputOutsideRoot/)
    await rm(join(path, 'escape'))
    await writeFile(join(path, 'avatar.js'), 'export const avatar="compiled";')
    assert.deepEqual(await assertNoSourceMaps(path), { sourceMaps: 0, files: 1 })
  } finally {
    await rm(path, { force: true, recursive: true })
  }
})
