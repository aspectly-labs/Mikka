import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { inArray, sql } from 'drizzle-orm'
import { DAEMON_PROTOCOL_VERSION } from '@mikka/protocol/daemon'
import { normalizeRepository } from '@mikka/protocol/repository'
import { agentRuns } from '../../lib/db/schema'
import type { ApiKeyHarness, ApiKeyPreset } from '../../lib/model-api-key-providers'
import { cleanAllowedModels } from './allowed-model'
import { recordPushGrant } from './github-app-stub'
import { seedBoundBot, seedIssue, seedUser, seedWorkspace } from './workspace-admin-db'

type ListedModel = string | { id: string; capabilities: unknown }

const models = (listed: ListedModel[]) => async () => Response.json({
  data: listed.map(model => typeof model === 'string' ? { id: model } : model),
})

export async function seedLocalRunKey(pool: Pool, ownerId: string, provider: ApiKeyPreset, listed: ListedModel[]) {
  const { addApiKey } = await import('../../lib/model-api-keys')
  const env = { ...process.env, WORKSPACE_SECRETS_KEY: process.env.WORKSPACE_SECRETS_KEY ?? randomBytes(32).toString('hex') }
  return addApiKey(pool, ownerId, { provider, apiKey: `sk-${randomBytes(16).toString('hex')}` }, { env, fetch: models(listed) })
}

export async function seedNativeSubscription(pool: Pool, ownerId: string, workspaceId: string, agentId: string, harness: ApiKeyHarness, model: string) {
  const connection = randomUUID()
  const provider = harness === 'codex' ? 'codex' : 'claude'
  await pool.query(`INSERT INTO byos_connections (id,"ownerId","workspaceId",provider,state,epoch,"secretName","secretDigest","providerSubject")
    VALUES ($1,$2,$3,$4,'connected',1,$5,$6,'synthetic-subject')`, [connection, ownerId, workspaceId, provider, `synthetic-${connection}`, 'a'.repeat(64)])
  const binding = randomUUID()
  await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId")
    VALUES ($1,$2,$3,$4,$5,1,$6,$7)`, [binding, ownerId, workspaceId, agentId, connection, `${harness}_cli`, model])
  return { connection, binding }
}

/** One online laptop with both Agents. The suite owns workspace entitlements. */
export async function localRunFixture(pool: Pool, users: string[], repoPrefix: string) {
  const { hashDeviceToken } = await import('../../lib/device-link')

  const person = async (label: string) => {
    const id = await seedUser(pool, label)
    users.push(id)
    const { id: workspaceId } = await seedWorkspace(pool, id, [{ userId: id, role: 'admin' }])
    const botId = await seedBoundBot(pool, workspaceId, id)
    const remote = `https://github.com/mikka-ci/${repoPrefix}-${randomUUID()}.git`
    await recordPushGrant(pool, id, normalizeRepository(remote).key)

    const deviceId = randomUUID()
    const agents: Record<ApiKeyHarness, string> = { claude_code: randomUUID(), codex: randomUUID() }
    const harnesses = Object.keys(agents).map(harness => ({ harness, installed: true, toolApproval: true }))
    await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,enabled,"protocolVersion","lastSeenAt",harnesses,"sessionOpenedAt")
      VALUES ($1,$2,'Laptop','local',true,$3,now(),$4,now())`, [deviceId, id, DAEMON_PROTOCOL_VERSION, JSON.stringify(harnesses)])
    for (const [harness, agentId] of Object.entries(agents)) {
      await pool.query('INSERT INTO agents (id,"userId","deviceId",harness,name) VALUES ($1,$2,$3,$4,$5)',
        [agentId, id, deviceId, harness, `${harness}-${agentId.slice(0, 8)}`])
    }
    const token = `synthetic-${randomUUID()}`
    await pool.query('INSERT INTO device_tokens (id,"userId","tokenHash") VALUES ($1,$2,$3)', [randomUUID(), id, hashDeviceToken(token)])
    return { id, workspaceId, botId, remote, deviceId, agents, token }
  }

  // assign_issue_number allocates the owner's next number on insert.
  const task = (ownerId: string, workspaceId: string) => seedIssue(pool, ownerId, workspaceId)

  const subscribe = (p: { id: string; workspaceId: string; agents: { claude_code: string } }) =>
    seedNativeSubscription(pool, p.id, p.workspaceId, p.agents.claude_code, 'claude_code', 'subscription-model')
  const addKey = (ownerId: string, provider: ApiKeyPreset, listed: ListedModel[]) =>
    seedLocalRunKey(pool, ownerId, provider, listed)

  return { person, task, subscribe, models, addKey }
}

async function cleanDispatchRuns(pool: Pool, users: string[]) {
  await pool.query('DELETE FROM factory_tasks WHERE "userId" = ANY($1)', [users])
  await pool.query('DELETE FROM coordinator_events WHERE "userId" = ANY($1)', [users])
  await pool.query('DELETE FROM agents WHERE "userId" = ANY($1)', [users])
  await pool.query('DELETE FROM repository_settings WHERE "userId" = ANY($1)', [users])
}

export async function cleanLocalRunFixture(pool: Pool, users: string[]) {
  // Only API-key claims lack a run FK. Deleting agents cascades to runs and native claims.
  const db = drizzle(pool)
  const fixtureRuns = db.select({ id: agentRuns.id }).from(agentRuns).where(inArray(agentRuns.userId, users))
  await db.execute(sql`DELETE FROM model_api_key_runs WHERE "runId" IN ${fixtureRuns}`)
  await cleanDispatchRuns(pool, users)
  await pool.query('DELETE FROM bot_model_choices WHERE "ownerId" = ANY($1)', [users])
  await pool.query('DELETE FROM model_api_keys WHERE "ownerId" = ANY($1)', [users])
  await pool.query('DELETE FROM byos_bindings WHERE "ownerId" = ANY($1)', [users])
  await pool.query('DELETE FROM byos_connections WHERE "ownerId" = ANY($1)', [users])
  await pool.query('DELETE FROM device_tokens WHERE "userId" = ANY($1)', [users])
  await pool.query('DELETE FROM devices WHERE "ownerId" = ANY($1)', [users])
}

export async function cleanGitHubThreadDispatch(pool: Pool, users: string[]) {
  await cleanDispatchRuns(pool, users)
  await cleanAllowedModels(pool, users)
  await pool.query('DELETE FROM github_repository_installations WHERE "userId" = ANY($1)', [users])
  await pool.query('DELETE FROM account WHERE "userId" = ANY($1)', [users])
}
