import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { captureFixtureLiveEffects } from '../tests/support/live-runtime'
import type { PoolClient } from 'pg'
import { observeCommitEffects } from './db/commit-effects'

const scheduledAfter = captureFixtureLiveEffects()
import { type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns, devices } from './db/schema'
import { workspaceMembers, workspaces } from './db/workspace-schema'
import { organizationWorkspaces } from './db/governance-schema'
import { remoteKey } from '@mikka/protocol/repository'

// Exercise the actual infrastructure-retry writer with controlled persistence.
// No PostgreSQL, credentials, models or network calls are used.
const botId = '28700000-0000-4000-8000-000000000011'
const workspaceId = '28700000-0000-4000-8000-000000000012'
const repository = { remoteUrl: 'https://github.com/synthetic/fixture.git', repoPath: remoteKey('https://github.com/synthetic/fixture.git') }
const now = new Date('2026-11-06T00:00:00.000Z')
let observedAt = now.getTime()
let scenario: 'retry' | 'queued' = 'retry'
const lost = { id: '28700000-0000-4000-8000-000000000041', userId: 'synthetic-owner', botId, workspaceId,
  agentId: 'agent', deviceId: 'device', deviceRepoId: 'repository', issueId: 'issue',
  status: 'running', kind: 'implement', prompt: 'Already authorized task', baseBranch: 'main',
  attempt: 1, stopRequestedAt: null, leaseExpiresAt: new Date(0) }
