import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { before, mock, test } from 'node:test'
import { HOSTED_API_FLOOR, HOSTED_API_VERSION, UPDATE_REQUIRED_STATUS } from '@mikka/protocol/version'
import { errorCatalog } from '@/lib/primitives/error-catalog'
import {
  API_FLOOR_HEADER,
  API_VERSION_HEADER,
  IDEMPOTENCY_KEY_HEADER,
  REQUEST_ID_HEADER,
} from '@/lib/primitives/define-route'
import { API_SCOPES, LEGACY_SCOPE } from '@/lib/tokens/format'
import { enterprisePrincipal } from '@/lib/enterprise/principal'
import { BASE_PATH } from '@/lib/base-path'
import { buildInteropOpenApiSpec, renderInteropLlmsTxt } from './openapi'
import {
  HEADER_API_FLOOR,
  HEADER_API_VERSION,
  HEADER_IDEMPOTENCY_KEY,
  HEADER_REQUEST_ID,
} from './openapi-schemas'

const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111'
const SERVICE_ID = '22222222-2222-4222-8222-222222222222'
const VALID_PAT = `mkp_${'a'.repeat(43)}`
const VALID_SVC = `mksvc_${'b'.repeat(43)}`

let mockPatSession: Record<string, unknown> | null = null
let mockServiceIdentity: { workspaceId: string; serviceIdentityId: string } | null = null

const stub = (rel: string, namedExports: Record<string, unknown>) =>
  mock.module(new URL(rel, import.meta.url).href, { namedExports })

stub('../api-auth.ts', {
  getApiSession: async (options: { headers: Headers; audience?: string }) => {
    if (options.audience !== 'v1') return null
    return options.headers.get('authorization') === `Bearer ${VALID_PAT}` ? mockPatSession : null
  },
})

stub('../governance/service-credentials.ts', {
  authenticateServiceCredential: async (authorization: string | null) =>
    authorization === `Bearer ${VALID_SVC}` ? mockServiceIdentity : null,
})

let openApiRoute: typeof import('../../app/api/v1/openapi.json/route')
let llmsTxtRoute: typeof import('../../app/api/v1/llms.txt/route')
let meRoute: typeof import('../../app/api/v1/me/route')

before(async () => {
  ;[openApiRoute, llmsTxtRoute, meRoute] = await Promise.all([
    import('../../app/api/v1/openapi.json/route'),
    import('../../app/api/v1/llms.txt/route'),
    import('../../app/api/v1/me/route'),
  ])
})

function collectRefs(node: unknown, refs = new Set<string>()): Set<string> {
  if (!node || typeof node !== 'object') return refs
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, refs)
    return refs
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === '$ref' && typeof value === 'string') refs.add(value)
    else collectRefs(value, refs)
  }
  return refs
}

