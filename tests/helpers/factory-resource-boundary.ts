import { and, eq, inArray } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { issues } from '../../lib/db/schema'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { DAEMON_PROTOCOL_VERSION } from '@mikka/protocol/daemon'
import { REPO_ORIGIN_HEADER, RUN_INPUT_CONTEXT_HEADER, RUN_CREDENTIALS_HEADER, DEVICE_SESSION_HEADER, DEVICE_SESSION_VERSION, MIN_DAEMON_VERSION, MODEL_CREDENTIAL_HEADER, MODEL_GATEWAY_LOOPBACK_HEADER } from '@mikka/protocol/device'
import { remoteKey } from '@mikka/protocol/repository'
import { CLIENT_VERSION_HEADER, HOSTED_API_HEADERS } from '@mikka/protocol/version'
import { ALLOWED_MODEL, codexWithModel, seedAllowedModel } from '../support/allowed-model'
import { seedWorkerAssignments } from '../support/worker-routing'
import { assertE2eTarget } from './e2e-target.mjs'
import { seedFixtureWorkspace } from './task-workspace'
import type { Pool } from 'pg'
import type { createFactoryDispatch } from '../../lib/factory/dispatch'
import type { createFactoryReconciler } from '../../lib/factory/reconcile'
import type { FactoryWorkspaceBoundary } from '../../lib/factory/background-workspace'

/** Component fixtures still use the actual host's persisted tenant and resource
 * lease. Never manufacture an admission result or acquire WS after APP BEGIN. */
export const factoryResourceWorkspace = (pool: Pick<Pool, 'query'>): FactoryWorkspaceBoundary =>
  async (userId, taskId, work, existing) => {
    const { withFactoryBackgroundWorkspace } = await import('../../lib/factory/background-workspace')
    return withFactoryBackgroundWorkspace(pool, userId, { kind: 'task', id: taskId }, work, existing)
  }

export function resourceBoundFactoryDispatch(pool: Pick<Pool, 'query'>, dispatch: ReturnType<typeof createFactoryDispatch>): ReturnType<typeof createFactoryDispatch> {
  return async (...args) => {
    const { factoryBackgroundReference } = await import('../../lib/factory/background-workspace')
    return factoryResourceWorkspace(pool)(args[0], factoryBackgroundReference(args[1], 'taskId'), () => dispatch(...args), args[2])
  }
}

export const resourceBoundDispatchConstructor = (create: typeof createFactoryDispatch): typeof createFactoryDispatch =>
  (...args) => resourceBoundFactoryDispatch(args[0], create(...args))

export const resourceBoundReconcilerConstructor = (create: typeof createFactoryReconciler): typeof createFactoryReconciler =>
  (pool, store, questions, consumers, botId, automatic, boundary) =>
    create(pool, store, questions, consumers, botId, automatic, boundary ?? factoryResourceWorkspace(pool))

export async function authorizeFactoryDevice(pool: Pool, userId: string, workspaceId: string, deviceId: string, agentId?: string) {
  const { connectionId } = await seedAllowedModel(pool, userId, { workspaceId, deviceIds: [deviceId] })
  if (agentId) await seedWorkerAssignments(pool, { ownerId: userId, workspaceId }, {
    place: 'device', deviceId, agentId, harness: 'codex', model: ALLOWED_MODEL,
    source: { kind: 'subscription', connectionId },
  })
  await allowPush(pool, workspaceId)
}

async function allowPush(pool: Pool, workspaceId: string) {
  await pool.query(`INSERT INTO workspace_computer_policies ("workspaceId",permission,cli_run_policy)
    VALUES ($1,'allow','{"permissions":{"git_push":"allow"}}')
    ON CONFLICT ("workspaceId") DO UPDATE SET cli_run_policy=excluded.cli_run_policy`, [workspaceId])
}

export async function seedFactoryDevice(pool: Pool, userId: string, workspaceId: string, options: { configureWorkers?: boolean } = {}) {
  const device = await insertDevice(pool, userId, workspaceId)
  await authorizeFactoryDevice(pool, userId, workspaceId, device.deviceId, options.configureWorkers ? device.agentId : undefined)
  return device
}

