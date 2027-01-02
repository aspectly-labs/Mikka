import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  auditApiRoutes,
  inspectApiRouteSource,
  runRouteGuardPolicy,
} from './route-guard-policy.mjs'

const policyScript = fileURLToPath(new URL('./route-guard-policy.mjs', import.meta.url))

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'mikka-route-guard-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q'], { cwd: root })
  const write = (file, source) => {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), source)
  }
  const run = (args = []) => spawnSync(process.execPath, [policyScript, ...args], { cwd: root, encoding: 'utf8' })
  return { root, write, run }
}

const GUARDED_SAMPLE = `
import { defineRoute } from '@/lib/primitives/define-route'
export const GET = defineRoute(
  { auth: 'session', origin: 'native-mobile-allowed', workspace: 'member' },
  async () => Response.json({ ok: true }),
)
`

const UNGUARDED_SAMPLE = `
export async function GET() {
  return Response.json({ ok: true })
}
`

test('the current repository enforces strict zero unguarded routes with no baseline file and includes flagship migrated routes', () => {
  assert.equal(existsSync(new URL('./route-guard-baseline.json', import.meta.url)), false)
  const result = runRouteGuardPolicy()
  assert.deepEqual(result.problems, [])
  assert.equal(result.scan.unguarded.length, 0)
  assert.equal(result.scan.invalid.length, 0)
  assert.equal(result.scan.guarded.length, result.scan.total)
  const guardedFiles = result.scan.guarded.map(entry => entry.file)
  for (const flagship of [
    'app/api/health/route.ts',
    'app/api/artifacts/[artifactId]/route.ts',
    'app/api/mobile/chat/image/route.ts',
    'app/api/mobile/open/route.ts',
  ]) {
    assert.ok(guardedFiles.includes(flagship), `expected ${flagship} to be guarded`)
  }
})

test('inspectApiRouteSource accepts direct, aliased, relative, wrapped, and multi-method defineRoute handlers', () => {
  const direct = inspectApiRouteSource('app/api/a/route.ts', GUARDED_SAMPLE)
  assert.equal(direct.status, 'guarded')
  assert.deepEqual(direct.guardedMethods, ['GET'])

  const aliasedAndWrapped = inspectApiRouteSource(
    'app/api/b/route.ts',
    `
    import { defineRoute as guard } from '../../../lib/primitives/define-route'
    import { withRequestLog } from '@/lib/request-log'
    const spec = { auth: 'session', origin: 'same-origin-or-desktop', workspace: 'admin' } as const
    const postHandler = guard(spec, async () => Response.json({ ok: true }))
    export const GET = withRequestLog('/api/b', guard({ auth: 'public', origin: 'any', workspace: 'none' }, () => Response.json({ ok: true })))
    export { postHandler as POST }
    `,
  )
  assert.equal(aliasedAndWrapped.status, 'guarded')
  assert.deepEqual(aliasedAndWrapped.guardedMethods, ['GET', 'POST'])
})

test('inspectApiRouteSource flags unguarded methods, partial migrations, spoofed helpers, and invalid specs', () => {
  const raw = inspectApiRouteSource('app/api/raw/route.ts', UNGUARDED_SAMPLE)
  assert.equal(raw.status, 'unguarded')
  assert.deepEqual(raw.unguardedMethods, ['GET'])

  const partial = inspectApiRouteSource(
    'app/api/partial/route.ts',
    `
    import { defineRoute } from '@/lib/primitives/define-route'
    export const GET = defineRoute({ auth: 'public', origin: 'any', workspace: 'none' }, () => Response.json({}))
    export async function POST() { return Response.json({}) }
    `,
  )
  assert.equal(partial.status, 'unguarded')
  assert.deepEqual(partial.guardedMethods, ['GET'])
  assert.deepEqual(partial.unguardedMethods, ['POST'])

  // A local spoofed function named `defineRoute` cannot bypass the policy.
  const spoofed = inspectApiRouteSource(
    'app/api/spoof/route.ts',
    `
    const defineRoute = (_spec: unknown, fn: unknown) => fn
    export const GET = defineRoute({ auth: 'public', origin: 'any', workspace: 'none' }, () => Response.json({}))
    `,
  )
  assert.equal(spoofed.status, 'unguarded')
  assert.deepEqual(spoofed.unguardedMethods, ['GET'])

  const missingWorkspace = inspectApiRouteSource(
    'app/api/bad-spec/route.ts',
    `
    import { defineRoute } from '@/lib/primitives/define-route'
    export const GET = defineRoute({ auth: 'session', origin: 'any' }, () => Response.json({}))
    `,
  )
  assert.equal(missingWorkspace.status, 'invalid')
  assert.match(missingWorkspace.specErrors[0], /requires explicit valid literal `workspace`/)

  const publicWithWorkspace = inspectApiRouteSource(
    'app/api/bad-public/route.ts',
    `
    import { defineRoute } from '@/lib/primitives/define-route'
    export const GET = defineRoute({ auth: 'public', origin: 'any', workspace: 'member' }, () => Response.json({}))
    `,
  )
  assert.equal(publicWithWorkspace.status, 'invalid')
  assert.match(publicWithWorkspace.specErrors[0], /must use workspace: "none"/)

  const webhookWithoutVerifier = inspectApiRouteSource(
    'app/api/bad-webhook/route.ts',
    `
    import { defineRoute } from '@/lib/primitives/define-route'
    export const POST = defineRoute({ auth: 'webhook-signature', origin: 'any', workspace: 'none' }, () => Response.json({}))
    `,
  )
  assert.equal(webhookWithoutVerifier.status, 'invalid')
  assert.match(webhookWithoutVerifier.specErrors[0], /must provide `verifyWebhook`/)
})

