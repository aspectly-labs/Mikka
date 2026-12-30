import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { TestContext } from 'node:test'
import type { Pool } from 'pg'
import { connectGitHub, githubAppStub, recordPushGrant } from '../support/github-app-stub'

type Scope = { ownerId: string; workspaceId: string; botId: string; surface: 'web' }

export async function hostedWorkerRepo(t: TestContext, pool: Pool, ownerId: string, repoId: string) {
  const { auth } = await import('../../lib/auth')
  // The activity fixture stubs session loading. Keep its OAuth context local to this test.
  Object.assign(auth, { $context: Promise.resolve({ options: { account: { encryptOAuthTokens: true } }, secretConfig: randomUUID() }) })
  t.after(() => { Reflect.deleteProperty(auth, '$context') })
  const repo = `mikka-ci/factory-${repoId}`
  const github = githubAppStub()
  t.after(() => github.restore())
  github.install(repo, { contents: 'write', pull_requests: 'write' })
  github.allowWriter(repo, '90123')
  await connectGitHub(github, ownerId, '90123', [repo])
  await recordPushGrant(pool, ownerId, `v2/github.com/${repo}`)
  return repo
}

export async function scheduledWorkerRequest(pool: Pool, scope: Scope, deviceId: string) {
  const { ownerId, workspaceId, botId } = scope
  const { automationSeams } = await import('../../lib/schedules/runtime')
  const { markEventAccepted } = await import('../../lib/eve/submission')
  const { writeTransaction } = await import('../../lib/operations/write-transaction')
  const task = { kind: 'dispatch_task', botId, agent: 'claude_code', prompt: 'Run the weekly check.',
    destination: { kind: 'device', deviceId } } as const
  const run = { model: { id: 'unavailable-automation-default', effort: 'high' } } as const
  const scheduleId = randomUUID(), occurrenceId = randomUUID(), definition = { task, ...run }
  await writeTransaction(pool, tx => automationSeams.check!(tx, ownerId, workspaceId, task))
  const receipt = await automationSeams.dispatch!({ ownerId, workspaceId, scheduleId, occurrenceId, task, run })
  const { eventId } = receipt
  assert.ok(eventId)
  await pool.query(`INSERT INTO user_schedules(id,owner_id,workspace_id,bot_id,source_event_id,request_id,definition,request_definition,status)
    VALUES($1,$2,$3,$4,$5,($1::uuid)::text,$6,$6,'active')`, [scheduleId, ownerId, workspaceId, botId, eventId, definition])
  await pool.query(`INSERT INTO schedule_occurrences(id,schedule_id,version,due_at,definition,status,execution_decision,operation_id,attempts,
    next_retry_at,finished_at,result) VALUES($1,$2,1,now(),$3,'succeeded','execute',$4,1,now(),now(),$5)`,
  [occurrenceId, scheduleId, definition, randomUUID(), receipt])
  await markEventAccepted(scope, eventId)
  return { eventId, issueId: receipt.id }
}
export async function addClaudeWorker(pool: Pool, scope: Scope, deviceId: string) {
  const { ownerId, workspaceId } = scope
  const agentId = randomUUID(), connection = randomUUID(), model = 'claude-sonnet-4-6'
  const catalogue = { revision: '1', models: [model], effortSupport: { [model]: ['high'] } }
  const quota = { vendor: 'claude_code', source: 'official', status: 'ok', plan: null,
    observedAt: new Date().toISOString(), windows: [{ kind: 'five_hour', used: .1, resetsAt: null }] }
  await pool.query(`INSERT INTO byos_connections (id,"ownerId","workspaceId",provider,state,epoch,"secretName","secretDigest","providerSubject","modelCatalog",quota)
    VALUES ($1,$2,$3,'claude','connected',1,$4,$5,'fixture-subject',$6,$7)`,
  [connection, ownerId, workspaceId, `fixture-${connection}`, 'b'.repeat(64), catalogue, quota])
  await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId")
    VALUES ($1,$2,$3,'catalogue',$4,1,'claude_cpa',$5)`, [randomUUID(), ownerId, workspaceId, connection, model])
  await pool.query(`UPDATE devices SET harnesses=harnesses||$2::jsonb WHERE id=$1`, [deviceId, JSON.stringify([
    { harness: 'claude_code', installed: true, subscriptionBroker: true, toolApproval: true, modelSlots: [{ slot: model, model, name: model }] },
  ])])
  await pool.query(`INSERT INTO agents (id,"userId",name,harness,"deviceId") VALUES ($1,$2,'Claude planner','claude_code',$3)`,
    [agentId, ownerId, deviceId])
  return { agentId, model, connection }
}