function resolvePointer(doc: Record<string, unknown>, pointer: string): unknown {
  assert.ok(pointer.startsWith('#/'), `expected local JSON pointer, got ${pointer}`)
  let current: unknown = doc
  for (const segment of pointer.slice(2).split('/')) {
    assert.ok(current && typeof current === 'object' && segment in current, `broken $ref pointer: ${pointer}`)
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

function collectReachableRefs(doc: Record<string, unknown>, root: unknown): Set<string> {
  const visited = new Set<string>()
  const queue = [...collectRefs(root)]
  while (queue.length > 0) {
    const pointer = queue.pop()!
    if (visited.has(pointer)) continue
    visited.add(pointer)
    const target = resolvePointer(doc, pointer)
    for (const next of collectRefs(target)) {
      if (!visited.has(next)) queue.push(next)
    }
  }
  return visited
}

test('buildInteropOpenApiSpec emits deterministic OpenAPI 3.1.0 with Stripe headers, Bearer auth, and MikkaErrorContract', () => {
  assert.equal(HEADER_REQUEST_ID, REQUEST_ID_HEADER)
  assert.equal(HEADER_API_VERSION, API_VERSION_HEADER)
  assert.equal(HEADER_API_FLOOR, API_FLOOR_HEADER)
  assert.equal(HEADER_IDEMPOTENCY_KEY, IDEMPOTENCY_KEY_HEADER)

  const expectedServer = `https://api.example.test${BASE_PATH}`
  const first = buildInteropOpenApiSpec('https://api.example.test/')
  const second = buildInteropOpenApiSpec(`https://api.example.test${BASE_PATH}`)
  assert.equal(JSON.stringify(first), JSON.stringify(second))
  assert.equal(first.openapi, '3.1.0')
  assert.deepEqual(first.servers, [{ url: expectedServer, description: 'Mikka API server' }])

  const components = first.components as Record<string, Record<string, Record<string, unknown>>>
  assert.ok(components.securitySchemes.personalAccessToken)
  assert.ok(components.securitySchemes.serviceKey)
  assert.ok(components.securitySchemes.mcpOAuth)
  assert.equal(components.parameters.MikkaApiVersionHeader.name, API_VERSION_HEADER)
  assert.equal(components.parameters.IdempotencyKeyHeader.name, IDEMPOTENCY_KEY_HEADER)
  assert.equal(components.parameters.RequestIdHeader.name, REQUEST_ID_HEADER)

  const errorContract = components.schemas.MikkaErrorContract as { properties: Record<string, { enum?: string[] }>; required: string[] }
  assert.deepEqual(errorContract.properties.code.enum, Object.keys(errorCatalog))
  assert.deepEqual(errorContract.required, ['code', 'category', 'httpStatus', 'retryable', 'primaryAction'])

  // POST /api/v1/threads preserves per-route 400/413 overrides and echoes Idempotency-Key;
  // message POST routes without defineRoute idempotency do not claim echoed Idempotency-Key headers.
  const paths = first.paths as Record<string, Record<string, { operationId: string; responses: Record<string, Record<string, unknown>> }>>
  const createThreadResponses = paths['/api/v1/threads'].post.responses
  assert.deepEqual(createThreadResponses['400'], { $ref: '#/components/responses/BadRequest' })
  assert.deepEqual(createThreadResponses['413'], { $ref: '#/components/responses/RequestPayloadTooLarge' })
  assert.ok(HEADER_IDEMPOTENCY_KEY in (createThreadResponses['202'].headers as Record<string, unknown>))
  const stopThreadResponses = paths['/api/v1/threads/{runId}/stop'].post.responses
  assert.ok(HEADER_IDEMPOTENCY_KEY in (stopThreadResponses['200'].headers as Record<string, unknown>))
  assert.deepEqual(stopThreadResponses['400'], { $ref: '#/components/responses/BadRequest' })
  assert.deepEqual(stopThreadResponses['413'], { $ref: '#/components/responses/RequestPayloadTooLarge' })
  assert.ok(!(HEADER_IDEMPOTENCY_KEY in (paths['/api/v1/threads/{runId}/messages'].post.responses['202'].headers as Record<string, unknown>)))
  assert.ok(!(HEADER_IDEMPOTENCY_KEY in (paths['/api/v1/bots/{botId}/messages'].post.responses['202'].headers as Record<string, unknown>)))
  assert.deepEqual(paths['/api/v1/drive/volumes'].put.responses['413'], { $ref: '#/components/responses/PayloadTooLarge' })

  const badRequestSchema = ((components.responses.BadRequest.content as Record<string, { schema: { oneOf: unknown[] } }>)['application/json']).schema
  assert.deepEqual(badRequestSchema.oneOf, [{ $ref: '#/components/schemas/MikkaErrorEnvelope' }, { $ref: '#/components/schemas/InteropError' }])
  const requestTooLargeSchema = ((components.responses.RequestPayloadTooLarge.content as Record<string, { schema: unknown }>)['application/json']).schema
  assert.deepEqual(requestTooLargeSchema, { $ref: '#/components/schemas/MikkaErrorEnvelope' })
  const driveTooLargeSchema = ((components.responses.PayloadTooLarge.content as Record<string, { schema: unknown }>)['application/json']).schema
  assert.deepEqual(driveTooLargeSchema, { $ref: '#/components/schemas/InteropError' })

  // Every $ref pointer inside the generated OpenAPI spec must resolve cleanly,
  // and every component schema/response must be actively reachable from paths.
  for (const ref of collectRefs(first)) resolvePointer(first, ref)
  const reachable = collectReachableRefs(first, first.paths)
  for (const name of Object.keys(components.schemas)) {
    assert.ok(reachable.has(`#/components/schemas/${name}`), `unreferenced schema ${name}`)
  }
  for (const name of Object.keys(components.responses)) {
    assert.ok(reachable.has(`#/components/responses/${name}`), `unreferenced response ${name}`)
  }

  // Every operation must declare a unique operationId.
  const seenOpIds = new Set<string>()
  for (const [path, methods] of Object.entries(paths)) {
    for (const [method, op] of Object.entries(methods)) {
      assert.equal(typeof op.operationId, 'string', `${method} ${path} missing operationId`)
      assert.ok(!seenOpIds.has(op.operationId), `duplicate operationId ${op.operationId}`)
      seenOpIds.add(op.operationId)
    }
  }
})

test('OpenAPI paths and HTTP methods match apps/api/generated/routes.json for all /api/v1/** and /api/mcp routes', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../apps/api/generated/routes.json', import.meta.url), 'utf8')) as {
    routes: { template: string; methods: string[] }[]
  }
  const expected = new Map<string, string[]>()
  for (const route of manifest.routes) {
    if (!route.template.startsWith('/api/v1') && route.template !== '/api/mcp') continue
    const openApiPath = route.template.replace(/\[([^\]]+)\]/g, '{$1}')
    expected.set(openApiPath, route.methods.map(method => method.toLowerCase()).sort())
  }

  const spec = buildInteropOpenApiSpec('https://api.example.test')
  const paths = spec.paths as Record<string, Record<string, unknown>>
  assert.deepEqual(Object.keys(paths).sort(), [...expected.keys()].sort())
  for (const [path, methods] of expected.entries()) {
    assert.deepEqual(Object.keys(paths[path]).sort(), methods, `method parity mismatch for ${path}`)
  }
})