async function insertDevice(pool: Pool, userId: string, workspaceId: string) {
  const deviceId = randomUUID(), agentId = randomUUID(), repoId = randomUUID()
  const remoteUrl = `https://github.com/mikka-ci/factory-${repoId}.git`
  await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,"protocolVersion","sessionOpenedAt","lastSeenAt",harnesses)
    VALUES ($1,$2,'Factory HTTP fixture','local',$3,now(),now(),$4)`, [deviceId, userId, DAEMON_PROTOCOL_VERSION, JSON.stringify(codexWithModel)])
  await pool.query(`INSERT INTO agents (id,"userId",name,harness,"deviceId")
    VALUES ($1,$2,$4,'codex',$3)`, [agentId, userId, deviceId, `codex ${deviceId}`])
  await pool.query(`INSERT INTO device_repos (id,"deviceId","userId","repoPath","remoteUrl","verifyCommand")
    VALUES ($1,$2,$3,$4,$5,'node acceptance.mjs')`, [repoId, deviceId, userId, remoteKey(remoteUrl), remoteUrl])
  return { deviceId, agentId, repoId, workspaceId, remoteUrl }
}

export async function factoryHttpRuntime(t: TestContext) {
  assertE2eTarget(process.env.E2E_DATABASE_URL)
  for (const name of ['MIKKA_DATABASE_URL', 'DATABASE_URL']) assert.equal(process.env[name], process.env.E2E_DATABASE_URL, `${name} must match E2E_DATABASE_URL`)
  if (process.env.ORVILO_DATABASE_URL) assert.equal(process.env.ORVILO_DATABASE_URL, process.env.E2E_DATABASE_URL)
  const { hostname, origin, protocol } = new URL(process.env.BETTER_AUTH_URL!)
  assert.equal(protocol, 'http:')
  assert(['localhost', '127.0.0.1', '[::1]'].includes(hostname))
  assert.equal(new URL(process.env.E2E_DATABASE_URL!).hostname, '127.0.0.1')
  assert.equal(process.env.MIKKA_FACTORY_ROUTING_ENABLED, '1')
  assert.equal(process.env.MIKKA_FACTORY_LIFECYCLE_ENABLED, '1')
  const { ownLiveRuntime } = await import('../support/live-runtime')
  await ownLiveRuntime(t)
  const { pool } = await import('../../lib/db')
  const { workspacePool } = await import('../../lib/workspace-db')
  t.after(async () => { await Promise.all([pool.end(), workspacePool.end()]) })
  const { factoryStore: store, dispatchFactoryRun: dispatcher, factoryQuestions: questions } = await import('../../lib/factory/server')
  const requests: { clientRequestId: string; method: string; path: string; status: number; at: string }[] = []
  function client() {
    const cookies = new Map<string, string>()
    const ip = `198.18.${randomBytes(1)[0]}.${1 + (randomBytes(1)[0] % 254)}`
    return async (path: string, method = 'GET', body?: unknown, extra: Record<string, string> = {}) => {
      const clientRequestId = randomUUID()
      const options: RequestInit = {
        method,
        headers: {
          'x-forwarded-for': ip, 'x-request-id': clientRequestId,
          ...(cookies.size ? { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json', origin } : {}),
          ...extra,
        },
      }
      if (body !== undefined) options.body = JSON.stringify(body)
      const response = await fetch(`${origin}/mikka${path}`, options)
      for (const line of response.headers.getSetCookie()) {
        const pair = line.split(';', 1)[0], split = pair.indexOf('=')
        cookies.set(pair.slice(0, split), pair.slice(split + 1))
      }
      requests.push({ clientRequestId, method, path, status: response.status, at: new Date().toISOString() })
      const text = await response.text()
      return { status: response.status, body: text && response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null, headers: response.headers }
    }
  }
  return { pool, store, dispatcher, questions, origin, requests, client }
}

export async function factoryClaimFixture(t: TestContext) {
  const { pool, store, dispatcher, origin } = await factoryHttpRuntime(t)
  const email = `factory-${randomUUID()}@example.invalid`
  const response = await fetch(`${origin}/mikka/api/auth/sign-up/email`, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, redirect: 'error',
    body: JSON.stringify({ email, password: randomBytes(32).toString('base64url'), name: 'Factory fixture' }),
  })
  assert(response.ok, `Factory owner registration: ${response.status}`)
  const userId: string = (await response.json()).user.id
  assert.equal((await pool.query('SELECT 1 FROM "user" WHERE id=$1 AND email=$2', [userId, email])).rowCount, 1)
  const { issueDeviceToken } = await import('../../lib/device-link')
  const workspaceId = await seedFixtureWorkspace(pool, userId)
  const device = await insertDevice(pool, userId, workspaceId)
  await allowPush(pool, workspaceId)
  // A claim issues a real gateway grant. Only the synthetic key's model listing is supplied locally.
  const { addApiKey } = await import('../../lib/model-api-keys')
  const key = await addApiKey(pool, userId, { provider: 'openai', apiKey: `sk-${randomBytes(16).toString('hex')}` }, {
    fetch: async () => Response.json({ data: [{ id: ALLOWED_MODEL }] }),
  })
  const { changeOrder } = await import('../../lib/model-order')
  const scope = { ownerId: userId, workspaceId }
  await changeOrder(pool, scope, { kind: 'location', location: 'local' })
  await changeOrder(pool, scope, { kind: 'add', entries: [{ harness: 'codex', model: ALLOWED_MODEL, source: { kind: 'api_key', keyId: key.id } }] })
  await seedWorkerAssignments(pool, scope, {
    place: 'device', deviceId: device.deviceId, agentId: device.agentId, harness: 'codex', model: ALLOWED_MODEL,
    source: { kind: 'api_key', keyId: key.id },
  })
  const token = await issueDeviceToken(userId)
  const headers = {
    ...HOSTED_API_HEADERS,
    [CLIENT_VERSION_HEADER]: MIN_DAEMON_VERSION,
    [DEVICE_SESSION_HEADER]: String(DEVICE_SESSION_VERSION),
    [REPO_ORIGIN_HEADER]: '1',
    [RUN_CREDENTIALS_HEADER]: '1',
    [RUN_INPUT_CONTEXT_HEADER]: '1',
    [MODEL_CREDENTIAL_HEADER]: '1',
    [MODEL_GATEWAY_LOOPBACK_HEADER]: '1',
  }
  const deviceHeaders = { ...headers, authorization: `Bearer ${token}` }
  const issueIds: string[] = []
  const db = drizzle(pool)
  const createIssue = async () => {
    const issueId = randomUUID(), sourceEventId = randomUUID()
    issueIds.push(issueId)
    await db.insert(issues).values({
      id: issueId, userId, workspaceId, ownershipState: 'bound', scope: 'workspace',
      title: 'Factory HTTP fixture', status: 'todo', priority: 'normal',
      content: { type: 'doc', attrs: { mikka: { number: issueIds.length } } },
    })
    await pool.query(`INSERT INTO coordinator_events (id,"userId","issueId",kind,"dedupeKey",payload,"deliveredAt")
      VALUES ($1,$2,$3,'user_message',$4,'{"text":"Factory HTTP fixture"}',now())`,
    [sourceEventId, userId, issueId, `claim:${sourceEventId}`])
    return { issueId, sourceEventId }
  }
  const cleanup = async () => {
    await db.delete(issues).where(and(eq(issues.userId, userId), eq(issues.workspaceId, workspaceId), inArray(issues.id, issueIds)))
    await pool.query('DELETE FROM model_api_keys WHERE id=$1 AND "ownerId"=$2', [key.id, userId])
    await pool.query('DELETE FROM agents WHERE id=$1', [device.agentId])
    await pool.query('DELETE FROM device_tokens WHERE "userId"=$1', [userId])
    await pool.query('DELETE FROM devices WHERE id=$1', [device.deviceId])
    await pool.query('DELETE FROM coordinator_events WHERE "userId"=$1', [userId])
  }
  return { ...device, pool, userId, store, dispatcher, createIssue, headers, deviceHeaders, origin, cleanup }
}