test('auditApiRoutes rejects any unguarded or invalid route directly', () => {
  const problems = auditApiRoutes({
    total: 2,
    guarded: [],
    invalid: [
      { file: 'app/api/bad/route.ts', status: 'invalid', methods: ['GET'], guardedMethods: [], unguardedMethods: [], specErrors: ['bad spec'] },
    ],
    unguarded: [
      { file: 'app/api/raw/route.ts', status: 'unguarded', methods: ['POST'], guardedMethods: [], unguardedMethods: ['POST'], specErrors: [] },
    ],
    results: [],
  })
  assert.equal(problems.length, 2)
  assert.ok(problems.includes('bad spec'))
  assert.ok(problems.some(line => line.includes('app/api/raw/route.ts: unguarded API route (POST)')))
})

test('CLI blocks any unguarded route, passes when guarded, and emits JSON status', t => {
  const f = fixture(t)
  f.write('app/api/guarded/route.ts', GUARDED_SAMPLE)
  const ok = f.run()
  assert.equal(ok.status, 0, ok.stderr)
  assert.match(ok.stdout, /1 guarded, 0 unguarded/)

  f.write('app/api/brand-new/route.ts', UNGUARDED_SAMPLE)
  const blocked = f.run()
  assert.equal(blocked.status, 1)
  assert.match(blocked.stderr, /app\/api\/brand-new\/route\.ts: unguarded API route/)

  const jsonFail = f.run(['--json'])
  assert.equal(jsonFail.status, 1)
  const parsed = JSON.parse(jsonFail.stdout)
  assert.equal(parsed.unguarded.length, 1)
  assert.equal(parsed.problems.length, 1)

  f.write('app/api/brand-new/route.ts', GUARDED_SAMPLE)
  const fixed = f.run()
  assert.equal(fixed.status, 0, fixed.stderr)
  assert.match(fixed.stdout, /2 guarded, 0 unguarded/)
})

test('the route-guard policy resolves relative re-exports from guarded routes and blocks unguarded re-export targets', t => {
  const f = fixture(t)
  f.write('app/api/target/route.ts', GUARDED_SAMPLE)
  f.write('app/api/alias/route.ts', "export { GET } from '../target/route'\n")
  assert.equal(f.run().status, 0)

  // Re-exporting from an unguarded target still fails.
  f.write('app/api/target/route.ts', UNGUARDED_SAMPLE)
  const failed = f.run()
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /app\/api\/alias\/route\.ts: unguarded API route/)
})

test('the route-guard policy is wired into package.json and the required source-checks CI job', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(
    pkg.scripts['check:route-guard'],
    'node scripts/route-guard-policy.mjs && node --test scripts/route-guard-policy.test.mjs && node --import tsx --test lib/primitives/define-route.test.ts',
  )
  assert.ok(pkg.scripts.check.split(' && ').includes('pnpm check:route-guard'))
  const workflow = readFileSync(new URL('../.github/workflows/ui-policy.yml', import.meta.url), 'utf8')
  const sourceChecks = workflow.slice(workflow.indexOf('\n  source-checks:'), workflow.indexOf('\n  daemon-checks:'))
  assert.match(sourceChecks, /fetch-depth:\s*0/)
  assert.match(sourceChecks, /run: pnpm check:route-guard/)
})