test('renderInteropLlmsTxt documents auth, headers, endpoints, /api/mcp setup, and curl quickstart cleanly', () => {
  const expectedServer = `https://api.example.test${BASE_PATH}`
  const text = renderInteropLlmsTxt('https://api.example.test/')
  assert.equal(text, renderInteropLlmsTxt(expectedServer))
  assert.ok(text.includes(`${expectedServer}/api/v1/openapi.json`))
  assert.ok(text.includes(`${expectedServer}/api/mcp`))
  assert.match(text, /\/\.well-known\/oauth-protected-resource/)
  assert.match(text, /`mkp_`/)
  assert.match(text, /`mksvc_`/)
  assert.match(text, new RegExp(`${API_VERSION_HEADER}: ${HOSTED_API_VERSION}`))
  assert.match(text, new RegExp(IDEMPOTENCY_KEY_HEADER))
  assert.match(text, /MikkaErrorContract/)
  assert.match(text, /"mcpServers"/)
  assert.ok(text.includes(`curl -sS "${expectedServer}/api/v1/me"`))
  for (const scope of API_SCOPES) assert.ok(text.includes(scope), `llms.txt missing scope ${scope}`)
  assert.ok(!/\b(?:capy|lobehub|openvetta|kettu)\b/i.test(text), 'llms.txt must stay vendor-neutral')
})

