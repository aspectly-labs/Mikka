import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { promisify } from 'node:util'
import { remoteKey } from '@mikka/protocol/repository'
import { dispatchInput } from '../lib/run-dispatch'
import { builtinGateway } from '../lib/builtin-gateway/runtime'
import { disposableDatabase } from './helpers/e2e-target.mjs'
import { seedFactoryDevice } from './helpers/factory-resource-boundary'
import { seedFixtureWorkspace } from './helpers/task-workspace'
import { ALLOWED_MODEL } from './support/allowed-model'
import { isolateCoordinatorWakes } from './support/coordinator-wake'

const run = promisify(execFile)
const connection = process.env.E2E_DATABASE_URL
const enabled = disposableDatabase()
if (connection && (!enabled || process.env.MIKKA_DATABASE_URL !== connection || process.env.DATABASE_URL !== connection))
  throw new Error('Run dispatch DB tests require matching loopback *_e2e URLs')
if (process.env.REQUIRE_DB === '1' && !enabled) throw new Error('Run dispatch DB tests cannot skip in required CI')

test('dispatch keys and closed task Profile references are validated at the boundary', () => {
  const input = { issueId: randomUUID(), agentId: randomUUID(), deviceRepoId: randomUUID() }
  assert.equal(dispatchInput.safeParse(input).success, true)
  for (const requestKey of ['', '   ', 'k'.repeat(201)]) assert.equal(dispatchInput.safeParse({ ...input, requestKey }).success, false)
  assert.deepEqual(dispatchInput.parse({ ...input, requestKey: ' work-1 ', note: ' hello ' }), { ...input, requestKey: 'work-1', note: 'hello' })
  for (const profileId of ['default', randomUUID()]) assert.equal(dispatchInput.parse({ ...input, profileId }).profileId, profileId)
  for (const profileId of ['Default', 'auto', 'legacy', ' default', 'not-a-profile']) assert.equal(dispatchInput.safeParse({ ...input, profileId }).success, false)
  assert.equal('defaultOnly' in dispatchInput.parse({ ...input, defaultOnly: true }), false)
})

