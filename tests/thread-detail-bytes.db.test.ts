import { seedFixtureWorkspace } from './helpers/task-workspace'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import pg from 'pg'
import { disposableDatabase } from './helpers/e2e-target.mjs'

// Only a disposable loopback *_e2e database is admissible; required in CI.
const enabled = disposableDatabase()
if (process.env.REQUIRE_DB === '1' && !enabled) throw new Error('Thread detail bytes test requires a loopback *_e2e database')

// Result JSON of every statement either pool runs while counting (as lib/db/egress-sample measures it).
let counting: { bytes: number } | null = null
const query = pg.Client.prototype.query
pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
  const tally = counting
  if (!tally) return Reflect.apply(query, this, args)
  const add = (value: { rows?: unknown[] } | undefined) => { tally.bytes += value?.rows?.length ? Buffer.byteLength(JSON.stringify(value.rows)) : 0 }
  // pg-pool passes a callback; checked-out clients use the promise.
  const callback = args.at(-1)
  if (typeof callback === 'function') return Reflect.apply(query, this, [...args.slice(0, -1), (error: unknown, value: { rows?: unknown[] }) => { if (!error) add(value); return callback(error, value) }])
  const result = Reflect.apply(query, this, args) as Promise<{ rows?: unknown[] }> | undefined
  result?.then?.(add, () => undefined)
  return result
} as typeof pg.Client.prototype.query
async function measured<T>(work: () => Promise<T>) {
  const tally = { bytes: 0 }
  counting = tally
  try { const value = await work(); await new Promise(resolve => setImmediate(resolve)); return { value, bytes: tally.bytes } }
  finally { counting = null }
}