let inserted: Record<string, unknown> | undefined
let transactions = 0
let workspaceTransactions = 0, resourceLocked = false, resourceReads = 0
let strandedReads = 0
const dialect = new PgDialect()
const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim()
function queryOf(statement: SQL) {
  const query = dialect.sqlToQuery(statement)
  return { ...query, sql: normalize(query.sql) }
}
const events: { botId?: string | null }[] = [], revoked: string[] = []
const client = { async query(command: string) {
  assert.ok(['BEGIN', 'COMMIT', 'ROLLBACK'].includes(command))
  return { command, rows: [] }
} } as unknown as PoolClient
observeCommitEffects(client)
const tx = {
  session: { client },
  execute: async () => { throw Error('Unexpected transactional SQL in legacy retry fixture') },
  update(table: unknown) { assert.equal(table, agentRuns); return { set() { return { where() { return { returning: async () => [{ ...lost, status: 'failed' }] } } } } } },
  insert(table: unknown) { assert.equal(table, agentRuns); return { values: async (value: Record<string, unknown>) => { inserted = value } } },
}
const database = {
  execute: async (statement: SQL) => {
    const query = queryOf(statement)
    assert.ok(resourceLocked, 'recovery reads hold the live resource lease')
    if (query.sql === 'select "environmentId" from bots where id=$1 and "workspaceId"=$2 and "ownerId"=$3 and "archivedAt" is null') {
      assert.deepEqual(query.params, [botId, workspaceId, lost.userId])
      return { rows: [{ environmentId: null }] }
    }
    assert.deepEqual(query.params, [lost.deviceId, lost.id, lost.userId, workspaceId])
    assert.match(query.sql, /from computer_run_bindings b join "devices" d/)
    return { rows: [] }
  },
  select(fields?: Record<string, unknown>) {
    let table: unknown, condition: SQL
    const selection = {
      from(value: unknown) { table = value; return selection }, where(value: SQL) { condition = value; return selection }, innerJoin(value: unknown) { assert.equal(value, devices); return selection },
      limit: async () => {
        const { params, sql: text } = queryOf(condition)
        if (table === agentRuns) {
          assert.ok(params.includes(lost.userId))
          if (!fields) return scenario === 'retry' ? [lost] : []
          assert.deepEqual(Object.keys(fields), ['run'], 'only the stranded retry projection is expected')
          // Stranded means the device has no open session (decision 2026-11-17-2215), decided in SQL.
          assert.ok(text.includes('"sessionOpenedAt" IS NOT NULL'), 'stranded retries are read from the device session')
          strandedReads++
          // The queued retry's device holds its session, so the database returns nothing stranded.
          return []
        }
        throw Error('An unbound source cannot select a replacement')
      },
    }
    return selection
  },
  transaction: async (fn: (transaction: typeof tx) => Promise<unknown>) => {
    assert.ok(resourceLocked && workspaceTransactions > 0, 'the retry APP write must remain inside the resource and membership lease')
    transactions++
    const scheduledBefore = scheduledAfter.length
    await client.query('BEGIN')
    try {
      const result = await fn(tx)
      assert.equal(scheduledAfter.length, scheduledBefore, 'retry effects stay behind COMMIT')
      await client.query('COMMIT')
      return result
    } catch (error) { await client.query('ROLLBACK'); throw error }
  },
}
mock.module(new URL('./db/index.ts', import.meta.url).href, { namedExports: { db: database, withDatabaseClient: () => { throw Error('Held-client work is outside the legacy retry fixture') }, pool: { query: async (statement: string, params: unknown[]) => {
  assert.ok(resourceLocked, 'source and assignment checks hold the resource lease')
  if (normalize(statement).includes('FROM factory_tasks t JOIN factory_attempts a')) {
    assert.deepEqual(params, [lost.id, lost.userId, workspaceId, lost.deviceId, false])
    return { rows: [] }
  }
  assert.equal(normalize(statement), 'SELECT repo."repoPath",repo."remoteUrl",device.kind,agent.harness FROM device_repos repo JOIN devices device ON device.id=repo."deviceId" AND device."ownerId"=repo."userId" JOIN agents agent ON agent.id=$4 AND agent."userId"=repo."userId" WHERE repo.id=$1 AND repo."userId"=$2 AND repo."deviceId"=$3 FOR SHARE OF repo,device,agent')
  resourceReads++
  assert.deepEqual(params, [lost.deviceRepoId, lost.userId, lost.deviceId, lost.agentId])
  return { rows: [{ ...repository, kind: 'local', harness: 'codex' }] }
} } } })
// Keep the actual Workspace and Project admission code. Only its persistence is
// synthetic; every SQL statement is checked and no unknown query is allowed.
const workspaceTx = {
  select() {
    let table: unknown, condition: SQL
    const selection = {
      from(value: unknown) { table = value; return selection },
      leftJoin(value: unknown) { assert.equal(value, organizationWorkspaces); return selection },
      where(value: SQL) { condition = value; return selection },
      for: async (lock: string) => {
        assert.equal(lock, 'share')
        assert.ok(workspaceTransactions > 0)
        const params = queryOf(condition).params
        if (table === workspaces) {
          assert.deepEqual(params, [workspaceId])
          return [{ id: workspaceId, kind: 'personal', ownerId: lost.userId }]
        }
        assert.equal(table, workspaceMembers)
        assert.deepEqual(params, [workspaceId, lost.userId, 'active'])
        return [{ id: lost.userId, organizationId: null }]
      },
    }
    return selection
  },
  execute: async (statement: SQL) => {
    const query = queryOf(statement)
    assert.ok(workspaceTransactions > 0)
    if (query.sql === "select pg_advisory_xact_lock_shared(hashtextextended('mikka-team-relations',0))") {
      assert.deepEqual(query.params, []); return { rows: [] }
    }
    if (query.sql === 'select pg_advisory_xact_lock_shared(hashtextextended($1,0))') {
      assert.deepEqual(query.params, ['project-resources:' + workspaceId])
      resourceLocked = true; return { rows: [] }
    }
    assert.ok(resourceLocked)
    if (query.sql === 'select mode,"repositoryKeys",revision from workspace_repository_policies where "workspaceId"=$1') {
      assert.deepEqual(query.params, [workspaceId]); return { rows: [] }
    }
    if (query.sql === 'select (select "environmentId" from workspace_task_environments where "issueId"=$1 and "workspaceId"=$2) as "environmentId", (select "baseBranch" from workspace_task_legacy_repository_branches where "workspaceId"=$3 and "issueId"=$4 and "repositoryKey"=$5) as "legacyBranch"') {
      assert.deepEqual(query.params, [lost.issueId, workspaceId, workspaceId, lost.issueId, repository.repoPath])
      return { rows: [{ environmentId: null, legacyBranch: null }] }
    }
    assert.equal(query.sql, 'select p.id,p.revision,p."archivedAt" from workspace_project_tasks t join workspace_projects p on p.id=t."projectId" and p."workspaceId"=t."workspaceId" where t."issueId"=$1 and t."workspaceId"=$2')
    assert.deepEqual(query.params, [lost.issueId, workspaceId]); return { rows: [] }
  },
}
mock.module(new URL('./workspace-db.ts', import.meta.url).href, { namedExports: {
  workspaceDb: { transaction: async (work: (transaction: typeof workspaceTx) => Promise<unknown>) => {
    const priorLock = resourceLocked
    workspaceTransactions++
    try { return await work(workspaceTx) } finally { workspaceTransactions--; resourceLocked = priorLock }
  } },
  workspacePool: { query: () => { throw Error('Unexpected raw workspace query in legacy retry fixture') } },
} })
mock.module(new URL('./coordinator-event-store.ts', import.meta.url).href, { namedExports: {
  recordCoordinatorEvent: async (_tx: unknown, event: { botId?: string | null }) => { events.push(event) },
} })
mock.module(new URL('./coordinator/wake.ts', import.meta.url).href, { namedExports: { wakeCoordinator: () => { throw Error('Unexpected wake') } } })
mock.module(new URL('./mcp/worker.ts', import.meta.url).href, { namedExports: { revokeRunTokens: async (id: string) => { revoked.push(id) } } })
mock.module(new URL('./rule-dispatch.ts', import.meta.url).href, { namedExports: { machineUnavailableCard: async () => ({}) } })
// The writer must schedule its exact committed source for downstream cleanup;
// recording storage and Factory reconciliation have separate persistence tests.
const stopRecordings = mock.fn((ids: string[]) => {
  assert.deepEqual(ids, [lost.id]); assert.equal(inserted, undefined); assert.deepEqual(revoked, [lost.id])
})
const afterEnded = mock.fn(async (userId: string, runId: string) => {
  assert.deepEqual([userId, runId], [lost.userId, lost.id]); assert.equal(inserted, undefined)
  assert.deepEqual(revoked, [lost.id]); assert.equal(stopRecordings.mock.callCount(), 1)
  return 0
})
mock.module(new URL('./captures/run-end.ts', import.meta.url).href, { namedExports: { stopRecordingsAfter: stopRecordings } })
mock.module(new URL('./run-completion-effects.ts', import.meta.url).href, { namedExports: { afterRunEnded: afterEnded } })
// This fixture covers the legacy private-mailbox writer. Admitted repository
// recovery has real database coverage and must never run for this legacy row.
const readmit = mock.fn(async () => { throw Error('Unexpected repository admission for legacy mailbox retry') })
mock.module(new URL('./run-repository-retry.ts', import.meta.url).href, { namedExports: { readmitLostLocalRun: readmit } })
const recoveryHandoff = mock.fn(async (_pool: unknown, identity: unknown, prompt: string) => {
  assert.equal(identity, lost)
  return { prompt, briefing: '' }
})
mock.module(new URL('./factory/handoff.ts', import.meta.url).href, { namedExports: { factoryRecoveryHandoff: recoveryHandoff } })