test('real Postgres queueRun admission, concurrency, replay, ownership and rollback', { skip: !enabled, timeout: 60_000 }, async t => {
  const priorByos = process.env.MIKKA_BYOS_ENABLED
  process.env.MIKKA_BYOS_ENABLED = '1'
  t.after(() => { if (priorByos === undefined) delete process.env.MIKKA_BYOS_ENABLED; else process.env.MIKKA_BYOS_ENABLED = priorByos })
  const coordinator = await isolateCoordinatorWakes(t)
  const [{ pool }, { workspacePool }, { queueRun }, { acceptLocalRun }, { withProjectResourceLease }, { recordPushGrant }] = await Promise.all([
    import('../lib/db'), import('../lib/workspace-db'), import('../lib/agent-runs'),
    import('../lib/run-admission-store'), import('../lib/project-resources/store'), import('./support/github-app-stub'),
  ])
  const users: string[] = []
  async function fixture() {
    const userId = `run-dispatch-${randomUUID()}`, issueId = randomUUID()
    await pool.query('INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES ($1,$1,$2,true,now(),now())', [userId, `${userId}@example.invalid`])
    await pool.query('INSERT INTO issue_prefixes ("userId",prefix) VALUES ($1,\'RDSP\')', [userId])
    const workspaceId = await seedFixtureWorkspace(pool, userId)
    const device = await seedFactoryDevice(pool, userId, workspaceId)
    await pool.query('INSERT INTO issues (id,"userId","workspaceId","ownershipState",title,content,status,priority,scope,"linearSyncPolicy","linearSyncBlocked") VALUES ($1,$2,$3,\'bound\',\'Dispatch task\',\'{"type":"doc","attrs":{"mikka":{"number":1}},"content":[]}\',\'todo\',\'normal\',\'workspace\',\'disabled\',true)', [issueId, userId, workspaceId])
    await recordPushGrant(pool, userId, remoteKey(device.remoteUrl))
    users.push(userId)
    return { userId, issueId, ...device }
  }
  const publicInput = (f: Awaited<ReturnType<typeof fixture>>, requestKey?: string) => ({ issueId: f.issueId, agentId: f.agentId, repo: f.remoteUrl, requestKey, model: ALLOWED_MODEL })
  const runCount = async (f: Awaited<ReturnType<typeof fixture>>) => (await pool.query('SELECT count(*)::int AS n FROM agent_runs WHERE "userId"=$1 AND "issueId"=$2', [f.userId, f.issueId])).rows[0].n
  try {
    await t.test('ten mixed keyed and unkeyed requests admit only one live run', async () => {
      const f = await fixture()
      const rejected = (await Promise.allSettled(Array.from({ length: 10 }, (_, i) => queueRun(f.userId, publicInput(f, i % 2 ? randomUUID() : undefined))))).filter(r => r.status === 'rejected')
      assert.equal(rejected.length, 9)
      for (const r of rejected) assert.equal(r.reason.code, 'runAlreadyActive')
      assert.equal(await runCount(f), 1)
    })
    await t.test('live states block unkeyed dispatch until terminal or deleted before pickup', async () => {
      const f = await fixture(), input = publicInput(f), first = await queueRun(f.userId, input)
      for (const status of ['queued', 'preparing', 'running', 'paused', 'waiting_input', 'finishing']) {
        await pool.query('UPDATE agent_runs SET status=$2 WHERE id=$1', [first.runId, status])
        await assert.rejects(queueRun(f.userId, input), { code: 'runAlreadyActive' })
      }
      await pool.query("UPDATE agent_runs SET status='cancelled' WHERE id=$1", [first.runId])
      const replacement = await queueRun(f.userId, input)
      assert.notEqual(replacement.runId, first.runId)
      await pool.query(`UPDATE agent_runs SET status='running',"deletedAt"=now() WHERE id=$1`, [replacement.runId])
      await assert.rejects(queueRun(f.userId, input), { code: 'runAlreadyActive' })
      await pool.query("UPDATE agent_runs SET status='queued' WHERE id=$1", [replacement.runId])
      assert.notEqual((await queueRun(f.userId, input)).runId, replacement.runId)
    })
    await t.test('one owner key binds task, agent, repository and note, independently of other owners', async () => {
      const f = await fixture(), other = await fixture(), key = randomUUID(), input = publicInput(f, key)
      assert.notEqual((await queueRun(f.userId, input)).runId, (await queueRun(other.userId, publicInput(other, key))).runId)
      assert.deepEqual(new Set((await pool.query('SELECT "userId" FROM agent_runs WHERE "dispatchKey"=$1', [key])).rows.map(r => r.userId)), new Set([f.userId, other.userId]))
      const issueId = randomUUID(), agentId = randomUUID()
      await pool.query(`INSERT INTO issues (id,"userId","workspaceId","ownershipState",title,content,status,priority,scope) VALUES ($1,$2,$3,'bound','Other','{}','todo','normal','workspace')`, [issueId, f.userId, f.workspaceId])
      await pool.query(`INSERT INTO agents (id,"userId","deviceId",harness,name) VALUES ($1,$2,$3,'codex','Other')`, [agentId, f.userId, f.deviceId])
      for (const changed of [{ issueId }, { agentId }, { repo: other.remoteUrl }, { note: 'Different work' }])
        await assert.rejects(queueRun(f.userId, { ...input, ...changed }), { code: 'runDispatchKeyConflict' })
    })
    await t.test('ten same-key requests preserve the first origin and replay a completed run after restart', async () => {
      const f = await fixture(), input = publicInput(f, randomUUID()), originRef = { kind: 'slack' as const, teamId: 'T1', channelId: 'C1', threadTs: '1.1' }
      const results = await Promise.all(Array.from({ length: 10 }, () => queueRun(f.userId, input, null, undefined, undefined, { origin: 'slack', originRef })))
      const { runId } = results[0]
      assert.equal(new Set(results.map(r => r.runId)).size, 1)
      assert.equal(results.filter(r => r.replayed === false).length, 1)
      await pool.query("UPDATE agent_runs SET status='succeeded' WHERE id=$1", [runId])
      await pool.query("UPDATE issues SET title='Later issue text' WHERE id=$1", [f.issueId])
      const script = `import { queueRun } from './lib/agent-runs.ts'; import { pool } from './lib/db/index.ts'; import { workspacePool } from './lib/workspace-db.ts'; const { userId, input } = JSON.parse(process.env.DISPATCH_TEST_DATA); try { console.log('RESULT:' + JSON.stringify(await queueRun(userId, input, null, undefined, undefined, { origin: 'telegram', originRef: { kind: 'telegram', chatId: '9', messageId: 1 } }))) } finally { await Promise.all([pool.end(), workspacePool.end()]) }`
      const { stdout } = await run(process.execPath, ['--import', './tests/support/server-only.mjs', '--import', 'tsx', '--input-type=module', '-e', script], { timeout: 30_000, env: { ...process.env, DISPATCH_TEST_DATA: JSON.stringify({ userId: f.userId, input }) } })
      assert.deepEqual(JSON.parse(stdout.split(/\r?\n/).find(l => l.startsWith('RESULT:'))!.slice(7)), { runId, status: 'succeeded', replayed: true })
      assert.deepEqual((await pool.query('SELECT origin,"originRef" FROM agent_runs WHERE id=$1', [runId])).rows[0], { origin: 'slack', originRef })
      assert.notEqual((await queueRun(f.userId, publicInput(f, randomUUID()))).runId, runId)
    })
    await t.test('a real FK violation rolls back locks and the dispatch record so the key can be dispatched cleanly', async () => {
      const f = await fixture(), seed = await queueRun(f.userId, publicInput(f, randomUUID())), key = randomUUID()
      const definition = (await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [seed.runId])).rows[0].agentDefinition
      await pool.query("UPDATE agent_runs SET status='cancelled' WHERE id=$1", [seed.runId])
      let rolledBackId: string | undefined
      await withProjectResourceLease(f.userId, f.workspaceId, async () => {
        const tx = await pool.connect()
        try {
          await tx.query('BEGIN')
          rolledBackId = (await acceptLocalRun({ id: randomUUID(), userId: f.userId, issueId: f.issueId, agentId: f.agentId, deviceId: f.deviceId, deviceRepoId: f.repoId, origin: 'web', botId: null, prompt: 'Rollback', definition, dispatch: { issueId: f.issueId, agentId: f.agentId, deviceRepoId: f.repoId, requestKey: key } }, tx)).runId
          await assert.rejects(tx.query('UPDATE agent_runs SET "deviceId"=$2 WHERE id=$1', [rolledBackId, randomUUID()]), { code: '23503' })
          await tx.query('ROLLBACK')
        } finally { tx.release() }
      })
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM agent_runs WHERE "userId"=$1 AND "dispatchKey"=$2', [f.userId, key])).rows[0].n, 0)
      const fresh = await queueRun(f.userId, publicInput(f, key))
      assert.equal(fresh.replayed, false)
      assert.notEqual(fresh.runId, rolledBackId)
    })
    await t.test('a fork keeps its parent account when the Agent default changes and refuses a revoked parent', async () => {
      const { seedNativeSubscription } = await import('./support/local-run-fixture')
      const { nativeRunBinding } = await import('../lib/computer/native-run-binding')
      const f = await fixture(), primary = await queueRun(f.userId, publicInput(f))
      const current = () => nativeRunBinding(pool, f.userId, f.agentId, 'codex', f.workspaceId)
      const original = await current()
      assert.ok(original)
      const replacement = await seedNativeSubscription(pool, f.userId, f.workspaceId, f.agentId, 'codex', ALLOWED_MODEL)
      assert.equal((await current())?.id, replacement.binding)
      const fork = () => queueRun(f.userId, { ...publicInput(f, randomUUID()), fork: { parentRunId: primary.runId } })
      const first = await fork()
      const child = (await pool.query('SELECT "agentDefinition",thread_id FROM agent_runs WHERE id=$1', [first.runId])).rows[0]
      assert.equal(child.agentDefinition.subscription.bindingId, original.id)
      await pool.query('UPDATE byos_connections SET paused=true WHERE id=$1 AND "ownerId"=$2', [original.connectionId, f.userId])
      await assert.rejects(fork(), { code: 'executionAccountUnavailable' })
      assert.equal(await runCount(f), 2)
    })
    await t.test('active subagents do not block primary admission and fork question continuations stay isolated from primary runs', async () => {
      const f = await fixture(), primary = await queueRun(f.userId, publicInput(f))
      const primaryRow = (await pool.query('SELECT "agentDefinition",thread_id FROM agent_runs WHERE id=$1', [primary.runId])).rows[0]
      const fork = await queueRun(f.userId, { ...publicInput(f, randomUUID()), fork: { parentRunId: primary.runId } })
      const forkRow = (await pool.query('SELECT "agentDefinition",thread_id FROM agent_runs WHERE id=$1', [fork.runId])).rows[0]
      await pool.query("UPDATE agent_runs SET status='stopped' WHERE id=$1", [fork.runId])
      const forkContinuationId = randomUUID()
      await acceptLocalRun({
        id: forkContinuationId, userId: f.userId, issueId: f.issueId, agentId: f.agentId, deviceId: f.deviceId, deviceRepoId: f.repoId,
        origin: 'automation', botId: null, prompt: 'Fork answer continuation', definition: forkRow.agentDefinition,
        continuation: true, sourceRunId: fork.runId,
      })
      const [cont] = (await pool.query('SELECT "threadRelation",thread_id FROM agent_runs WHERE id=$1', [forkContinuationId])).rows
      assert.deepEqual([cont.threadRelation, cont.thread_id], ['fork', forkRow.thread_id])
      await pool.query("UPDATE agent_runs SET status='succeeded' WHERE id=$1", [primary.runId])
      await pool.query(`INSERT INTO agent_runs (id,"userId","issueId","workspaceId","agentId","deviceId","deviceRepoId",status,kind,prompt,"agentDefinition","parentRunId","threadRelation",thread_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,'running','implement','subagent',$8,$9,'subagent',$10)`, [randomUUID(), f.userId, f.issueId, f.workspaceId, f.agentId, f.deviceId, f.repoId, primaryRow.agentDefinition, primary.runId, primaryRow.thread_id])
      assert.ok((await queueRun(f.userId, publicInput(f))).runId)
    })
  } finally {
    await coordinator.flush()
    if (users.length) await pool.query('UPDATE agent_runs SET "stopRequestedAt"=coalesce("stopRequestedAt",now()) WHERE "userId"=any($1::text[])', [users])
    await builtinGateway()?.stop()
    await Promise.all([pool.end(), workspacePool.end()])
  }
})
