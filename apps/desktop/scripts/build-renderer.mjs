import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export { nativeOfflineView } from '@mikka/renderer-build'

/** The installed renderer and browser use the same Vite module graph. */
export async function buildRenderer(options = {}) {
  const { buildFrontend } = await import('../../frontend/scripts/build.mjs')
  return buildFrontend({ ...options, target: 'desktop', outdir: options.outdir ?? fileURLToPath(new URL('../dist/renderer', import.meta.url)) })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await buildRenderer()
