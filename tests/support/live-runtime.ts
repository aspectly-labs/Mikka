import assert from 'node:assert/strict'
import { after, before, mock, type TestContext } from 'node:test'
import * as serverRuntime from '../../lib/server-runtime/server'

/** Writer fixtures run the real live fan-out, including the community edition's
 * independent PostgreSQL LISTEN session. Own that runtime alongside the pools:
 * closing application/workspace pools does not close the gateway's pg.Client. */
export async function ownLiveRuntime(t: { after(close: () => Promise<void>): void }) {
  const background = await import('../../lib/background')
  const jobs: Promise<unknown>[] = []
  const scheduler = mock.module(new URL('../../lib/background.ts', import.meta.url).href, {
    cache: true,
    namedExports: {
      ...background,
      afterJob: ((label, work, options) => background.afterJob(label, work, label === 'after:live-notify'
        ? { ...options, schedule: run => { jobs.push(Promise.resolve(run())) } }
        : options)) satisfies typeof background.afterJob,
    },
  })
  const { builtinGateway } = await import('../../lib/builtin-gateway/runtime')
  const gateway = builtinGateway()
  const flush = async () => {
    // Join imports registered by already committed writers, then await their
    // finite work and any nested live jobs. No sleep, polling or forced exit.
    await import('../../lib/background')
    while (jobs.length) await Promise.all(jobs.splice(0))
  }
  let closing: Promise<void> | undefined
  const close = () => closing ??= (async () => {
    try { await flush() }
    finally { scheduler.restore(); await gateway?.stop() }
  })()
  t.after(close)
  return { flush, close }
}

/** Unit writers still execute the real commit observer and live registration.
 * Stop only at the response scheduler: these fake databases cannot deliver live
 * reads. The captured callbacks prove registration, never notification delivery. */
export function captureFixtureLiveEffects() {
  const environment = { MIKKA_EDITION: 'community', BETTER_AUTH_URL: 'http://127.0.0.1:3000',
    BETTER_AUTH_SECRET: 'synthetic-unit-commit-fixture', DEVICE_GATEWAY_URL: undefined,
    DEVICE_GATEWAY_PUSH_SECRET: undefined, VERCEL: undefined }
  const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]))
  const scheduled: Parameters<typeof serverRuntime.after>[0][] = []
  const scheduler = mock.module(new URL('../../lib/server-runtime/server.ts', import.meta.url).href, {
    namedExports: { ...serverRuntime, after: (work: Parameters<typeof serverRuntime.after>[0]) => { scheduled.push(work) } },
  })
  // Register at module scope, alongside the caller's hooks. Registering after()
  // inside before() would restore the environment before any test body runs.
  before(() => {
    for (const [key, value] of Object.entries(environment)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
  })
  after(() => {
    scheduler.restore()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
  })
  return scheduled
}

export async function openLiveInvalidationFixture(
  t: TestContext,
  options: {
    url: string
    prefix: string
    eventKind: string
    secret: string
    ignoreNonLivePaths?: boolean
  },
) {
  const { wireKeys } = await import('./wire-keys')
  const { openIsolatedTestDatabase, dropTestDatabase } = await import('./drop-test-database')
  const { liveChannelId } = await import('../../lib/live/scope')
  type LiveScope = import('../../lib/live/scope').LiveScope
  type LiveInvalidation = import('@mikka/protocol/live').LiveInvalidation
  type Pool = import('pg').Pool

  const pending: (() => Promise<void>)[] = []
  const sent: { scope: LiveScope; events: LiveInvalidation[] }[] = []
  const next = await import('@/lib/server-runtime/server')
  mock.module('@/lib/server-runtime/server', { namedExports: { ...next, after: (work: () => Promise<void>) => { pending.push(work) } } })
  const channelScopes = new Map<string, LiveScope>()
  const unexpected: string[] = []
  const previous = { url: process.env.DEVICE_GATEWAY_URL, secret: process.env.DEVICE_GATEWAY_PUSH_SECRET }
  t.mock.property(process, 'env', { ...process.env, MIKKA_EDITION: 'cloud' })
  process.env.DEVICE_GATEWAY_URL = 'https://gateway.example.invalid'
  process.env.DEVICE_GATEWAY_PUSH_SECRET = options.secret
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const target = new URL(String(input))
    assert.equal(target.hostname, 'gateway.example.invalid', 'no provider or production request is allowed')
    if (options.ignoreNonLivePaths && !target.pathname.startsWith('/v1/live/')) {
      return new Response(JSON.stringify({ online: false }), { status: 200 })
    }
    const scope = channelScopes.get(target.pathname)
    if (!scope) unexpected.push(target.pathname)
    const events: LiveInvalidation[] = wireKeys(JSON.parse(String(init?.body)), 'a key carries a kind and an id only')
    const matched = events.filter(event => event.kind === options.eventKind)
    if (matched.length) sent.push({ scope: scope ?? { ownerId: 'unexpected', workspaceId: target.pathname }, events: matched })
    return new Response(null, { status: 204 })
  })

  const { admin, database: name, url: targetUrl, pool: database } = await openIsolatedTestDatabase(
    options.url,
    options.prefix,
    { max: 6, observeCommits: true },
  )
  const globalDb = globalThis as unknown as { workspacePool?: Pool }
  const previousWorkspace = globalDb.workspacePool
  globalDb.workspacePool = database
  const { createRequestDatabaseScope } = await import('../../lib/db/request-scope')
  const scope = createRequestDatabaseScope(targetUrl)
  const drain = async () => { while (pending.length) await Promise.all(pending.splice(0).map(work => work())) }
  const registerChannel = (value: LiveScope) => {
    channelScopes.set(`/v1/live/${liveChannelId(value)}/push`, value)
  }
  const close = async () => {
    await drain().catch(() => {})
    if (previous.url === undefined) delete process.env.DEVICE_GATEWAY_URL; else process.env.DEVICE_GATEWAY_URL = previous.url
    if (previous.secret === undefined) delete process.env.DEVICE_GATEWAY_PUSH_SECRET; else process.env.DEVICE_GATEWAY_PUSH_SECRET = previous.secret
    globalDb.workspacePool = previousWorkspace
    await scope.close()
    await database.end()
    await dropTestDatabase(admin, name)
    await admin.end()
    mock.restoreAll()
  }
  return { database, scope, sent, unexpected, drain, registerChannel, close }
}
