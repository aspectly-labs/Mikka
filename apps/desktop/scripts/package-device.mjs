import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { access } from 'node:fs/promises'
import { join } from 'node:path'

// Both release and development packages include the compiled device harness.
// Never ship an installer which promises local execution without the runtime.
export default async function prepareDevice() {
  const daemon = fileURLToPath(new URL('../../../packages/daemon/', import.meta.url))
  execFileSync(process.execPath, ['scripts/build.mjs', '--local'], { cwd: daemon, stdio: 'inherit' })
  const root = join(daemon, 'dist/mikka-local/eve')
  for (const entry of ['server/index.mjs', '.eve/compile/compiled-agent-manifest.json', 'mikka-eve-build.json'])
    await access(join(root, entry))
}
