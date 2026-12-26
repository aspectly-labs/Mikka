// Both application builds use one pinned Mikka-frontend workspace. The server
// build without a checkout keeps the separate headless entry.
import { existsSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { runtimeEnv } from './env/runtime.mjs'

export const OVERLAY_APPLICATION = {
  html: 'apps/web/index.html',
  entry: 'apps/web/src/main.tsx',
  styles: 'packages/ui/src/workspace.css',
  transport: 'packages/client/src/transport.ts',
}

const inside = (root, path) => {
  const rel = relative(root, path)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * The checkout this build compiles, or `null` for a build without one. A pinned
 * release (MIKKA_UI_OVERLAY_SHA) must name a checkout inside this repository:
 * its workspace provides the application dependencies for both targets.
 */
export function uiOverlay(repository, env = runtimeEnv()) {
  const configured = env.MIKKA_UI_OVERLAY_DIR?.trim()
  if (!configured) {
    if (env.MIKKA_UI_OVERLAY_SHA) throw new Error('UI_OVERLAY_DIR_REQUIRED_FOR_RELEASE')
    return { dir: null, application: null }
  }
  const dir = resolve(repository, configured)
  if (!existsSync(dir)) throw new Error(`UI_OVERLAY_DIR_MISSING: ${configured}`)
  if (!inside(realpathSync(repository), realpathSync(dir))) throw new Error(`UI_OVERLAY_DIR_OUTSIDE_REPOSITORY: ${configured}`)
  const application = {}
  for (const [name, path] of Object.entries(OVERLAY_APPLICATION)) {
    const file = resolve(dir, path)
    if (!existsSync(file)) throw new Error(`UI_OVERLAY_APPLICATION_REQUIRED: ${path}`)
    if (!inside(realpathSync(dir), realpathSync(file)) || !statSync(file).isFile()) throw new Error(`UI_OVERLAY_APPLICATION_INVALID: ${path}`)
    application[name] = file
  }
  return { dir, application }
}