test('GET /api/v1/openapi.json and GET /api/v1/llms.txt serve public cacheable docs with Stripe headers', async () => {
  const jsonRes = await openApiRoute.GET(new Request('https://docs.example.test/mikka/api/v1/openapi.json'))
  assert.equal(jsonRes.status, 200)
  assert.equal(jsonRes.headers.get('cache-control'), 'public, max-age=300')
  assert.equal(jsonRes.headers.get(API_VERSION_HEADER), String(HOSTED_API_VERSION))
  assert.equal(jsonRes.headers.get(API_FLOOR_HEADER), String(HOSTED_API_FLOOR))
  assert.match(jsonRes.headers.get(REQUEST_ID_HEADER) ?? '', /^req_/)
  const spec = await jsonRes.json() as { openapi: string; paths: Record<string, unknown> }
  assert.equal(spec.openapi, '3.1.0')
  assert.ok('/api/v1/me' in spec.paths)

  const txtRes = await llmsTxtRoute.GET(new Request('https://docs.example.test/mikka/api/v1/llms.txt', {
    headers: { [REQUEST_ID_HEADER]: 'req_trace_42' },
  }))
  assert.equal(txtRes.status, 200)
  assert.equal(txtRes.headers.get('content-type'), 'text/plain; charset=utf-8')
  assert.equal(txtRes.headers.get('cache-control'), 'public, max-age=300')
  assert.equal(txtRes.headers.get(REQUEST_ID_HEADER), 'req_trace_42')
  assert.equal(txtRes.headers.get(API_VERSION_HEADER), String(HOSTED_API_VERSION))
  assert.match(await txtRes.text(), /^# Mikka Developer API & MCP/m)
})

test('GET /api/v1/me authenticates both mkp_ PATs and mksvc_ service keys without leaking secrets', async () => {
  // Missing / invalid bearer -> 401
  const missing = await meRoute.GET(new Request('https://api.example.test/mikka/api/v1/me'))
  assert.equal(missing.status, 401)
  assert.equal(missing.headers.get('cache-control'), 'private, no-store')
  assert.equal(missing.headers.get(API_VERSION_HEADER), String(HOSTED_API_VERSION))
  assert.deepEqual(await missing.json(), { error: 'authRequired' })

  // Valid mkp_ PAT -> 200 account principal, stripping enterprise/PII/internal fields
  const user: Record<PropertyKey, unknown> = { id: 'user_42', email: 'private@example.test', name: 'Private' }
  user[enterprisePrincipal] = { kind: 'pat', tokenId: 'secret-token-id', workspaceId: WORKSPACE_ID }
  mockPatSession = {
    user,
    session: { id: 'pat:secret-token-id' },
    tokenWorkspaceId: WORKSPACE_ID,
    tokenId: 'secret-token-id',
    tokenScopes: ['threads:read', 'bots:read', LEGACY_SCOPE],
  }
  const patRes = await meRoute.GET(new Request('https://api.example.test/mikka/api/v1/me', {
    headers: { authorization: `Bearer ${VALID_PAT}` },
  }))
  assert.equal(patRes.status, 200)
  assert.equal(patRes.headers.get('cache-control'), 'private, no-store')
  const patBody = await patRes.json()
  assert.deepEqual(patBody, {
    principalKind: 'account',
    workspaceId: WORKSPACE_ID,
    userId: 'user_42',
    scopes: ['threads:read', 'bots:read'],
    apiVersion: HOSTED_API_VERSION,
  })
  const patText = JSON.stringify(patBody)
  assert.ok(!patText.includes('private@example.test') && !patText.includes('secret-token-id') && !patText.includes(LEGACY_SCOPE))

  // Valid mksvc_ service key -> 200 service principal with empty scopes
  mockServiceIdentity = { workspaceId: WORKSPACE_ID, serviceIdentityId: SERVICE_ID }
  const svcRes = await meRoute.GET(new Request('https://api.example.test/mikka/api/v1/me', {
    headers: { authorization: `Bearer ${VALID_SVC}` },
  }))
  assert.equal(svcRes.status, 200)
  assert.equal(svcRes.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(await svcRes.json(), {
    principalKind: 'service',
    workspaceId: WORKSPACE_ID,
    serviceIdentityId: SERVICE_ID,
    scopes: [],
    apiVersion: HOSTED_API_VERSION,
  })

  // Revoked / disabled mksvc_ -> 401
  mockServiceIdentity = null
  const revokedSvc = await meRoute.GET(new Request('https://api.example.test/mikka/api/v1/me', {
    headers: { authorization: `Bearer ${VALID_SVC}` },
  }))
  assert.equal(revokedSvc.status, 401)
  assert.deepEqual(await revokedSvc.json(), { error: 'authRequired' })
})

test('createApiHandler allows mksvc_ on /api/v1/me and enforces HTTP 426 on invalid API version', async () => {
  const { createApiHandler } = await import('../../apps/api/src/application')
  const { routes } = await import('../../apps/api/generated/routes')
  const app = createApiHandler(routes)

  mockServiceIdentity = { workspaceId: WORKSPACE_ID, serviceIdentityId: SERVICE_ID }
  const meOk = await app.fetch(new Request('https://api.example.test/mikka/api/v1/me', {
    headers: { authorization: `Bearer ${VALID_SVC}`, [API_VERSION_HEADER]: String(HOSTED_API_VERSION) },
  }))
  assert.equal(meOk.status, 200)
  assert.equal(((await meOk.json()) as { serviceIdentityId: string }).serviceIdentityId, SERVICE_ID)

  // Non-service interop routes still refuse mksvc_ before dispatch.
  const denied = await app.fetch(new Request(`https://api.example.test/mikka/api/v1/grants/thread/${SERVICE_ID}`, {
    headers: { authorization: `Bearer ${VALID_SVC}` },
  }))
  assert.equal(denied.status, 401)
  const stopDenied = await app.fetch(new Request(`https://api.example.test/mikka/api/v1/threads/${SERVICE_ID}/stop`, {
    method: 'POST',
    headers: { authorization: `Bearer ${VALID_SVC}` },
  }))
  assert.equal(stopDenied.status, 401)

  // Invalid X-Mikka-Api-Version fails closed with HTTP 426.
  const upgrade = await app.fetch(new Request('https://api.example.test/mikka/api/v1/openapi.json', {
    headers: { [API_VERSION_HEADER]: 'invalid' },
  }))
  assert.equal(upgrade.status, UPDATE_REQUIRED_STATUS)
  assert.equal(((await upgrade.json()) as { error: string }).error, 'update_required')
})
