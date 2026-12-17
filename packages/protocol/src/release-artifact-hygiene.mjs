import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import { join, sep } from 'node:path'

/** Inspect only distributable app-owned output, never a dependency cache. Fail
 * closed rather than printing a failing filename or source excerpt publicly. */
export async function assertNoSourceMaps(directory) {
  const root = await realpath(directory)
  let files = 0
  const visited = new Set()
  async function visit(path) {
    const canonical = await realpath(path)
    if (canonical !== root && !canonical.startsWith(root + sep)) throw new Error('hostedUi:outputOutsideRoot')
    if (visited.has(canonical)) return
    visited.add(canonical)
    const stat = await lstat(canonical)
    if (stat.isDirectory()) {
      for (const name of await readdir(canonical)) await visit(join(canonical, name))
    } else if (stat.isFile()) {
      files++
      if (/\.map$/i.test(canonical) || /\.(?:tsx?|jsx)$/.test(canonical) && !canonical.endsWith('.d.ts')) throw new Error('hostedUi:sourceInOutput')
      if (/\.(?:js|mjs|cjs|css|html|json)$/.test(canonical)) {
        const source = await readFile(canonical, 'utf8')
        if (/\/[/*][#@]\s*sourceMappingURL\s*=/.test(source) || /"sourcesContent"\s*:/.test(source)) throw new Error('hostedUi:sourceMapInOutput')
      }
    } else throw new Error('hostedUi:outputTypeInvalid')
  }
  await visit(root)
  if (!files) throw new Error('hostedUi:emptyOutput')
  return { sourceMaps: 0, files }
}
