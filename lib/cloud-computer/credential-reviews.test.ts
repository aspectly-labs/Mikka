import '../../tests/support/server-only.mjs'
import assert from 'node:assert/strict'
import { after, before, beforeEach, mock, test } from 'node:test'
import { Sandbox } from 'e2b'
import type { Pool } from 'pg'
import { LOCAL_E2B_KEY } from '../../tests/fakes/e2b.mjs'
import { startExternalServices } from '../../tests/fakes/external-services.mjs'
import { credentialPlanSchema, credentialPlanDigest, credentialReviewSummary, type CredentialPlan } from './credential-plan'

const userId = 'owner'
const plan = (): CredentialPlan => ({ actionId: '32000000-0000-4000-8000-000000000001', workspaceId: '32000000-0000-4000-8000-000000000002', botId: '32000000-0000-4000-8000-000000000003', subagentId: '32000000-0000-4000-8000-000000000004', epoch: 2, permissionVersion: 3, targetId: 'observed-target', origin: 'https://example.invalid', loaderId: 'observed-document', inputs: [{ backendNodeId: 11, credentialRole: 'username' }, { backendNodeId: 12, credentialRole: 'password' }], operation: 'login', summary: credentialReviewSummary('https://example.invalid'), credentialId: '32000000-0000-4000-8000-000000000005', credentialRevision: 'secret-version-1', expiresAt: Date.now() + 60_000 })
const envelope = (p = plan()) => ({ ...p, digest: credentialPlanDigest(userId, p) })
let saved: ReturnType<typeof envelope>, row: Record<string, unknown>, authorized: boolean, consented: boolean, claimed: boolean, grants: unknown[], updates: unknown[], requests: number, leaseCalls: number, leaseStatus: unknown, freshTarget: unknown
const pool = {
  async query(sql: string, args: unknown[]) {
    if (/SELECT 1 FROM pending_actions/.test(sql)) {
      assert.match(sql, /"userId"=\$2/)
      assert.match(sql, /input=\$3::jsonb/)
      return { rowCount: args[0] === saved.actionId && args[1] === userId && args[2] === JSON.stringify(saved) ? 1 : 0 }
    }
    if (/SELECT 1 FROM credentials/.test(sql)) return { rowCount: consented ? 1 : 0 }
    if (/UPDATE pending_actions SET result/.test(sql)) return { rowCount: claimed ? 1 : 0 }
    if (/UPDATE pending_actions SET status='done'/.test(sql)) return { rows: [] }
    if (/UPDATE bot_subagents SET "activeActionId"=NULL/.test(sql)) return { rows: [] }
    throw new Error(`unexpected pool query: ${sql}`)
  },
  async connect() { return {
    async query(sql: string) {
      if (/SELECT s\.\*/.test(sql)) return { rows: [row] }
      if (/SELECT 1 FROM credentials/.test(sql)) return { rows: consented ? [{}] : [], rowCount: consented ? 1 : 0 }
      if (/pg_advisory_xact_lock|BEGIN|COMMIT|ROLLBACK/.test(sql)) return { rows: [] }
      throw new Error(`unexpected transaction query: ${sql}`)
    },
    release() {},
  } },
} as unknown as Pool
let execute: typeof import('./credential-reviews').executeCredentialOperation
let services: Awaited<ReturnType<typeof startExternalServices>>
let sandboxId = ''
const realFetch = globalThis.fetch

