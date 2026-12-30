import { cp, lstat, readFile, realpath, rm } from 'node:fs/promises'
import { basename, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const daemon = fileURLToPath(new URL('../', import.meta.url))
const repo = resolve(daemon, '../..')

/** npm excludes symlinks. Materialize Nitro's traced dependencies while
 * refusing links outside the build and files containing runtime state. */
export async function copyLocalOutput(source, destination) {
  const root = await realpath(source)
  await cp(root, destination, {
    recursive: true, dereference: true,
    async filter(path) {
      const name = basename(path)
      if (name === '.env' || name.startsWith('.env.') || name === '.workflow-data' || name === 'installation-secrets.json')
        throw new Error('LOCAL_RUNTIME_STATE_FORBIDDEN')
      if (!(await lstat(path)).isSymbolicLink()) return true
      const link = await realpath(path)
      if (!link.startsWith(root + sep) || path.startsWith(link + sep)) throw new Error('LOCAL_EXTERNAL_LINK_FORBIDDEN')
      return true
    },
  })
}

// Copy the standalone Eve build. The API's packaged Eve directory includes
// separate hosting resources which are never needed for on-device inference.
export async function packageDeviceEve(source, out) {
  const build = JSON.parse(await readFile(join(source, 'mikka-eve-build.json'), 'utf8'))
  if (build.version !== 1 || build.eve !== '1.9.0' || build.preset !== 'node-server' ||
    !/^[0-9a-f]{40}$/.test(build.revision) || build.world !== undefined)
    throw new Error('LOCAL_EVE_BUILD_REQUIRED')
  for (const file of ['server/index.mjs', '.eve/compile/compiled-agent-manifest.json']) {
    if (!(await lstat(join(source, file))).isFile()) throw new Error('LOCAL_EVE_BUILD_INCOMPLETE')
  }
  await copyLocalOutput(source, join(out, 'mikka-local/eve'))
}

export async function packageLocal(out) {
  const { buildEve } = await import('../../../scripts/build-eve.mjs')
  await buildEve({ root: repo, env: {
    ...process.env, WORKFLOW_TARGET_WORLD: 'local', EVE_TELEMETRY_DISABLED: '1', DO_NOT_TRACK: '1',
  } })
  await packageDeviceEve(join(repo, 'apps/eve/.output'), out)
  // Desktop's extraResources path is stable, outside the Electron archive.
  const desktop = join(daemon, 'dist/mikka-local')
  await rm(desktop, { recursive: true, force: true })
  await cp(join(out, 'mikka-local'), desktop, { recursive: true, verbatimSymlinks: true })
}
