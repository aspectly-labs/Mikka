import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { Sandbox } from 'e2b'
import { base, retainedDeliverySuite, url } from '../../tests/helpers/factory-retained-delivery'
import { retainedDeliverableForRecovery } from '../factory/deliverable-recovery'
import { useTestUsageContract } from '../../tests/support/usage-meter'

const refused = { code: 'factoryDeliverableSnapshotUnavailable' }
const privateText = 'PRIVATE-CREDENTIAL'

test('retained delivery observes only the authorized VM and records confirmed maintenance intervals', { skip: !url }, t => retainedDeliverySuite(t, async ({ pool, fixture }) => {
  async function admitted(sub: TestContext) {
    const f = await fixture(sub, 'single-review')
    const eligible = await retainedDeliverableForRecovery(pool, f.task)
    assert.ok(eligible)
    const machine = async () => (await pool.query(`SELECT state,"sandboxId","operationId","workerLeaseId","workerLeaseUntil","runningSince"
      FROM thread_machines WHERE "runId"=$1`, [f.oldReviewId])).rows[0]
    const sessions = async () => (await pool.query(`SELECT source,reason,"startedAt","endedAt" FROM thread_machine_sessions
      WHERE "runId"=$1 ORDER BY "startedAt",id`, [f.oldReviewId])).rows
    const warnings = sub.mock.method(console, 'warn', () => {})
    const logs = () => warnings.mock.calls.map(c => String(c.arguments[0]))
    return { ...f, scope: eligible.scope, inspect: () => f.observe(eligible.scope), machine, sessions, logs }
  }

  await t.test('a prior open interval closes before each distinct resume and the lease remains owned until release', async sub => {
    const f = await admitted(sub), before = await f.historical()
    await pool.query(`INSERT INTO thread_machine_sessions("runId","ownerId","workspaceId","botId","sandboxId","startedAt",source)
      SELECT "runId","ownerId","workspaceId","botId","sandboxId",clock_timestamp()-interval '1 minute','running_since'
      FROM thread_machines WHERE "runId"=$1`, [f.oldReviewId])
    const observedAt = new Date().toISOString()
    const commands = sub.mock.method(Object.getPrototypeOf(f.sandbox.commands) as typeof f.sandbox.commands, 'run')
    f.run.mock.mockImplementationOnce(async () => {
      await pool.query(`SELECT 1 FROM factory_tasks t JOIN thread_machines m ON t."issueId"=m."issueId"
        WHERE t.id=$1 AND m."runId"=$2 FOR UPDATE NOWAIT`, [f.task.id, f.oldReviewId])
      assert.deepEqual((await f.sessions()).map(r => r.reason), ['paused', null])
      return f.output({ observedAt, secret: privateText, sandboxId: 'forged', machineRunId: randomUUID() })
    })
    const { rows: [{ start }] } = await pool.query('SELECT clock_timestamp() AS start')
    const first = await f.inspect()
    assert.deepEqual(first.snapshot, { ...f.value, observedAt, sandboxId: f.sandboxId, machineRunId: f.oldReviewId })
    const held = await f.machine()
    assert.equal(held.state, 'paused')
    assert.equal(held.runningSince, null)
    assert.equal(held.workerLeaseId, first.leaseId)
    assert.ok(held.workerLeaseUntil.getTime() >= start.getTime() + 180_000)
    assert.ok(held.workerLeaseUntil.getTime() <= (await pool.query('SELECT clock_timestamp() AS now')).rows[0].now.getTime() + 180_000)
    const [command, options] = commands.mock.calls[0].arguments
    assert.equal(command, f.run.mock.calls[0].arguments[0])
    assert.equal(commands.mock.callCount(), 1)
    assert.deepEqual(f.providerState.mock.calls.map(call => call.arguments[0]), [f.sandboxId, f.sandboxId])
    assert.deepEqual(f.connect.mock.calls.map(call => call.arguments[0]), [f.sandboxId])
    assert.deepEqual(f.pause.mock.calls.map(call => call.arguments[0]), [f.sandboxId])
    assert.equal(options?.user, 'user')
    assert.ok(options?.timeoutMs && options.timeoutMs <= 25_000 && options.timeoutMs === options.requestTimeoutMs)
    assert.ok(options.signal instanceof AbortSignal)
    assert.match(command, /^\/usr\/bin\/timeout --signal=TERM --kill-after=2s [\d.]+s \/usr\/bin\/env -i /)
    assert.match(command, /\/opt\/mikka\/runtime\/node\/bin\/node --input-type=module -e .*journal_binding_mismatch/s)
    const encoded = command.match(/--mikka-retained-delivery-probe '([A-Za-z0-9_-]+)'$/)?.[1]
    assert.ok(encoded)
    assert.deepEqual(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')), {
      producerRunId: f.producerRunId, producerSessionId: 'original-native-session', deviceId: f.deviceId,
      deviceRepoId: f.repoId, issueId: f.task.issueId, repoPath: `/home/user/.mikka/bot-workspaces/${f.botId}`,
      worktreePath: f.worktreePath, sourceCommit: base, checkpoint: { files: 1, patchSha256: f.value.diffSha256, patchBytes: f.value.diffBytes },
      legacyQuestionSubmission: { questionId: f.originalQuestionId, continuesRunId: f.originId },
    })
    await first.release()
    assert.equal((await f.machine()).workerLeaseUntil, null)
    const next = await f.inspect()
    await first.release()
    assert.equal((await f.machine()).workerLeaseId, next.leaseId)
    await next.release()
    assert.equal((await f.machine()).workerLeaseId, null)
    const intervals = await f.sessions()
    assert.deepEqual(intervals.map(r => r.source), ['running_since', 'observed', 'observed'])
    assert.ok(intervals.every((r, i) => r.reason === 'paused' && r.endedAt >= r.startedAt && (!i || r.startedAt >= intervals[i - 1].endedAt)))
    assert.deepEqual(await f.historical(), before)
    assert.deepEqual(f.logs(), [])
  })

  await t.test('only the locked owner, checkpoint, question and journal scope authorize an observation', async sub => {
    const f = await admitted(sub)
    for (const changed of [
      { ownerId: 'other' }, { questionIdentityDigest: 'd'.repeat(64) },
      { checkpoint: { ...f.scope.checkpoint, patchSha256: 'd'.repeat(64) } },
      { legacyQuestionSubmission: { questionId: f.originalQuestionId, continuesRunId: randomUUID() } },
    ]) await assert.rejects(f.observe({ ...f.scope, ...changed }), refused)
    await pool.query(`UPDATE e2b_resource_accounts SET scope='team:other' WHERE id=$1`, [f.sandboxId])
    await assert.rejects(f.inspect(), refused)
    await pool.query(`UPDATE e2b_resource_accounts SET scope='team:fixture' WHERE id=$1`, [f.sandboxId])
    await pool.query(`UPDATE workspace_computer_policies SET permission='deny' WHERE "workspaceId"=$1`, [f.workspaceId])
    await assert.rejects(f.inspect(), refused)
    await pool.query(`UPDATE workspace_computer_policies SET permission='allow' WHERE "workspaceId"=$1`, [f.workspaceId])
    await pool.query(`UPDATE mikka_workspace_members SET status='suspended' WHERE "workspaceId"=$1 AND "userId"='owner'`, [f.workspaceId])
    await assert.rejects(f.inspect(), refused)
    assert.equal(f.providerState.mock.callCount(), 0)
    assert.equal((await f.machine()).workerLeaseId, null)
  })

  await t.test('a foreign VM or incompatible pause policy cannot be resumed', async sub => {
    const f = await admitted(sub)
    for (const mismatch of [{ sandboxId: randomUUID() }, { lifecycle: { onTimeout: 'pause', autoResume: true } },
      { lifecycle: { onTimeout: 'kill', autoResume: false } }] as const) {
      f.providerState.mock.mockImplementationOnce(async id => ({ ...await f.info(id), ...mismatch }))
      await assert.rejects(f.inspect(), refused)
      assert.equal((await f.machine()).workerLeaseId, null)
    }
    assert.equal(f.connect.mock.callCount(), 0)
    assert.equal(f.pause.mock.callCount(), 0)
  })

  await t.test('an unfunded hosted observation cannot resume the VM or report a running interval', async sub => {
    const f = await admitted(sub)
    sub.mock.property(process.env, 'MIKKA_EDITION', 'cloud')
    useTestUsageContract(sub)
    await assert.rejects(f.inspect(), refused)
    assert.deepEqual((await pool.query(`SELECT "ownerId","workspaceId","chunkIndex" FROM e2b_compute_leases
      WHERE "sandboxId"=$1`, [f.sandboxId])).rows, [{ ownerId: 'owner', workspaceId: f.workspaceId, chunkIndex: -1 }])
    assert.equal(f.connect.mock.callCount(), 0)
    assert.deepEqual(await f.sessions(), [])
  })

  await t.test('missing and oversized deployed probes refuse before reserving a machine', async sub => {
    const f = await admitted(sub), dir = await mkdtemp(join(tmpdir(), 'retained-delivery-'))
    sub.after(() => rm(dir, { recursive: true, force: true }))
    sub.mock.method(process, 'cwd', () => dir)
    await assert.rejects(f.inspect(), refused)
    await mkdir(join(dir, 'scripts/e2b'), { recursive: true })
    await writeFile(join(dir, 'scripts/e2b/inspect-retained-deliverable.mjs'), Buffer.alloc(64 * 1024 + 1))
    await assert.rejects(f.inspect(), refused)
    assert.equal(f.providerState.mock.callCount(), 0)
    assert.equal((await f.machine()).workerLeaseId, null)
  })

  await t.test('malformed probe output and invalid observations restore the VM and expose only safe failure codes', async sub => {
    const f = await admitted(sub), before = await f.historical()
    const errors = [privateText, ...[privateText, 'retained_delivery_git_filter',
      'retained_delivery_journal_state_mismatch', 'retained_delivery_journal_binding_mismatch'].map(code => JSON.stringify({ ok: false, code, message: privateText }))]
    const invalid = [
      { extra: privateText.repeat(1000) },
      { head: base }, { tree: 'untrusted' }, { diffSha256: 'd'.repeat(64) }, { diffBytes: 0 }, { clean: false },
      { producerRunId: randomUUID() }, { sessionId: 'other' }, { worktreePath: '/tmp/other' },
      { observedAt: new Date(Date.now() - 70_000) }, { observedAt: new Date(Date.now() + 600_000) },
      { journalUpdatedAt: new Date(Date.now() + 600_000) },
    ]
    const outputs = [() => ({ ...f.output(), exitCode: 9 }), ...errors.map(stdout => () => ({ exitCode: 0, stdout })),
      ...invalid.map(change => () => f.output(change))]
    for (const [index, output] of outputs.entries()) {
      f.run.mock.mockImplementationOnce(async () => output())
      await assert.rejects(f.inspect(), refused, `probe response ${index + 1}`)
      const current = await f.machine()
      assert.equal(current.state, 'paused')
      assert.equal(current.workerLeaseId, null)
      const intervals = await f.sessions()
      assert.equal(intervals.length, index + 1)
      assert.equal(intervals.at(-1).reason, 'paused')
    }
    assert.equal(f.pause.mock.callCount(), outputs.length)
    const logs = f.logs().filter(line => line.includes('retained_deliverable_observation_failed'))
    assert.equal(logs.length, f.pause.mock.callCount())
    assert.ok(logs.every(line => JSON.parse(line).phase === 'probe'))
    assert.doesNotMatch(f.logs().join('\n'), /PRIVATE-CREDENTIAL/)
    assert.deepEqual(logs.map(line => JSON.parse(line).code).filter(Boolean),
      ['retained_delivery_git_filter', 'retained_delivery_journal_state_mismatch', 'retained_delivery_journal_binding_mismatch'])
    assert.deepEqual(await f.historical(), before)
  })

  for (const moment of ['state', 'connect', 'probe'] as const) for (const drift of ['lease', 'operation', 'sandbox', 'ended', 'question'] as const) {
    await t.test(`${drift} changes at ${moment} prevent the next provider action`, async sub => {
      const f = await admitted(sub), replacement = randomUUID()
      const change = async () => {
        if (drift === 'lease') await pool.query('UPDATE thread_machines SET "workerLeaseId"=$2 WHERE "runId"=$1', [f.oldReviewId, replacement])
        if (drift === 'operation') await pool.query('UPDATE thread_machines SET "operationId"=$2 WHERE "runId"=$1', [f.oldReviewId, replacement])
        if (drift === 'sandbox') await pool.query('UPDATE thread_machines SET "sandboxId"=$2 WHERE "runId"=$1', [f.oldReviewId, replacement])
        if (drift === 'ended') await pool.query(`UPDATE thread_machines SET state='ended',"workerLeaseId"=NULL,"workerLeaseUntil"=NULL WHERE "runId"=$1`, [f.oldReviewId])
        if (drift === 'question') await pool.query('UPDATE factory_questions SET revision=revision+1 WHERE id=$1', [f.question.id])
      }
      if (moment === 'state') f.providerState.mock.mockImplementationOnce(async id => { await change(); return f.info(id) })
      if (moment === 'connect') f.connect.mock.mockImplementationOnce(async () => { await change(); return f.sandbox })
      if (moment === 'probe') f.run.mock.mockImplementationOnce(async () => { await change(); return f.output() })
      await assert.rejects(f.inspect(), refused)
      assert.equal(f.pause.mock.callCount(), 0)
      assert.equal(f.connect.mock.callCount(), moment === 'state' ? 0 : 1)
      assert.equal(f.run.mock.callCount(), moment === 'probe' ? 1 : 0)
      const current = await f.machine()
      if (drift === 'lease') assert.equal(current.workerLeaseId, replacement)
      if (drift === 'operation' || drift === 'sandbox') {
        assert.equal(current.state, 'paused')
        assert.ok(current.workerLeaseId)
      }
      if (drift === 'ended') assert.equal(current.state, 'ended')
    })
  }

  for (const fault of ['running', 'wrong_vm', 'connect', 'late', 'pause', 'still_running', 'verification', 'replaced']) {
    await t.test(`provider uncertainty (${fault}) cannot establish an observation or invent a closed session`, async sub => {
      const f = await admitted(sub), before = await f.historical(), replacement = randomUUID()
      const fail = async () => { throw new Error(privateText) }
      const pending = Promise.withResolvers<Sandbox>()
      if (fault === 'wrong_vm') f.connect.mock.mockImplementationOnce(async () => ({ sandboxId: 'wrong' }) as Sandbox)
      if (fault === 'connect') f.connect.mock.mockImplementationOnce(fail)
      if (fault === 'late') f.connect.mock.mockImplementationOnce(() => pending.promise)
      if (fault === 'pause') f.pause.mock.mockImplementationOnce(fail)
      if (fault === 'verification') f.providerState.mock.mockImplementationOnce(fail, 1)
      if (fault === 'running' || fault === 'still_running') f.providerState.mock.mockImplementationOnce(async id =>
        ({ ...await f.info(id), state: 'running' }), fault === 'running' ? 0 : 1)
      if (fault === 'replaced') f.providerState.mock.mockImplementationOnce(async id => {
        await pool.query('UPDATE thread_machines SET "workerLeaseId"=$2 WHERE "runId"=$1', [f.oldReviewId, replacement])
        return f.info(id)
      }, 1)
      await assert.rejects(f.inspect(), refused)
      const current = await f.machine()
      assert.equal(current.state, fault === 'replaced' ? 'paused' : 'error')
      if (fault === 'running') assert.equal(current.workerLeaseId, null)
      else if (fault === 'replaced') assert.equal(current.workerLeaseId, replacement)
      else assert.ok(current.workerLeaseId)
      if (fault === 'late') {
        pending.resolve(f.sandbox)
        await new Promise(resolve => setImmediate(resolve))
        assert.deepEqual(await f.machine(), current)
      }
      const running = ['pause', 'still_running', 'verification', 'replaced'].includes(fault)
      assert.deepEqual((await f.sessions()).map(r => r.endedAt), running ? [null] : [])
      assert.equal(f.run.mock.callCount(), running ? 1 : 0)
      assert.deepEqual(f.pause.mock.calls.map(c => c.arguments[0]), fault === 'running' ? [] : [f.sandboxId])
      assert.doesNotMatch(f.logs().join('\n'), /PRIVATE-CREDENTIAL/)
      assert.deepEqual(await f.historical(), before)
    })
  }

  for (const event of ['start', 'end']) await t.test(`a refused maintenance ${event} stops the probe or leaves the interval open`, async sub => {
    const f = await admitted(sub)
    await pool.query(`ALTER TABLE thread_machine_sessions ADD CONSTRAINT refused_observation
      CHECK ("endedAt" IS ${event === 'start' ? 'NOT' : ''} NULL) NOT VALID`)
    sub.after(async () => { await pool.query('ALTER TABLE thread_machine_sessions DROP CONSTRAINT refused_observation') })
    await assert.rejects(f.inspect(), refused)
    const current = await f.machine()
    assert.equal(f.pause.mock.callCount(), 1)
    assert.equal(f.run.mock.callCount(), event === 'start' ? 0 : 1)
    assert.deepEqual((await f.sessions()).map(r => r.endedAt), event === 'start' ? [] : [null])
    assert.equal(current.state, event === 'start' ? 'paused' : 'error')
    assert.equal(Boolean(current.workerLeaseId), event === 'end')
  })

  await t.test('work budget exhaustion after connect preserves the separate pause budget', async sub => {
    const f = await admitted(sub), now = Date.now
    f.connect.mock.mockImplementationOnce(async () => {
      sub.mock.method(Date, 'now', () => now() + 35_001)
      return f.sandbox
    })
    await assert.rejects(f.inspect(), refused)
    assert.equal(f.run.mock.callCount(), 0)
    assert.equal(f.pause.mock.callCount(), 1)
    const [, options] = f.pause.mock.calls[0].arguments
    assert.ok(options?.requestTimeoutMs && options.requestTimeoutMs <= 10_000 && options.signal instanceof AbortSignal)
    assert.equal((await f.machine()).workerLeaseId, null)
  })
}))
