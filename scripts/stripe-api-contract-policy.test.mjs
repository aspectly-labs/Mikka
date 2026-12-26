import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import {
  auditDefineRoutePrimitiveSource,
  auditStripeApiContracts,
  inspectStripeApiRouteSource,
} from './stripe-api-contract-policy.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..')

test('repository passes Stripe API contract policy across defineRoute and all app/api routes', () => {
  const result = auditStripeApiContracts(REPO_ROOT)
  assert.deepEqual(result.problems, [])
  assert.equal(result.ok, true)
  assert.ok(result.checkedRoutes > 0)
})

test('auditDefineRoutePrimitiveSource flags missing Stripe primitive invariants', () => {
  const missing = auditDefineRoutePrimitiveSource('export function defineRoute() {}')
  assert.ok(missing.length >= 8, `expected missing invariant findings, got ${missing.length}`)
  assert.ok(missing.some(m => m.includes('X-Request-Id')))
  assert.ok(missing.some(m => m.includes('X-Mikka-Api-Version')))
  assert.ok(missing.some(m => m.includes('DEFAULT_MAX_BODY_BYTES')))
  assert.ok(missing.some(m => m.includes('Idempotency-Key')))
  assert.ok(missing.some(m => m.includes('routeError')))
})

test('inspectStripeApiRouteSource accepts valid Stripe route specs and rejects invalid specs or stack leaks', () => {
  const valid = inspectStripeApiRouteSource(
    'app/api/example/route.ts',
    `
    import { z } from 'zod'
    import { DEFAULT_MAX_BODY_BYTES, defineRoute, routeJson } from '@/lib/primitives/define-route'
    export const POST = defineRoute(
      {
        auth: 'session',
        origin: 'same-origin-or-desktop',
        workspace: 'member',
        write: true,
        idempotency: 'required',
        maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
        bodySchema: z.object({ title: z.string() }),
      },
      async ({ body }) => routeJson({ ok: true, title: body.title }),
    )
    `,
  )
  assert.deepEqual(valid.problems, [])
  assert.deepEqual(valid.methodContracts.get('POST'), {
    hasIdempotency: true,
    hasMaxBodyBytes: true,
    hasBodySchema: true,
    freshSession: false,
  })

  const badIdempotency = inspectStripeApiRouteSource(
    'app/api/bad-idem/route.ts',
    `
    import { defineRoute, routeJson } from '@/lib/primitives/define-route'
    export const POST = defineRoute(
      { auth: 'session', origin: 'any', workspace: 'none', idempotency: 'always' },
      async () => routeJson({ ok: true }),
    )
    `,
  )
  assert.ok(badIdempotency.problems.some(p => p.includes('idempotency')))

  const badBodyBytes = inspectStripeApiRouteSource(
    'app/api/bad-bytes/route.ts',
    `
    import { defineRoute, routeJson } from '@/lib/primitives/define-route'
    export const POST = defineRoute(
      { auth: 'session', origin: 'any', workspace: 'none', maxBodyBytes: -1 },
      async () => routeJson({ ok: true }),
    )
    `,
  )
  assert.ok(badBodyBytes.problems.some(p => p.includes('maxBodyBytes')))

  const oversizedLimit = inspectStripeApiRouteSource(
    'app/api/huge-bytes/route.ts',
    `
    import { defineRoute, routeJson } from '@/lib/primitives/define-route'
    export const POST = defineRoute(
      { auth: 'session', origin: 'any', workspace: 'none', maxBodyBytes: 100 * 1024 * 1024 },
      async () => routeJson({ ok: true }),
    )
    `,
  )
  assert.ok(oversizedLimit.problems.some(p => p.includes('maxBodyBytes')))

  const bodySchemaOnGet = inspectStripeApiRouteSource(
    'app/api/get-body/route.ts',
    `
    import { z } from 'zod'
    import { defineRoute, routeJson } from '@/lib/primitives/define-route'
    export const GET = defineRoute(
      { auth: 'public', origin: 'any', workspace: 'none', bodySchema: z.object({ a: z.string() }) },
      async () => routeJson({ ok: true }),
    )
    `,
  )
  assert.ok(bodySchemaOnGet.problems.some(p => p.includes('bodySchema')))

  const stackLeak = inspectStripeApiRouteSource(
    'app/api/stack-leak/route.ts',
    `
    import { defineRoute } from '@/lib/primitives/define-route'
    export const GET = defineRoute(
      { auth: 'public', origin: 'any', workspace: 'none' },
      async () => {
        try { return Response.json({ ok: true }) }
        catch (err) { return Response.json({ error: 'boom', detail: (err as Error).stack }, { status: 500 }) }
      },
    )
    `,
  )
  assert.ok(stackLeak.problems.some(p => p.includes('.stack')))
})
