import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { afterCommit } from '../../lib/db/commit-effects'
import type { TestContext } from 'node:test'
import { seedAgent, seedBoundBot, seedWorkRun } from './workspace-admin-db'

/** Real grants, frozen workers and run tokens for the public mailbox entries. */
export async function mailboxChat(pool: Pool, userId: string, workspaceId: string, botId?: string | null) {
  const { agentKitDefaults, agentKitStore } = await import('../../lib/agent-kit/service')
  const { personalConversationMailbox } = await import('../../lib/personal-mailbox-runtime')
  if (botId === undefined) botId = await seedBoundBot(pool, workspaceId, userId)
  const scope = { ownerId: userId, botId, workspaceId: botId ? workspaceId : null }
  const begin = () => agentKitStore.beginExecution(scope, randomUUID(), 'Mailbox fixture', { harness: 'ai_sdk', model: 'fixture' }, agentKitDefaults())
  await pool.query(`insert into coordinator_events (id,"userId","botId",kind,"dedupeKey",payload,tier,"deliveredAt")
    values (gen_random_uuid(),$1,$2,'user_message',$3,'{}','result',clock_timestamp())`, [userId, botId, randomUUID()])
  const execution = await begin()
  const call = (input: unknown, native?: import('../../lib/personal-mailbox-fence').PersonalNativeScope) =>
    personalConversationMailbox(userId, scope.botId, input, native, execution.id)
  return { call, userId, workspaceId, botId, scope, execution, begin }
}

export async function mailboxWorker(t: TestContext, pool: Pool, chat: Awaited<ReturnType<typeof mailboxChat>>,
  input: Partial<Parameters<typeof seedWorkRun>[1]> = {}) {
  const { freezeWorkerDefinition } = await import('../../lib/agent-kit/worker')
  const { freezeExecutionIdentity } = await import('../../lib/execution-identity')
  const { issueRunToken, revokeRunTokens } = await import('../../lib/mcp/worker')
  const { personalWorkerMailbox } = await import('../../lib/personal-mailbox-runtime')
  const { workspacePool } = await import('../../lib/workspace-db')
  const { WORKSPACE_ID } = await import('../../lib/device-link')
  const { userId, botId, workspaceId, execution } = chat
  const deviceId = randomUUID(), agentId = input.agentId ?? await seedAgent(pool, userId)
  await pool.query(`insert into devices (id,name,"ownerId",kind,enabled) values ($1,'local',$2,'local',true)`, [deviceId, userId])
  const definition = freezeWorkerDefinition({ harness: 'codex', instructions: 'Fixture', prompt: 'Fixture', parent: execution.snapshot,
    executionId: execution.id, mailboxEnabled: true, mailboxScope: { botId, workspaceId: botId ? workspaceId : WORKSPACE_ID }, pinnedDeviceId: deviceId })
  const executionIdentity = await freezeExecutionIdentity(pool, { userId, botId, deviceId, agentDefinition: definition }, workspacePool, workspaceId)
  const runId = await seedWorkRun(pool, { userId, agentId, workspaceId, botId, deviceId, status: 'running',
    leaseExpiresAt: new Date(Date.now() + 600_000), agentDefinition: { ...definition, executionIdentity }, ...input })
  const { token } = await issueRunToken({ id: runId, userId })
  t.after(() => revokeRunTokens(runId))
  return { runId, agentId, token, deviceId, call: (request: unknown, signal?: AbortSignal) => personalWorkerMailbox(userId, runId, request, token, signal) }
}

/** Interrupt the actual mailbox transaction at COMMIT, once. Either abort
 * PostgreSQL instead of sending COMMIT, or lose WS as the positive ACK arrives. */
export async function interruptMailboxCommit(outcome: 'committed' | 'unconfirmed') {
  const { pool } = await import('../../lib/db')
  const { workspacePool } = await import('../../lib/workspace-db')
  let app: PoolClient
  const capture = (client: PoolClient) => { app = client }
  pool.on('acquire', capture)
  workspacePool.once('acquire', lease => {
    pool.off('acquire', capture)
    if (outcome === 'committed') {
      afterCommit(app, 'lose-lease', () => { lease.emit('error', Error('Lost membership witness')) })
      return
    }
    const query = app.query
    app.query = ((...args: unknown[]) => {
      if (args[0] !== 'COMMIT') return Reflect.apply(query, app, args)
      app.query = query
      return app.query('ROLLBACK').then(() => { throw Error('Missing COMMIT response') })
    }) as PoolClient['query']
  })
}
