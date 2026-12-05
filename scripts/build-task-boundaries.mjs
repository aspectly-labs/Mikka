import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const PURE_BUILD_SCRIPTS = ['build:app', 'build:server', 'build:installation']
export const SIDE_EFFECT_TOKENS = ['scripts/migrate.mjs', 'db:migrate', 'drizzle-kit migrate']
export const SOURCE_SIDE_EFFECT_TOKENS = [...SIDE_EFFECT_TOKENS, 'migrate.mjs']
export const BUILD_ENTRYPOINTS = [
  'scripts/build-application.mjs',
  'scripts/build-installation.mjs',
  'scripts/build-eve.mjs',
  'apps/frontend/scripts/build.mjs',
  'apps/api/scripts/build.mjs',
  'scripts/package-eve.mjs',
]

export function buildBoundaryViolations(packageJson, buildSources) {
  const scripts = packageJson.scripts ?? {}
  const violations = []
  if (!scripts.build?.includes('scripts/migrate.mjs')) violations.push('build must explicitly compose the migration side effect')
  for (const key of PURE_BUILD_SCRIPTS) {
    const command = scripts[key] ?? ''
    if (!command) violations.push(`${key} is missing`)
    for (const token of SIDE_EFFECT_TOKENS) if (command.includes(token)) violations.push(`${key} must not invoke ${token}`)
  }
  if ((scripts['build:app'] ?? '') !== 'node scripts/build-application.mjs') violations.push('build:app must be the direct pure application build entrypoint')
  if ((scripts['build:server'] ?? '') !== 'node scripts/build-application.mjs') violations.push('build:server must share the pure application build entrypoint')
  for (const [path, source] of Object.entries(buildSources)) {
    for (const token of SOURCE_SIDE_EFFECT_TOKENS) if (source.includes(token)) violations.push(`${path} must not invoke ${token}`)
    if (/process\.env\.[A-Z0-9_]*DATABASE_URL|DATABASE_URL\s*=\s*process\.env/.test(source)) violations.push(`${path} must not require a database connection`)
  }
  return violations
}

export function readBuildSources(root = process.cwd()) {
  return Object.fromEntries(BUILD_ENTRYPOINTS.map(path => [path, readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')]))
}

export function checkBuildBoundaries(root = process.cwd()) {
  const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  return buildBoundaryViolations(packageJson, readBuildSources(root))
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const violations = checkBuildBoundaries()
  if (violations.length) {
    console.error(violations.map(v => `- ${v}`).join('\n'))
    process.exit(1)
  }
  console.log('build task boundaries OK')
}
