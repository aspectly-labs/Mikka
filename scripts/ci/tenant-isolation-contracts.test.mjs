import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, posix, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const HTTP_METHOD_EXPORT_RE = /export\s+(?:async\s+function|const|let|var)\s+(GET|HEAD|POST|PUT|DELETE|PATCH|OPTIONS)\b/g
const HTTP_REEXPORT_RE = /export\s*\{[^}]*\b(?:GET|HEAD|POST|PUT|DELETE|PATCH|OPTIONS)\b[^}]*\}\s*from\s*['"]([^'"]+)['"]/

function toPosix(filePath) {
  return relative(REPO_ROOT, filePath).split('\\').join('/')
}

function walkRoutes(dir) {
  const fullDir = join(REPO_ROOT, dir)
  if (!existsSync(fullDir)) return []
  const out = []
  const stack = [fullDir]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const next = join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(next)
      } else if (entry.name === 'route.ts' || entry.name === 'route.tsx') {
        out.push(toPosix(next))
      }
    }
  }
  return out.sort()
}

function readRepoFile(relPath) {
  return readFileSync(join(REPO_ROOT, relPath), 'utf8')
}

function exportedHttpMethods(source) {
  return [...source.matchAll(HTTP_METHOD_EXPORT_RE)].map(match => match[1])
}

test('route-guard baseline stays locked at zero unguarded routes', () => {
  const baseline = JSON.parse(readRepoFile('scripts/route-guard-baseline.json'))
  assert.equal(baseline.maxUnguardedRoutes, 0, 'maxUnguardedRoutes must stay 0')
  assert.deepEqual(baseline.legacyRoutes, [], 'legacyRoutes must stay empty')
})

