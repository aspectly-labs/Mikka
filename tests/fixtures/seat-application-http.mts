import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { serve } from 'srvx/node'
import { apiAliases } from '../../apps/api/compat-aliases.mjs'

const aliases: Record<string, string> = apiAliases
registerHooks({ resolve(specifier, context, next) {
  const alias = specifier !== '@' && aliases[specifier]
  return next(alias ? pathToFileURL(alias).href : specifier, context)
} })
const [{ createApiHandler }, { routes }] = await Promise.all([import('../../apps/api/src/application'), import('../../apps/api/generated/routes')])
const app = createApiHandler(routes)
const runtime = serve({ hostname: '127.0.0.1', port: Number(process.env.PORT), silent: true, gracefulShutdown: false, fetch: request => app.fetch(request) })
let closing = false
process.on('SIGTERM', () => {
  if (closing) return
  closing = true
  void (async () => {
    await runtime.close()
    const [{ pool }, { workspacePool }] = await Promise.all([import('../../lib/db'), import('../../lib/workspace-db')])
    await Promise.all([pool.end(), workspacePool.end()])
    process.exit(0)
  })()
})
