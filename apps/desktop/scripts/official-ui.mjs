import { join } from 'node:path'
import { compileApplication, needsOfficialUi, officialUi } from '@mikka/frontend/scripts/application-test-build'

export { needsOfficialUi, officialUi }

// Resolve both the session cache and its transport from the installed frontend.
// Bundling once keeps ApiError and the query client on the same module graph.
let client
async function loadClient() {
  const { code } = await compileApplication(`
    export { api, onDesktopSessionChanged, registerFromDesktop, watchWorkspace } from ${JSON.stringify(join(officialUi.dir, 'packages/client/src/index.ts'))}
    export { createSessionClient } from ${JSON.stringify(join(officialUi.dir, 'apps/web/src/session.ts'))}
  `, 'desktop', [], officialUi)
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
}

export async function installedClient(t, bundled, url = 'mikka://app/mikka/') {
  const globals = {
    location: new URL(url),
    window: { mikka: { bundled }, setTimeout, clearTimeout },
    fetch: t.mock.fn(() => { throw new Error('Unexpected renderer network request') }),
  }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous)
      else delete globalThis[key]
    })
  }
  client ??= loadClient()
  return client
}