// The production E2B client passes an explicit proxy to the SDK. Its test endpoint
// is loopback-only, so NO_PROXY alone cannot keep a runner's HTTPS proxy out.
function isolateLoopbackProxy(env: NodeJS.ProcessEnv) {
  const keys = ['HTTPS_PROXY', 'https_proxy'] as const
  const saved = keys.map(key => [key, env[key]] as const)
  for (const key of keys) delete env[key]
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete env[key]
      else env[key] = value
    }
  }
}
let restoreProxy: (() => void) | undefined
const savedE2BEnv = { edition: process.env.MIKKA_EDITION, apiUrl: process.env.E2B_API_URL, sandboxUrl: process.env.E2B_SANDBOX_URL, httpVersion: process.env.E2B_HTTP_VERSION }
before(async () => {
  process.env.MIKKA_EDITION = 'community'
  services = await startExternalServices()
  restoreProxy = isolateLoopbackProxy(process.env)
  process.env.E2B_API_URL = services.e2bOptions.apiUrl
  process.env.E2B_SANDBOX_URL = services.e2bOptions.sandboxUrl
  process.env.E2B_HTTP_VERSION = '1.1'
  sandboxId = (await Sandbox.create('desktop', services.e2bOptions)).sandboxId
  mock.module('@/lib/subscription-runtime', { namedExports: { authorizeSubscriptionWorkspace: async (owner: string, workspace: string) => { if (!authorized || owner !== userId || workspace !== saved.workspaceId) throw new Error('denied') } } })
  mock.module('./subagents', { namedExports: { SubagentStore: class {
    async get() { return row }
    async update(...args: unknown[]) { updates.push(args) }
    async stop(...args: unknown[]) { updates.push(args) }
  } } })
  mock.module('@/lib/credentials/runtime', { namedExports: {
    credentialStore: { authorize: async () => {}, lease: async () => { leaseCalls++; return leaseStatus } },
    executeCredentialLease: async () => ({ status: 'guarded' }),
  } })
  mock.module('./subagent-browser', { namedExports: { resolveSubagentBrowserTarget: async () => freshTarget } })
  mock.module('@/lib/secrets/e2b-resource', { namedExports: {
    e2bResourceAccount: async () => ({ apiKey: LOCAL_E2B_KEY, scope: 'personal' }),
    e2bCreateAccount: async () => ({ apiKey: LOCAL_E2B_KEY, scope: 'personal' }),
    bindE2BResource: async () => {},
  } })
  mock.module('@/lib/secrets/e2b-runtime', { namedExports: {
    environmentSnapshotScope: () => 'team:test',
    sandboxKeyOwner: async () => userId,
    e2bApiKey: async () => LOCAL_E2B_KEY,
    computerTemplate: () => 'desktop',
    withE2BErrors: async (_owner: string, _creating: boolean, run: () => Promise<unknown>) => run(),
  } })
  mock.module('./runtime', { namedExports: {
    grant: async (...args: unknown[]) => { grants.push(args); return { endpoint: 'https://gateway.invalid/agents/case' } },
    endpointPath: (endpoint: string, path: string) => endpoint + path,
  } })
  execute = (await import('./credential-reviews')).executeCredentialOperation
})
after(async () => {
  globalThis.fetch = realFetch
  for (const [key, value] of [['MIKKA_EDITION', savedE2BEnv.edition], ['E2B_API_URL', savedE2BEnv.apiUrl], ['E2B_SANDBOX_URL', savedE2BEnv.sandboxUrl], ['E2B_HTTP_VERSION', savedE2BEnv.httpVersion]] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  restoreProxy?.()
  await services?.close()
})
beforeEach(() => {
  saved = envelope(); authorized = true; consented = true; claimed = true; grants = []; updates = []; requests = 0; leaseCalls = 0
  leaseStatus = { status: 'ready', lease: 'synthetic-lease' }
  row = { id: saved.subagentId, ownerId: userId, workspaceId: saved.workspaceId, botId: saved.botId, status: 'running', epoch: saved.epoch, targetId: saved.targetId, needs: null, activeActionId: saved.actionId, permissionVersion: saved.permissionVersion, permission: 'ask', sandboxId }
  freshTarget = { targetId: saved.targetId, origin: saved.origin, observedInputs: saved.inputs.map(input => ({ ...input, loaderId: saved.loaderId, epoch: saved.epoch, permissionVersion: saved.permissionVersion })) }
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.origin === services.origin) return realFetch(input, init)
    requests++; return Response.json({ resumed: true, operation: 'submit' })
  })
})
test('the loopback fixture isolates both HTTPS proxy spellings without changing other caller settings', () => {
  const poison = 'http://127.0.0.1:9'
  for (const proxies of [{}, { HTTPS_PROXY: poison }, { https_proxy: poison }, { HTTPS_PROXY: poison, https_proxy: poison }]) {
    const env: NodeJS.ProcessEnv = { ...proxies, HTTP_PROXY: poison, NO_PROXY: 'localhost' }
    const original = { ...env }
    const restore = isolateLoopbackProxy(env)
    assert.deepEqual(env, { HTTP_PROXY: poison, NO_PROXY: 'localhost' })
    restore()
    assert.deepEqual(env, original)
  }
})
test('digest binds the owner, exact nodes, epoch, policy, origin and shown summary', () => {
  const p = plan(), digest = credentialPlanDigest(userId, p)
  const changes = [{ actionId: '32000000-0000-4000-8000-000000000006' }, { targetId: 'other' }, { loaderId: 'other' }, { epoch: 3 }, { permissionVersion: 4 }, { origin: 'https://other.invalid' }, { summary: 'a different action' }, { inputs: [{ backendNodeId: 20, credentialRole: 'password' }] }]
  for (const change of changes) assert.notEqual(credentialPlanDigest(userId, credentialPlanSchema.parse({ ...p, ...change })), digest)
  assert.notEqual(credentialPlanDigest('another-owner', p), digest)
  for (const change of [{ origin: 'http://example.invalid' }, { origin: 'https://example.invalid/path' }, { inputs: [{ backendNodeId: 11, credentialRole: 'username' }] }, { operation: 'fill' }, { operation: 'submit' }, { operation: 'clear' }, { arbitrary: 'field' }]) assert.equal(credentialPlanSchema.safeParse({ ...p, ...change }).success, false)
})
test('an exact owner-consumed receipt can mint only the bound same-document submission', async () => {
  const start = services.e2b.requests.length
  assert.deepEqual(await execute(pool, userId, saved), { data: { status: 'resumed' } })
  assert.ok(services.e2b.requests.slice(start).some(({ method, path }: { method?: string; path: string }) =>
    method === 'POST' && path.endsWith('/' + sandboxId + '/connect')), 'the SDK must reach the local fixture')
  assert.equal(leaseCalls, 1); assert.equal(grants.length, 1); assert.equal(requests, 1)
  const args = grants[0] as unknown[]
  assert.equal(args[2], 'credential-continuation')
  assert.deepEqual(args[3], { actionId: saved.actionId, operation: 'submit', targetId: saved.targetId, origin: saved.origin, loaderId: saved.loaderId, inputs: saved.inputs })
})
test('replayed, other-owner, changed summary or recomputed forged plan cannot reach the lease', async () => {
  assert.ok('error' in await execute(pool, 'other-owner', saved))
  assert.ok('error' in await execute(pool, userId, { ...saved, summary: 'Submit somewhere else' }))
  const forged = plan(); forged.summary = 'recomputed but not consented'
  assert.ok('error' in await execute(pool, userId, envelope(forged)))
  assert.equal(leaseCalls, 0); assert.equal(grants.length, 0); assert.equal(requests, 0)
})
test('revoked workspace, stopped task, new epoch, new target, policy revision or deny fails closed', async () => {
  authorized = false; assert.ok('error' in await execute(pool, userId, saved)); authorized = true
  for (const change of [{ status: 'stopped' }, { epoch: 4 }, { targetId: 'other' }, { activeActionId: 'different' }]) {
    const previous = row; row = { ...row, ...change }
    assert.ok('error' in await execute(pool, userId, saved)); row = previous
  }
  assert.equal(leaseCalls, 0)
  // A policy revision or deny is caught under the policy lock in the
  // continuation transaction: the fill may run, the grant never does.
  for (const change of [{ permissionVersion: 4 }, { permission: 'deny' }]) {
    const previous = row; row = { ...row, ...change }
    assert.ok('error' in await execute(pool, userId, saved)); row = previous
  }
  assert.equal(grants.length, 0); assert.equal(requests, 0)
})
test('a revoked or rotated saved login fails closed before touching the page', async () => {
  consented = false
  assert.deepEqual(await execute(pool, userId, saved), { error: 'credentialGrantRevoked' })
  assert.equal(leaseCalls, 0); assert.equal(grants.length, 0); assert.equal(requests, 0)
})
test('a concurrently consumed receipt never starts a second fill', async () => {
  claimed = false
  assert.deepEqual(await execute(pool, userId, saved), { error: 'browserActionOutcomeUnknown' })
  assert.equal(leaseCalls, 0); assert.equal(grants.length, 0); assert.equal(requests, 0)
})
test('a stale freshly-observed page cannot reach the lease', async () => {
  freshTarget = { targetId: saved.targetId, origin: saved.origin, observedInputs: saved.inputs.map(input => ({ ...input, loaderId: 'new-document', epoch: saved.epoch, permissionVersion: saved.permissionVersion })) }
  assert.ok('error' in await execute(pool, userId, saved))
  assert.equal(leaseCalls, 0); assert.equal(grants.length, 0)
})
test('no usable saved login marks the task needs_you and records needs_login', async () => {
  leaseStatus = { status: 'needs_login' }
  assert.deepEqual(await execute(pool, userId, saved), { data: { status: 'needs_login' } })
  assert.equal(grants.length, 0); assert.equal(requests, 0)
  assert.ok(JSON.stringify(updates).includes('login unavailable'))
})
test('unknown external continuation outcome never retries or claims resumed', async () => {
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.origin === services.origin) return realFetch(input, init)
    requests++; throw new Error('unknown')
  })
  assert.deepEqual(await execute(pool, userId, saved), { error: 'browserActionOutcomeUnknown' })
  assert.equal(requests, 1); assert.equal(grants.length, 1)
  assert.ok(JSON.stringify(updates).includes('Credential action outcome unknown'))
})