test('unbound private Bot run is settled without authorizing a device retry', async t => {
  t.mock.method(Date, 'now', () => observedAt)
  const { reclaimLostRuns } = await import('./run-leases')
  await reclaimLostRuns(lost.userId, now)
  assert.equal(transactions, 1)
  assert.equal(inserted, undefined)
  assert.equal(recoveryHandoff.mock.callCount(), 0)
  assert.equal(readmit.mock.callCount(), 0)
  assert.deepEqual(revoked, [lost.id])
  assert.equal(events[0].botId, botId)
  assert.equal(afterEnded.mock.callCount(), 1)
  assert.equal(resourceReads, 1, 'no replacement repository is prepared')
  assert.equal(resourceLocked, false)
  assert.equal(workspaceTransactions, 0)
})

test('a queued retry whose device holds its session is neither moved nor finalized', async t => {
  scenario = 'queued'
  observedAt = now.getTime()
  transactions = 0
  inserted = undefined
  events.length = 0
  revoked.length = 0
  stopRecordings.mock.resetCalls()
  afterEnded.mock.resetCalls()
  t.mock.method(Date, 'now', () => observedAt)
  const { reclaimLostRuns } = await import('./run-leases')
  await reclaimLostRuns(lost.userId, now)
  assert.ok(strandedReads > 0, 'the stranded read ran')
  assert.equal(transactions, 0)
  assert.equal(inserted, undefined)
  assert.deepEqual(events, [])
  assert.deepEqual(revoked, [])
  assert.equal(stopRecordings.mock.callCount(), 0)
  assert.equal(afterEnded.mock.callCount(), 0)
})
