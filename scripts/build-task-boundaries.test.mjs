import assert from 'node:assert/strict'
import test from 'node:test'
import { BUILD_ENTRYPOINTS, buildBoundaryViolations, checkBuildBoundaries } from './build-task-boundaries.mjs'

const cleanSources = Object.fromEntries(BUILD_ENTRYPOINTS.map(path => [path, 'console.log("compile only")']))
const cleanPackage = {
  scripts: {
    build: 'node scripts/build-subscription-worker.mjs && pnpm build:installation && pnpm typecheck && node scripts/migrate.mjs',
    'build:app': 'node scripts/build-application.mjs',
    'build:server': 'node scripts/build-application.mjs',
    'build:installation': 'node scripts/build-installation.mjs',
  },
}

test('the checked-in task graph separates pure build from migration side effects', () => {
  assert.deepEqual(checkBuildBoundaries(), [])
})

test('a legal package contract has no violations', () => {
  assert.deepEqual(buildBoundaryViolations(cleanPackage, cleanSources), [])
})

test('an intentionally hidden migration in a pure build is rejected', () => {
  const violations = buildBoundaryViolations(cleanPackage, { ...cleanSources, 'scripts/build-application.mjs': 'await import("./migrate.mjs")' })
  assert.ok(violations.some(v => v.includes('scripts/build-application.mjs')))
})

test('an intentionally database-dependent build script is rejected', () => {
  const violations = buildBoundaryViolations(cleanPackage, { ...cleanSources, 'apps/api/scripts/build.mjs': 'const url = process.env.MIKKA_DATABASE_URL' })
  assert.ok(violations.some(v => v.includes('apps/api/scripts/build.mjs')))
})

test('static, re-exported, dynamic and required build closure imports are scanned', () => {
  const cases = [
    ['static', 'import "./database-side-effect.mjs"'],
    ['re-export', 'export { x } from "./database-side-effect.mjs"'],
    ['dynamic', 'await import("./database-side-effect.mjs")'],
    ['require', 'require("./database-side-effect.mjs")'],
  ]
  for (const [kind, statement] of cases) {
    const violations = buildBoundaryViolations(cleanPackage, {
      ...cleanSources,
      'scripts/build-application.mjs': statement,
      'scripts/database-side-effect.mjs': 'const url = process.env.MIKKA_DATABASE_URL',
    })
    assert.ok(violations.some(v => v.includes('scripts/database-side-effect.mjs')), kind)
  }
})

test('migration package aliases cannot be hidden in pure build commands', () => {
  const pkg = structuredClone(cleanPackage)
  pkg.scripts.migrate = 'node scripts/migrate.mjs'
  pkg.scripts['build:app'] = 'node scripts/build-application.mjs && pnpm migrate'
  assert.ok(buildBoundaryViolations(pkg, cleanSources).some(v => v.includes('build:app') && v.includes('pnpm migrate')))
})

test('database access through the shared environment reader is rejected', () => {
  const violations = buildBoundaryViolations(cleanPackage, { ...cleanSources, 'apps/api/nitro.config.ts': 'const url = envValue(\'MIKKA_DATABASE_URL\')' })
  assert.ok(violations.some(v => v.includes('apps/api/nitro.config.ts')))
})

test('a build command that loses its explicit migration composition is rejected', () => {
  const pkg = structuredClone(cleanPackage)
  pkg.scripts.build = 'pnpm build:installation && pnpm typecheck'
  assert.ok(buildBoundaryViolations(pkg, cleanSources).some(v => v.includes('migration side effect')))
})

test('a package-level migration hidden inside build:app is rejected', () => {
  const pkg = structuredClone(cleanPackage)
  pkg.scripts['build:app'] = 'node scripts/build-application.mjs && node scripts/migrate.mjs'
  assert.ok(buildBoundaryViolations(pkg, cleanSources).some(v => v.includes('build:app')))
})