test('an open thread\'s later reads leave its prompt and report in the database and show the same thread', { skip: !enabled, timeout: 120_000 }, async t => {
  const { pool } = await import('../lib/db')
  const { withActivitySession } = await import('./fixtures/activity-runtime.mjs')
  const { findThreadIssue, stopThread, getIssueThread, getOlderIssueThread, getIssueThreadContext, getThreadContextStats, getThreadInstructions } = await import('../app/actions/agents')
  const { getThreadName } = await import('../app/actions/_internal/agents-workspace')
  const { desktopActionOutputSchemas } = await import('../lib/desktop-rpc/output-schemas')
  const owner = `thread-detail-${randomUUID()}`
  const agent = randomUUID(), issue = randomUUID(), run = randomUUID(), threadId = randomUUID()
  // A long prompt whose name is on its third line, and a report with large fields beside its summary.
  const prompt = `\n\n\`\`\`\n**Fix** the checkout rounding\n${'Context line with details. '.repeat(1_500)}`
  const instructions = '\n\nINTERNAL_HOST_GUIDANCE 🔍 must stay out of the user message.'
  const report = { runtime: { observedModel: 'observed-fixture' }, summary: '  Fixed the rounding.  ', files: 'diff '.repeat(8_000), notes: 'note '.repeat(4_000) }
  const as = <T>(work: () => Promise<T>) => withActivitySession(owner, work) as Promise<T>
  const chunk = (seq: number, data: Record<string, unknown> = { type: 'text-delta', id: 't1', delta: `part ${seq} ` }) =>
    pool.query('insert into run_chunks(id,"runId",seq,chunk) values($1,$2,$3,$4)', [randomUUID(), run, seq, JSON.stringify(data)])
  try {
    await pool.query('insert into "user"(id,name,email,"emailVerified","createdAt","updatedAt") values($1,$1,$2,true,now(),now())', [owner, `${owner}@example.invalid`])
    await pool.query('insert into agents(id,"userId",name,harness) values($1,$2,$3,$4)', [agent, owner, 'Fixture agent', 'codex'])
    await pool.query('insert into issues(id,"userId",title,content,status,priority,"workspaceId","ownershipState") values($1,$2,$3,$4,$5,$6,$7,\'bound\')', [issue, owner, 'Checkout task', JSON.stringify({ type: 'doc', content: [] }), 'doing', 'normal', await seedFixtureWorkspace(pool, owner)])
    await pool.query('insert into agent_runs(id,"userId","issueId","agentId",status,prompt,report,"promptTaskStart","promptTaskLength") values($1,$2,$3,$4,$5,$6,$7,0,$8)', [run, owner, issue, agent, 'running', prompt + instructions, JSON.stringify(report), Array.from(prompt).length])
    await pool.query(`UPDATE agent_runs SET "agentDefinition"=jsonb_build_object('model','selected-fixture') WHERE id=$1`, [run])
    await chunk(-1, { type: 'text', id: 'parent', text: 'Fork origin' })
    await chunk(1, { type: 'text-delta', id: 't1', delta: 'part 1 ', copied: true })
    for (let seq = 2; seq <= 3; seq++) await chunk(seq)

    assert.equal(await as(() => findThreadIssue(run)), null)
    await assert.rejects(as(() => getIssueThread(issue, run)), { code: 'runNotFound' })
    await pool.query(`insert into threads(id,workspace_id,owner_id,issue_id)
      select $1,"workspaceId","userId","issueId" from agent_runs where id=$2`, [threadId, run])
    await pool.query('update agent_runs set thread_id=$1 where id=$2', [threadId, run])
    const first = await measured(() => as(() => getIssueThread(issue, run)))
    assert.equal(first.value.thread.prompt, prompt, 'the first read shows the entire recorded user task')
    assert.equal(first.value.thread.detail?.name, 'Fix the checkout rounding')
    assert.equal(first.value.thread.detail?.summary, 'Fixed the rounding.')
    assert.equal(first.value.promptOmitted, undefined)
    assert.deepEqual(first.value.context?.composerModel, { selected: 'selected-fixture', served: 'observed-fixture' })
    assert.deepEqual(first.value.thread.attempts.map(attempt => attempt.modelLabel), ['observed-fixture'])
    assert.deepEqual(first.value.chunks.map(row => row.copied), [true, undefined, undefined, undefined])
    assert.ok(first.bytes < prompt.length + JSON.stringify(report).length / 4, `the report's other fields stay in the database: ${first.bytes} B`)

    await t.test('group turn status is not a work thread, even after historical backfill', async () => {
      const status = randomUUID()
      await pool.query(`INSERT INTO agent_runs(id,"userId","agentId","workspaceId",kind,status)
        SELECT $1,"userId","agentId","workspaceId",'group_chat','running' FROM agent_runs WHERE id=$2`, [status, run])
      try {
        await assert.rejects(as(() => getIssueThread(null, status)), { code: 'runNotFound' })
        await pool.query(`INSERT INTO threads(id,workspace_id,owner_id) SELECT id,"workspaceId","userId" FROM agent_runs WHERE id=$1`, [status])
        await pool.query('UPDATE agent_runs SET thread_id=id WHERE id=$1', [status])
        await assert.rejects(as(() => stopThread({ threadId: status, expectedLatestRunId: status })), { code: 'runNotFound' })
        assert.equal(await as(() => findThreadIssue(status)), null)
        await assert.rejects(as(() => getIssueThread(null, status, { kind: 'history' })), { code: 'runNotFound' })
      } finally {
        await pool.query('DELETE FROM agent_runs WHERE id=$1', [status])
        await pool.query('DELETE FROM threads WHERE id=$1', [status])
      }
    })

    await t.test('a persisted Thread link opens the same history with or without a Task hint', async () => {
      const { listThreadPulls, setThreadPullMergeWhenReady, syncThreadPullMerges } = await import('../app/actions/agents')
      const { ownedThreadId } = await import('../scripts/acceptance/rpc-actions.mjs')
      assert.equal(ownedThreadId(first.value, issue, run), threadId)
      assert.equal(ownedThreadId(first.value, issue, randomUUID()), null)
      assert.deepEqual(await as(() => findThreadIssue(threadId)), { issueId: issue, threadId })
      await assert.rejects(as(() => stopThread({ threadId, expectedLatestRunId: randomUUID() })), { code: 'threadReplaced' })
      await assert.rejects(as(() => stopThread({ threadId: run, expectedLatestRunId: run })), { code: 'runNotFound' })
      assert.deepEqual(await as(() => listThreadPulls(null, threadId)), [])
      assert.deepEqual(await as(() => syncThreadPullMerges(null, threadId)), [])
      assert.deepEqual(await as(() => setThreadPullMergeWhenReady(null, threadId, {
        repo: 'example/missing', number: 7, headSha: 'a'.repeat(40), enabled: false,
      })), { state: null, outcome: null })
      for (const task of [issue, null]) {
        const detail = await as(() => getIssueThread(task, threadId))
        assert.equal(detail.thread.threadId, threadId)
        assert.equal(detail.thread.rootRunId, run)
        assert.deepEqual(detail.chunkCursor, first.value.chunkCursor)
        assert.deepEqual(detail.live?.runs, first.value.live?.runs)
      }
    })

    await chunk(4)
    const later = await measured(() => as(() => getIssueThread(issue, run, first.value.chunkCursor)))
    assert.equal(later.value.chunksAppend, true)
    assert.equal(later.value.promptOmitted, true)
    assert.equal(later.value.thread.prompt, '')
    assert.ok(later.bytes < prompt.length / 10, `a later read leaves the prompt in the database: ${later.bytes} B for a ${prompt.length}-character prompt`)

    // A delta must account for the entire fresh read except the omitted prompt and changing live metadata.
    const fresh = await as(() => getIssueThread(issue, run))
    const { prompt: freshPrompt, hasInstructions, ...thread } = fresh.thread
    assert.equal(freshPrompt, first.value.thread.prompt)
    assert.equal(hasInstructions, first.value.thread.hasInstructions)
    assert.equal(fresh.promptOmitted, undefined)
    assert.deepEqual([...first.value.chunks, ...later.value.chunks], fresh.chunks)
    assert.deepEqual({ ...later.value, live: undefined }, {
      ...fresh, thread: { ...thread, prompt: '' }, chunks: later.value.chunks, chunksAppend: true, promptOmitted: true, live: undefined,
    })
    assert.equal(later.value.thread.detail?.name, 'Fix the checkout rounding')

    // A cursor the server cannot continue from reads everything again, prompt included.
    const stale = await as(() => getIssueThread(issue, run, { ...first.value.chunkCursor!, seq: 999 } as never))
    if (!stale.chunksAppend) assert.equal(stale.thread.prompt, prompt)
    await t.test('the recent page is bounded across messages and chunks, and cursors recover both directions', async () => {
      await pool.query(`INSERT INTO run_chunks(id,"runId",seq,chunk,"createdAt")
        SELECT gen_random_uuid(),$1,n,jsonb_build_object('type','text-delta','id',n::text,'delta','event '||n), now()
        FROM generate_series(5,1204) n`, [run])
      const messageId = randomUUID()
      await pool.query(`INSERT INTO run_messages(id,"runId","userId",text,"createdAt") VALUES ($1,$2,$3,'latest person message',now())`, [messageId, run, owner])
      const initial = await as(() => getIssueThread(issue, run, { kind: 'history' }))
      assert.equal(initial.chunks.length + initial.messages.length, 500)
      assert.equal(initial.messages.at(-1)?.id, messageId)
      assert.equal(initial.context, undefined)
      assert.deepEqual(initial.composerModel, first.value.context?.composerModel)
      const threadContext = await as(() => getIssueThreadContext(issue, run))
      assert.ok(threadContext.used > 0)
      assert.equal(desktopActionOutputSchemas['agents.getIssueThreadContext']!.safeParse(threadContext).success, true)
      const threadContextStats = await as(() => getThreadContextStats({ issueId: issue, runId: run }))
      assert.deepEqual(threadContextStats.usage, threadContext)
      assert.equal(desktopActionOutputSchemas['agents.getThreadContextStats']!.safeParse(threadContextStats).success, true)
      const threadInstructions = await as(() => getThreadInstructions(issue, run))
      assert.equal(threadInstructions, prompt + instructions)
      assert.equal(desktopActionOutputSchemas['agents.getThreadInstructions']!.safeParse(threadInstructions).success, true)
      const threadName = await as(() => getThreadName(run))
      assert.equal(desktopActionOutputSchemas['agents.getThreadName']!.safeParse(threadName).success, true)
      assert.ok(initial.historyPage?.before)
      assert.ok(initial.historyPage.latest)
      const linked = await as(() => getIssueThread(null, threadId, { kind: 'history' }))
      assert.deepEqual(linked.historyPage, initial.historyPage)
      assert.deepEqual(await as(() => getOlderIssueThread(null, threadId, linked.historyPage!.before!)),
        await as(() => getOlderIssueThread(issue, run, initial.historyPage!.before!)))
      const history = [initial.chunks]
      let before: import('../lib/thread-history').ThreadHistoryPosition | null = initial.historyPage.before
      while (before) {
        const older = await as(() => getOlderIssueThread(issue, run, before!))
        assert.ok('chunks' in older)
        assert.ok(older.chunks.length + older.messages.length <= 500)
        history.unshift(older.chunks)
        before = older.before
      }
      assert.deepEqual(history.flat().filter(row => row.copied).map(row => row.chunk.text), ['Fork origin'])
      assert.equal(history.flat().length, 1205)
      assert.equal(new Set(history.flat().map(row => row.chunk.delta)).size, 1205)
      await chunk(1205)
      const position = { chain: initial.historyPage.chain, count: initial.historyPage.count, position: initial.historyPage.latest }
      const next = await as(() => getIssueThread(issue, run, { kind: 'history', after: position }))
      assert.equal(next.historyPage?.append, true)
      assert.equal(next.thread.attempts[0].modelLabel, 'observed-fixture')
      assert.equal(next.promptOmitted, true)
      assert.deepEqual(next.chunks.map(row => row.chunk.delta), ['part 1205 '])
      await pool.query(`INSERT INTO run_chunks(id,"runId",seq,chunk,"createdAt") VALUES(gen_random_uuid(),$1,1206,'{"type":"text-delta","delta":"late event"}',now()-interval '1 day')`, [run])
      const reset = await as(() => getIssueThread(issue, run, { kind: 'history', after: position }))
      assert.equal(reset.historyPage?.append, false)
      assert.ok(reset.historyPage.before)
      const byRunOnly = await as(() => getOlderIssueThread(null, run, initial.historyPage!.before!))
      assert.ok('chain' in byRunOnly)
      assert.equal(byRunOnly.chain, initial.historyPage.chain)
      await assert.rejects(as(() => getOlderIssueThread(randomUUID(), run, initial.historyPage!.before!)))
      const outsider = `thread-detail-outsider-${randomUUID()}`
      try {
        await pool.query('insert into "user"(id,name,email,"emailVerified","createdAt","updatedAt") values($1,$1,$2,true,now(),now())', [outsider, `${outsider}@example.invalid`])
        await seedFixtureWorkspace(pool, outsider)
        await assert.rejects(withActivitySession(outsider, () => getOlderIssueThread(null, run, initial.historyPage!.before!)) as Promise<unknown>, { code: 'runNotFound' })
        await assert.rejects(withActivitySession(outsider, () => getThreadContextStats({ issueId: null, runId: run })) as Promise<unknown>, { code: 'runNotFound' })
      } finally {
        await pool.query('delete from mikka_workspace_members where "userId"=$1', [outsider])
        await pool.query('delete from mikka_workspaces where "userId"=$1', [outsider])
        await pool.query('delete from "user" where id=$1', [outsider])
      }
    })
    await t.test('GitHub event receipts retain their system metadata on both thread reads', async () => {
      const { submitThreadOnce } = await import('../lib/thread-submission')
      const { readRunMessages } = await import('../lib/agent-runs-messages')
      const event = { kind: 'github_event', id: 'check_suite:42', pullNumber: 7,
        pullUrl: 'https://github.com/example/repository/pull/7', headSha: 'a'.repeat(40),
        event: 'ci_completed', occurredAt: '2026-11-20T12:01:00.000Z' } as const
      let receiptId: string | undefined
      try {
        await submitThreadOnce(pool, { userId: owner, requestId: randomUUID(), rootRunId: run, requestedRunId: run,
          previousRunId: run, issueId: issue, botId: null, text: 'GitHub system event', systemEvent: event,
          delivery: 'afterRun', mode: 'continuation' }, async id => {
          receiptId = id
          await pool.query(`INSERT INTO run_messages(id,"runId","userId",text,origin,"mailboxWakeDepth","deliveredAt")
            VALUES ($1,$2,$3,'GitHub system event','peer',-1,now())`, [id, run, owner])
          return { runId: run, continued: true }
        })
        const history = await as(() => getIssueThread(issue, run, { kind: 'history' }))
        const message = history.messages.find(item => item.id === receiptId)
        assert.deepEqual(message?.systemEvent, event)
        assert.equal(message?.editable, false)
        const runMessages = await readRunMessages(owner, [run])
        assert.deepEqual(runMessages.find(item => item.id === receiptId)?.systemEvent, event)
      } finally {
        if (receiptId) {
          await pool.query('DELETE FROM run_messages WHERE id=$1', [receiptId])
          await pool.query('DELETE FROM coordinator_events WHERE id=$1', [receiptId])
        }
      }
    })
    await t.test('only the claiming device and current native session can change a live Composer model', async () => {
      const { issueDeviceToken, hashDeviceToken } = await import('../lib/device-link')
      const { CLIENT_VERSION_HEADER } = await import('@mikka/protocol/version')
      const { SOURCE_DAEMON_VERSION } = await import('@mikka/protocol/device')
      const { PATCH } = await import('../app/v1/runs/[runId]/route')
      const device = randomUUID()
      const token = await issueDeviceToken(owner, 'Native model observation')
      const other = await issueDeviceToken(owner, 'Other device credential')
      const read = async () => (await as(() => getIssueThread(issue, run))).context?.composerModel
      const patch = (credential: string, sessionId: string, observedModel: string) => PATCH(new Request(
        'http://localhost/v1/runs/' + run, { method: 'PATCH', headers: { authorization: 'Bearer '+credential,
          'x-mikka-device-session': '1', [CLIENT_VERSION_HEADER]: SOURCE_DAEMON_VERSION, 'content-type':'application/json' },
          body: JSON.stringify({ state:'running', sessionId, observedModel }) }), { params: Promise.resolve({ runId: run }) })
      try {
        await pool.query(`INSERT INTO devices(id,"ownerId",name,kind,"deviceType") VALUES($1,$2,'QA','local','laptop')`,[device,owner])
        await pool.query(`UPDATE agent_runs SET "deviceId"=$2, "deviceTokenId"=(SELECT id FROM device_tokens WHERE "tokenHash"=$3),
          "sessionId"='native',status='waiting_input' WHERE id=$1`,[run,device,hashDeviceToken(token)])
        assert.equal((await patch(other, 'native', 'wrong-device')).status, 204)
        assert.equal((await patch(token, 'previous', 'wrong-session')).status, 204)
        assert.equal((await read())?.served, 'observed-fixture')
        assert.equal((await patch(token, 'native', 'daemon-model')).status, 204)
        assert.deepEqual(await read(), { selected:'selected-fixture',served:'daemon-model' })
        const live = await as(() => getIssueThread(issue, run, { kind: 'history' }))
        assert.equal(live.thread.attempts[0].modelLabel, 'daemon-model')
        assert.equal((await patch(token, 'native', 'daemon-model')).status, 204)
        assert.equal((await pool.query('SELECT status FROM agent_runs WHERE id=$1',[run])).rows[0].status,'waiting_input')
        await pool.query("UPDATE agent_runs SET status='succeeded' WHERE id=$1",[run])
        assert.equal((await patch(token, 'native', 'late')).status, 204)
        assert.equal((await read())?.served,'daemon-model')
      } finally {
        await pool.query('UPDATE agent_runs SET "deviceTokenId"=NULL,"deviceId"=NULL WHERE id=$1',[run])
        await pool.query('DELETE FROM device_tokens WHERE "userId"=$1',[owner])
        await pool.query('DELETE FROM devices WHERE id=$1',[device])
      }
    })
    await t.test('the original thread alone labels its confirmed answer across refreshes and workspace boundaries', async () => {
      const otherWorkspace = await seedFixtureWorkspace(pool, owner, 'team')
      const otherIssue = randomUUID(), otherRun = randomUUID()
      const message = 'Use the wider panel.'
      const question = 'Which width? FIXTURE_TOKEN=synthetic-fixture-value'
      const answerId = randomUUID(), ordinaryId = randomUUID(), foreignAnswerId = randomUUID()
      const questionId = randomUUID(), foreignQuestionId = randomUUID()
      const sourceId = randomUUID(), foreignSourceId = randomUUID()
      const { rows: [scope] } = await pool.query<{ workspaceId: string }>('SELECT "workspaceId" FROM issues WHERE id=$1', [issue])
      const seedAnswer = async (input: { workspace: string; issueId: string; origin: string; answerId: string; questionId: string; sourceId: string; question: string }) => {
        const taskId = randomUUID(), attemptId = randomUUID()
        const tx = await pool.connect()
        try {
          await tx.query('BEGIN')
          await tx.query(`INSERT INTO coordinator_events (id,"userId",kind,"dedupeKey","issueId","runId",payload)
            VALUES ($1,$2,'run_question',$5,$3,$4,'{}')`, [input.sourceId, owner, input.issueId, input.origin, input.sourceId])
          await tx.query(`INSERT INTO factory_tasks (id,"userId","workspaceId","issueId","sourceEventId",route,stage,status,"attemptId",reason)
            VALUES ($1,$2,$3,$4,$5,'{}','execute','passed',$6,'Confirmed question fixture')`, [taskId, owner, input.workspace, input.issueId, input.sourceId, attemptId])
          await tx.query(`INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,"runId",reason)
            VALUES ($1,$2,'execute',1,1,'passed',$3,'Confirmed question fixture')`, [attemptId, taskId, input.origin])
          await tx.query(`INSERT INTO factory_questions (id,"userId","issueId","taskId","attemptId",stage,"originRunId","originSessionId","originRevision","waitingBinding",kind,question,request,status,reason,
             "sourceEventId","answerId","answerSource","answeredAt","continuationRunId",answer)
            VALUES ($1,$2,$3,$4,$5,'execute',$6,'fixture-session',1,'{}','decision',$7,'{}','resolved','Confirmed question fixture',$8,$9,'human',now(),$10,$11)`,
          [input.questionId, owner, input.issueId, taskId, attemptId, input.origin, input.question, input.sourceId, input.answerId, randomUUID(),
            JSON.stringify({ source: 'human', userId: owner, input: { answerId: input.answerId, text: message } })])
          await tx.query(`INSERT INTO run_messages (id,"runId","userId",text,"deliveredAt") VALUES ($1,$2,$3,$4,now())`, [input.answerId, input.origin, owner, message])
          await tx.query('COMMIT')
        } catch (error) {
          await tx.query('ROLLBACK')
          throw error
        } finally { tx.release() }
      }
      try {
        await pool.query(`INSERT INTO issues (id,"userId","workspaceId",title,content,status,priority,"ownershipState")
          VALUES ($1,$2,$3,'Other workspace task','{}','doing','normal','bound')`, [otherIssue, owner, otherWorkspace])
        await pool.query(`WITH work AS (
            INSERT INTO threads(id,workspace_id,owner_id,issue_id) VALUES(gen_random_uuid(),$5,$2,$4) RETURNING id
          ) INSERT INTO agent_runs (id,"userId","agentId","issueId","workspaceId",status,prompt,thread_id)
          SELECT $1,$2,$3,$4,$5,'succeeded','Other workspace thread',id FROM work`, [otherRun, owner, agent, otherIssue, otherWorkspace])
        await pool.query(`INSERT INTO run_messages (id,"runId","userId",text,"createdAt","deliveredAt")
          VALUES ($1,$2,$3,$4,now()-interval '1 second',now()-interval '1 second')`, [ordinaryId, run, owner, message])
        await seedAnswer({ workspace: scope.workspaceId, issueId: issue, origin: run, answerId, questionId, sourceId, question })
        await seedAnswer({ workspace: otherWorkspace, issueId: otherIssue, origin: otherRun, answerId: foreignAnswerId, questionId: foreignQuestionId, sourceId: foreignSourceId, question: 'A separate question with the same answer.' })
        const original = () => withActivitySession(owner, () => getIssueThread(issue, run, { kind: 'history' }), scope.workspaceId)
        const beforeRefresh = await original(), afterRefresh = await original()
        for (const { messages } of [beforeRefresh, afterRefresh]) {
          const accepted = messages.filter(row => row.answer)
          assert.deepEqual(accepted.map(row => [row.id, row.answer, row.text, row.editable]), [
            [answerId, { id: questionId, question: 'Which width? FIXTURE_TOKEN=[REDACTED]' }, message, false],
          ])
          assert.equal(messages.find(row => row.id === ordinaryId)?.answer, undefined)
          assert.ok(!messages.some(row => row.id === foreignAnswerId))
        }
        const foreign = await withActivitySession(owner, () => getIssueThread(otherIssue, otherRun, { kind: 'history' }), otherWorkspace)
        assert.deepEqual(foreign.messages.map(row => [row.id, row.answer?.id]), [[foreignAnswerId, foreignQuestionId]])
        await assert.rejects(withActivitySession(owner, () => getIssueThread(otherIssue, run), otherWorkspace), { code: 'runNotFound' })
        // An older writer could retain a pre-existing message on an ID conflict.
        await pool.query(`UPDATE factory_questions SET "answerId"=$1,answer=jsonb_set(answer,'{input,answerId}',to_jsonb($1::uuid)) WHERE id=$2`, [ordinaryId, questionId])
        assert.ok((await original()).messages.every(row => !row.answer))
      } finally {
        await pool.query('DELETE FROM factory_questions WHERE id=ANY($1::uuid[])', [[questionId, foreignQuestionId]])
        await pool.query('DELETE FROM factory_tasks WHERE "sourceEventId"=ANY($1::uuid[])', [[sourceId, foreignSourceId]])
        await pool.query('DELETE FROM coordinator_events WHERE id=ANY($1::uuid[])', [[sourceId, foreignSourceId]])
        await pool.query('DELETE FROM run_messages WHERE id=ANY($1::uuid[])', [[answerId, ordinaryId, foreignAnswerId]])
        await pool.query('DELETE FROM agent_runs WHERE id=$1', [otherRun])
        await pool.query('DELETE FROM issues WHERE id=$1', [otherIssue])
      }
    })
    await t.test('a continuation without an observation never inherits a model from the first attempt or requested defaults', async () => {
      const child = randomUUID()
      try {
        await pool.query(`INSERT INTO agent_runs(id,"userId","agentId","issueId","workspaceId",thread_id,"continuesRunId",status,"agentDefinition",report)
          SELECT $2,"userId","agentId","issueId","workspaceId",thread_id,id,'running',"agentDefinition",'{"runtime":{"requestedModel":"requested-only"}}'
          FROM agent_runs WHERE id=$1`, [run, child])
        const read = async () => (await as(() => getIssueThread(issue, run, { kind: 'history' }))).thread.attempts.map(a => [a.runId, a.modelLabel])
        assert.deepEqual(await read(), [[run, 'daemon-model'], [child, undefined]])
        await pool.query('UPDATE agent_runs SET "observedModel"=$2 WHERE id=$1', [child, 'worker-v2'])
        assert.deepEqual(await read(), [[run, 'daemon-model'], [child, 'worker-v2']])
      } finally {
        await pool.query('DELETE FROM agent_runs WHERE id=$1', [child])
      }
    })
    await t.test('the context estimate counts stored words by code point and ignores status frames', async () => {
      const read = () => as(() => getIssueThreadContext(issue, run))
      const before = await read()
      // Four ASCII characters and two non-ASCII code points contribute three tokens.
      await chunk(1207, { type: 'text-delta', delta: 'a你b😀cd' })
      await chunk(1208, { type: 'reasoning-delta', delta: '想' })
      await chunk(1209, { type: 'tool-output-available', output: '文件' })
      await chunk(1210, { type: 'tool-output-error', errorText: '读取失败' })
      assert.equal((await read()).used, before.used + 10)
      await chunk(1211, { type: 'data-usage', data: { inputTokens: 10 }, delta: '不要计入', output: '忽略', errorText: '忽略' })
      await chunk(1212, { type: 'start', delta: 'start' })
      await chunk(1213, { type: 'finish' })
      await chunk(1214, { type: 'data-run-state', data: { state: 'running' } })
      await chunk(1215, { type: 'text-delta' })
      assert.equal((await read()).used, before.used + 10)
    })
    await t.test('a stored task range can follow a multi-byte prefix in the brief', async () => {
      await pool.query('UPDATE agent_runs SET prompt=$2,"promptTaskStart"=4,"promptTaskLength"=2 WHERE id=$1',
        [run, '😀ab界cd文\nxyz'])
      const usage = await as(() => getIssueThreadContext(issue, run))
      assert.equal(usage.promptUsed, 5)
      assert.equal(usage.segments.find(segment => segment.key === 'rules')?.tokens, 4)
    })
    await t.test('the signed-in Thread reader retains a deleted Task receipt but grants no merge', async () => {
      const { listThreadPulls, setThreadPullMergeWhenReady } = await import('../app/actions/agents')
      const head = 'a'.repeat(40), url = 'https://github.com/fixture/custody/pull/17'
      await pool.query(`INSERT INTO run_publications ("runId","userId","issueId","remoteUrl","remoteKey",status,"pullRequest")
        VALUES ($1,$2,$3,'https://github.com/fixture/custody.git','github.com/fixture/custody','published',$4)`,
      [run, owner, issue, JSON.stringify({ url, state: 'open', headSha: head })])
      const [before] = (await as(() => listThreadPulls(null, threadId)))!
      assert.equal(before?.headSha, head)
      await pool.query('DELETE FROM issues WHERE id=$1', [issue])
      const [after] = (await as(() => listThreadPulls(null, threadId)))!
      assert.deepEqual(after, { ...before, url, headSha: null, autoMerge: false, mergeIntentState: null })
      const { seedWorkspace } = await import('./support/workspace-admin-db')
      const wrongTenant = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
      await assert.rejects(withActivitySession(owner, () => listThreadPulls(null, threadId), wrongTenant.id),
        { code: 'runNotFound' })
      assert.deepEqual(await as(() => setThreadPullMergeWhenReady(null, threadId, {
        repo: 'fixture/custody', number: 17, headSha: head, enabled: true,
      })), { state: null, outcome: null })
    })
    t.diagnostic(JSON.stringify({ promptChars: prompt.length, reportJsonBytes: JSON.stringify(report).length, firstReadJsonBytes: first.bytes, laterReadJsonBytes: later.bytes }))
  } finally {
    await pool.query('delete from run_chunks where "runId"=$1', [run])
    await pool.query('delete from agent_runs where id=$1', [run])
    await pool.query('delete from threads where id=$1', [threadId])
    await pool.query('delete from issues where id=$1', [issue])
    await pool.query('delete from agents where id=$1', [agent])
    await pool.query('delete from mikka_workspace_members where "userId"=$1', [owner])
    await pool.query('delete from mikka_workspaces where "userId"=$1', [owner])
    await pool.query('delete from "user" where id=$1', [owner])
  }
})
