import { mkdirSync, writeFileSync } from 'node:fs'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

// Emit self-contained Node ESM. Next's TypeScript import resolution stays
// unchanged; the isolated broker never executes extensionless TS imports.
const path = name => fileURLToPath(new URL(name, import.meta.url))
await build({
  entryPoints: [path('src/fill.ts'), path('src/oidc.ts')],
  outdir: path('dist'), bundle: true, platform: 'node', target: 'node22', format: 'esm',
  nodePaths: [path('node_modules')], tsconfig: path('../../tsconfig.json'),
  external: ['pg-native'],
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
})

// Vercel expects the static output directory even for this API-only service.
mkdirSync(path('public'), { recursive: true })
writeFileSync(path('public/health.json'), JSON.stringify({ ok: true }))
