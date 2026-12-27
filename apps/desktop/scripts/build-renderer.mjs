import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** The installed renderer and browser use the same Vite module graph. */
export async function buildRenderer(options = {}) {
  const { buildFrontend } = await import('@mikka/frontend/scripts/build')
  return buildFrontend({ ...options, target: 'desktop', outdir: options.outdir ?? fileURLToPath(new URL('../dist/renderer', import.meta.url)) })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 2) throw new Error('DESKTOP_RENDERER_ARGUMENTS_INVALID')
  const { target, rendererBuild, usedActions } = await buildRenderer()
  process.stdout.write(JSON.stringify({ target, rendererBuild, actions: usedActions.length }) + '\n')
}
