// Shared HTTP server + Better Auth harness for Workspace selection DB tests.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { mock } from 'node:test'
import type { Pool } from 'pg'
import { serve } from 'srvx/node'
import { createApiHandler } from '../../apps/api/src/application'
import { withBasePath } from '../../lib/base-path'
import { createWebTransport } from '../../lib/web-connection/transport'
import { disposableDatabase } from '../helpers/e2e-target.mjs'

export function workspaceSelectionDatabases(message: string) {
  const appUrl = process.env.MIKKA_DATABASE_URL ?? process.env.E2E_DATABASE_URL
  const workspaceUrl = process.env.DATABASE_URL ?? appUrl
  const enabled = Boolean(appUrl && workspaceUrl && disposableDatabase(process.env, appUrl, workspaceUrl))
  if (process.env.REQUIRE_DB === '1' && !enabled) throw new Error(message)
  return { appUrl, workspaceUrl, enabled }
}

type SessionAuthenticator = Parameters<typeof createWebTransport>[0]['authenticate']

export async function startWorkspaceSelectionServer(options: {
  appUrl: string | undefined
  workspaceUrl: string | undefined
  keepAliveTimeout?: number
}) {
  const oldEnvironment = {
    BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
    NODE_ENV: process.env.NODE_ENV,
    MIKKA_DATABASE_URL: process.env.MIKKA_DATABASE_URL,
    DATABASE_URL: process.env.DATABASE_URL,
  }
  Object.assign(process.env, { NODE_ENV: 'development' })
  process.env.MIKKA_DATABASE_URL = options.appUrl
  process.env.DATABASE_URL = options.workspaceUrl
  let application: ReturnType<typeof createApiHandler> | undefined
  const runtime = serve({
    manual: true,
    gracefulShutdown: false,
    silent: true,
    trustProxy: false,
    fetch: request => { assert.ok(application); return application.fetch(request) },
  })
  const server: Server = options.keepAliveTimeout === undefined
    ? createServer(runtime.node!.handler)
    : createServer({ keepAliveTimeout: options.keepAliveTimeout }, runtime.node!.handler)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const origin = `http://127.0.0.1:${address.port}`
  process.env.BETTER_AUTH_URL = origin
  const framework = [
    mock.module('@/lib/server-runtime/headers', { namedExports: await import('../../lib/server-runtime/headers') }),
    mock.module('@/lib/intl/i18n-server', { namedExports: await import('../../lib/intl/i18n-server') }),
  ]

  async function mountRoutes(routePaths: Iterable<string>, authenticate: SessionAuthenticator) {
    const { routes } = await import('../../apps/api/generated/routes')
    const paths = new Set(routePaths)
    const selected = routes
      .filter(route => paths.has(route.template))
      .map(route => ({ ...route, path: withBasePath(route.template) }))
    assert.equal(selected.length, paths.size, 'load the actual generated route modules')
    application = createApiHandler(selected, undefined, createWebTransport({ authenticate }))
  }

  async function close(cleanup: {
    pool: Pool
    workspacePool: Pool
    cleanupRows: () => Promise<void>
    afterPools?: () => void
  }) {
    try {
      try {
        server.closeAllConnections()
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      } finally {
        await runtime.close()
      }
    } finally {
      try {
        await cleanup.cleanupRows()
      } finally {
        try {
          await Promise.all([cleanup.pool.end(), cleanup.workspacePool.end()])
        } finally {
          try {
            cleanup.afterPools?.()
            for (const module of framework) module.restore()
          } finally {
            for (const [key, value] of Object.entries(oldEnvironment)) {
              if (value === undefined) delete process.env[key]; else process.env[key] = value
            }
          }
        }
      }
    }
  }

  return { origin, mountRoutes, close }
}

type AuthForFixture = {
  $context: Promise<{
    password: { hash(value: string): Promise<string> }
    internalAdapter: { createAccount(data: { userId: string; accountId: string; providerId: string; password: string }): Promise<unknown> }
  }>
}

export async function signInFixtureUser(origin: string, pool: Pool, auth: AuthForFixture, userId: string) {
  const email = `${userId}@example.invalid`
  const password = randomBytes(32).toString('base64url')
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$1,$2,true,now(),now())', [userId, email])
  const authContext = await auth.$context
  await authContext.internalAdapter.createAccount({
    userId,
    accountId: userId,
    providerId: 'credential',
    password: await authContext.password.hash(password),
  })
  const response = await fetch(`${origin}${withBasePath('/api/auth/sign-in/email')}`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  assert.equal(response.status, 200, 'real HTTP email sign-in succeeds')
  const body = await response.json() as { token?: string; user?: { id: string } }
  assert.equal(body.user?.id, userId)
  assert.ok(body.token)
  const cookie = response.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
  return { token: body.token, cookie, userId }
}