test('every app/api route uses defineRoute or re-exports a defineRoute-guarded sibling route', () => {
  const routes = walkRoutes('app/api')
  assert.ok(routes.length > 0, 'expected app/api routes to exist')

  const violations = []
  for (const route of routes) {
    const src = readRepoFile(route)
    const hasDefineRoute = /from\s+['"]@\/lib\/primitives\/define-route['"]/.test(src) && /\bdefineRoute\b/.test(src)
    if (hasDefineRoute) continue

    const reexport = src.match(HTTP_REEXPORT_RE)
    if (reexport && exportedHttpMethods(src).length === 0) {
      const targetRel = posix.normalize(posix.join(posix.dirname(route), `${reexport[1]}.ts`))
      if (existsSync(join(REPO_ROOT, targetRel)) && /\bdefineRoute\b/.test(readRepoFile(targetRel))) {
        continue
      }
    }
    violations.push(route)
  }

  assert.deepEqual(
    violations,
    [],
    `Found API route(s) not wrapped in defineRoute:\n${violations.join('\n')}`,
  )
})

test('every /api/v1 route authenticates via interopApi/accountApi and grants routes forbid service keys', () => {
  const v1Routes = walkRoutes('app/api/v1')
  assert.ok(v1Routes.length >= 10, `expected at least 10 /api/v1 routes, found ${v1Routes.length}`)

  for (const route of v1Routes) {
    const src = readRepoFile(route)
    const methods = exportedHttpMethods(src)
    assert.ok(methods.length > 0, `${route}: expected exported HTTP handler(s)`)
    assert.match(
      src,
      /from\s+['"]@\/lib\/primitives\/define-route['"]/,
      `${route}: must import defineRoute`,
    )

    if (route.startsWith('app/api/v1/grants/')) {
      assert.match(
        src,
        /\baccountApi\s*\(/,
        `${route}: /api/v1/grants routes must require accountApi (person PAT only, never service key)`,
      )
      assert.doesNotMatch(
        src,
        /\binteropApi\s*\(/,
        `${route}: /api/v1/grants routes must not use interopApi directly`,
      )
    } else {
      assert.match(
        src,
        /\b(?:interopApi|accountApi)\s*\(/,
        `${route}: /api/v1 route must authenticate via interopApi(...) or accountApi(...)`,
      )
    }

    assert.doesNotMatch(
      src,
      /\bauth\.api\.getSession\b/,
      `${route}: /api/v1 route must never authenticate via browser cookie session`,
    )
  }

  const interopHttp = readRepoFile('lib/interop/http.ts')
  assert.match(
    interopHttp,
    /getApiSession\(\{\s*headers:\s*request\.headers,\s*audience:\s*['"]v1['"]\s*\}\)/,
    'lib/interop/http.ts must enforce audience: "v1" on getApiSession',
  )
  assert.match(
    interopHttp,
    /principal\.kind\s*!==\s*['"]account['"]/,
    'lib/interop/http.ts accountApi must reject non-account principals',
  )
  assert.match(
    interopHttp,
    /Cache-Control['"]?\s*:\s*['"]private,\s*no-store['"]/,
    'lib/interop/http.ts must set Cache-Control: private, no-store',
  )
  assert.match(
    interopHttp,
    /X-Content-Type-Options['"]?\s*:\s*['"]nosniff['"]/,
    'lib/interop/http.ts must set X-Content-Type-Options: nosniff',
  )
})

test('lib/interop resource handlers enforce tenant admission, workspace scoping, and ACL checks', () => {
  const resourceModules = [
    { file: 'lib/interop/artifacts.ts', admissionRe: /\badmitPrincipal\s*\(/, aclRe: /\b(?:aclPredicate|requireInterop)\s*\(/ },
    { file: 'lib/interop/bots.ts', admissionRe: /\badmitPrincipal\s*\(/, aclRe: /\b(?:aclPredicate|requireInterop|interopAllowed)\s*\(/ },
    { file: 'lib/interop/threads.ts', admissionRe: /\badmitPrincipal\s*\(/, aclRe: /\b(?:aclPredicate|requireInterop|interopAllowed)\s*\(/ },
    { file: 'lib/interop/drive.ts', admissionRe: /\badmitPrincipal\s*\(/, aclRe: /\b(?:aclPredicate|requireInterop|interopAllowed)\s*\(/ },
    { file: 'lib/interop/grants.ts', admissionRe: /\brequireTaskWorkspace\s*\(/, aclRe: /\bmikka_resource_acl_allowed\s*\(/ },
  ]

  for (const mod of resourceModules) {
    const src = readRepoFile(mod.file)
    assert.match(src, mod.admissionRe, `${mod.file}: must verify active tenant membership on every call`)
    assert.match(src, mod.aclRe, `${mod.file}: must enforce mikka_resource_acl_allowed / interop ACL check`)
    assert.match(src, /\bworkspaceId\b/, `${mod.file}: must bind queries to principal workspaceId`)
    assert.doesNotMatch(src, /SELECT\s+\*/i, `${mod.file}: must not use SELECT *`)
  }

  // Personal MCP servers (ADR 2026-11-27-1700) and model keys (ADR 2026-11-27-1740)
  // are never shareable via /api/v1/grants.
  const grantsSrc = readRepoFile('lib/interop/grants.ts')
  const grantKindsMatch = grantsSrc.match(/GRANT_RESOURCE_KINDS\s*=\s*\[([^\]]+)\]/)
  assert.ok(grantKindsMatch, 'lib/interop/grants.ts must define GRANT_RESOURCE_KINDS')
  assert.doesNotMatch(
    grantKindsMatch[1],
    /\b(?:mcp|mcp_server|model_key|api_key|credential)\b/i,
    'GRANT_RESOURCE_KINDS must never include personal MCP servers, model keys, or credentials',
  )
})

test('every app/api/cron route requires cron-secret auth', () => {
  const cronRoutes = walkRoutes('app/api/cron')
  assert.ok(cronRoutes.length > 0, 'expected app/api/cron routes to exist')

  const violations = []
  for (const route of cronRoutes) {
    const src = readRepoFile(route)
    const authModes = [...src.matchAll(/\bauth\s*:\s*['"]([^'"]+)['"]/g)].map(match => match[1])
    if (authModes.length === 0 || authModes.some(mode => mode !== 'cron-secret')) {
      violations.push(`${route} (auth=${authModes.join(',') || 'missing'})`)
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Cron route(s) must use auth: "cron-secret":\n${violations.join('\n')}`,
  )
})

test('every app/api/workspaces/[workspaceId] route enforces workspace membership via defineRoute or an explicit tenant guard', () => {
  const wsRoutes = walkRoutes('app/api/workspaces/[workspaceId]')
  assert.ok(wsRoutes.length > 0, 'expected workspace-scoped API routes to exist')

  const EXPLICIT_WORKSPACE_GUARD_RE = /\b(?:requireWorkspace|requireTaskWorkspace|withTaskWorkspace|governanceSession|governanceMutationSession|apiWorkspaceAllowed|workspaceMcpServers|personalProjectSelectionFor|requireServiceIdentity|serviceIdentity|requireWorkspaceAccess)\b/
  const violations = []

  for (const route of wsRoutes) {
    const src = readRepoFile(route)
    const wsModes = [...src.matchAll(/\bworkspace\s*:\s*['"]([^'"]+)['"]/g)].map(match => match[1])
    const allDefineRouteGuarded = wsModes.length > 0 && wsModes.every(mode => mode === 'member' || mode === 'admin' || mode === 'pat-scoped')
    if (allDefineRouteGuarded) continue
    if (EXPLICIT_WORKSPACE_GUARD_RE.test(src)) continue
    violations.push(`${route} (workspace=${wsModes.join(',') || 'missing'})`)
  }

  assert.deepEqual(
    violations,
    [],
    `Workspace route(s) lack both defineRoute workspace guard and explicit tenant guard:\n${violations.join('\n')}`,
  )
})

test('API routes never use SELECT * or serialize raw secret/hash columns in JSON responses', () => {
  const routes = walkRoutes('app/api')
  const selectStarViolations = []
  const secretLeakViolations = []

  const RESPONSE_JSON_LINE_RE = /(?:NextResponse|Response)\.json\s*\([^)]*\b(passwordHash|tokenHash|secretHash|encryptedKey|encryptedValue|encryptedToken|encryptedSecret|ciphertext|privateKey|clientSecret|signingSecret)\b/

  for (const route of routes) {
    const src = readRepoFile(route)
    if (/SELECT\s+\*/i.test(src)) {
      selectStarViolations.push(route)
    }
    const leak = src.match(RESPONSE_JSON_LINE_RE)
    if (leak) {
      secretLeakViolations.push(`${route} (${leak[1]})`)
    }
  }

  assert.deepEqual(
    selectStarViolations,
    [],
    `Found SELECT * in API route(s):\n${selectStarViolations.join('\n')}`,
  )
  assert.deepEqual(
    secretLeakViolations,
    [],
    `Found potential sensitive field serialization in API route(s):\n${secretLeakViolations.join('\n')}`,
  )
})
